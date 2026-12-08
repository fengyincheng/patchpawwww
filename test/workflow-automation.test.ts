import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bootstrapControlPlane,
  createCommand,
  createPrompt,
  createRepositoryActorPermission,
  createWorkflowRule,
  deleteCommand,
  deleteWorkflowRule,
  listCommands,
  listWorkflowRules,
  openControlPlaneDb,
  updateWorkflowRule,
} from '../src/control-plane/index.ts';
import { buildServer } from '../src/server/app.ts';
import { closeCommunicationStore, openCommunicationStore } from '../src/runner/communication-store.ts';
import { processAutomationQueue } from '../src/runner/automation-evaluator.ts';
import { hasRunnableWork } from '../src/runner/runnable.ts';
import { statePath, writeState } from '../src/runner/state.ts';
import { patchpawPaths } from '../src/config/paths.ts';
import type { GitHubOpenPullRequestSummary, GitHubPullRequestDetails, GitHubReader } from '../src/github/client.ts';

const WEBHOOK_SECRET = 'wf-test-webhook-secret';
const ADMIN_TOKEN = 'wf-test-admin-token-1234567890';
const ORIGIN = 'https://patchpaw.test';
const SHA_BASE_1 = '1'.repeat(40);
const SHA_BASE_2 = '2'.repeat(40);
const SHA_HEAD_1 = 'a'.repeat(40);
const SHA_HEAD_2 = 'b'.repeat(40);
const SHA_HEAD_3 = 'c'.repeat(40);

function signWebhook(body: string) {
  return `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
}

async function loginAdmin(app: ReturnType<typeof buildServer>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/auth/login',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    payload: JSON.stringify({ token: ADMIN_TOKEN }),
  });
  assert.equal(res.statusCode, 200);
  const cookieHeader = res.headers['set-cookie'];
  const cookie = Array.isArray(cookieHeader) ? cookieHeader[0].split(';')[0] : String(cookieHeader).split(';')[0];
  return { cookie, origin: ORIGIN };
}

test('P1 control plane seeds 3 default-disabled GitHub workflow rules, protects referenced commands, and respects tombstones', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-wf-cp-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const report = await bootstrapControlPlane({ root, repositories: [{ fullName: 'acme/demo' }] });
  const repo = report.repositories[0];
  const db = await openControlPlaneDb(root);
  t.after(() => db.close());

  const rules = await listWorkflowRules(db, repo.id);
  assert.equal(rules.length, 3);
  assert.deepEqual(
    rules.map(rule => ({ slug: rule.slug, trigger: rule.triggerType, enabled: rule.enabled })),
    [
      { slug: 'auto-ci', trigger: 'ci_failed', enabled: false },
      { slug: 'auto-conflict', trigger: 'pr_conflicted', enabled: false },
      { slug: 'auto-review', trigger: 'pr_opened', enabled: false },
    ],
  );

  // Deleting a command still referenced by a workflow rule must fail closed.
  const commands = await listCommands(db, repo.id);
  const reviewCmd = commands.find(cmd => cmd.slashName === 'review')!;
  await assert.rejects(
    () => deleteCommand(db, reviewCmd.id, { expectedRevision: reviewCmd.revision }),
    (error: { code?: string }) => error.code === 'referenced_resource',
  );

  // Create custom /readme command + bind a custom workflow rule.
  const readmePrompt = await createPrompt(db, {
    scope: 'repository',
    repositoryId: repo.id,
    slug: 'readme-main',
    title: 'PR README explainer',
    content: 'Explain PR #{{prNumber}} clearly.',
  });
  const readmeCmd = await createCommand(db, {
    repositoryId: repo.id,
    slashName: 'readme',
    displayName: '/readme',
    executionType: 'custom',
    permission: 'read_only',
    providerModelId: report.model.id,
    enabled: true,
    promptBindings: [{ assetId: readmePrompt.id, position: 1, enabled: true, bindingKind: 'main' }],
  });
  const readmeRule = await createWorkflowRule(db, {
    repositoryId: repo.id,
    slug: 'auto-readme',
    displayName: 'Auto Explain PR',
    triggerType: 'pr_opened',
    commandId: readmeCmd.id,
    enabled: true,
  });
  assert.equal(readmeRule.enabled, true);
  assert.equal(readmeRule.commandId, readmeCmd.id);

  // Optimistic revision check rejects stale update.
  const updated = await updateWorkflowRule(db, readmeRule.id, { displayName: 'Auto PR Summary' }, { expectedRevision: 1 });
  assert.equal(updated.revision, 2);
  await assert.rejects(
    () => updateWorkflowRule(db, readmeRule.id, { enabled: false }, { expectedRevision: 1 }),
    (error: { code?: string }) => error.code === 'revision_conflict',
  );

  // Deleting a seeded rule writes a tombstone so re-bootstrap never resurrects it.
  const autoCi = rules.find(rule => rule.slug === 'auto-ci')!;
  await deleteWorkflowRule(db, autoCi.id, { expectedRevision: autoCi.revision });
  await bootstrapControlPlane({ root, repositories: [{ fullName: 'acme/demo' }], controlPlaneDb: db });
  const afterBootstrap = await listWorkflowRules(db, repo.id);
  assert.ok(!afterBootstrap.some(rule => rule.slug === 'auto-ci'));
});

test('P1 PR lifecycle automation handles draft->ready, bot/label filters, dedupe, and runnable worker queue', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-wf-pr-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const report = await bootstrapControlPlane({ root, repositories: [{ fullName: 'acme/app' }] });
  const repo = report.repositories[0];
  const db = await openControlPlaneDb(root);
  t.after(() => db.close());
  const rules = await listWorkflowRules(db, repo.id);
  const autoReview = rules.find(rule => rule.slug === 'auto-review')!;
  await updateWorkflowRule(db, autoReview.id, { enabled: true }, { expectedRevision: autoReview.revision });

  const prStateByNumber = new Map<number, GitHubPullRequestDetails['pullRequest']>();
  const github: GitHubReader = {
    async readPullRequest(_inst, fullName, number) {
      const pr = prStateByNumber.get(number)!;
      return {
        repository: { id: 100, full_name: fullName, private: true },
        pullRequest: { number, base: { sha: pr.base.sha, repo: { id: 100 } }, head: { sha: pr.head.sha } },
      };
    },
    async readPullRequestDetails(_inst, fullName, number) {
      return {
        repository: { id: 100, full_name: fullName, private: true, default_branch: 'main' },
        pullRequest: prStateByNumber.get(number)!,
      };
    },
  };

  const app = buildServer({
    webhookSecret: WEBHOOK_SECRET,
    snapshotRoot: join(root, 'snapshots'),
    testRepo: 'owner/other',
    root,
    publicOrigin: ORIGIN,
    adminToken: ADMIN_TOKEN,
  }, github);
  t.after(() => app.close());

  const sendPrWebhook = async (delivery: string, payload: Record<string, unknown>) => {
    const raw = JSON.stringify(payload);
    return app.inject({
      method: 'POST',
      url: '/github/webhook',
      payload: raw,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWebhook(raw),
        'x-github-event': 'pull_request',
        'x-github-delivery': delivery,
      },
    });
  };

  // 1) Draft PR opened -> skipped (draft_pr)
  prStateByNumber.set(11, {
    number: 11,
    state: 'open',
    draft: true,
    title: 'WIP feature',
    html_url: 'https://github.com/acme/app/pull/11',
    mergeable: true,
    mergeable_state: 'clean',
    labels: [],
    author: { login: 'alice', type: 'User' },
    base: { ref: 'main', sha: SHA_BASE_1, repo: { id: 100, full_name: 'acme/app' } },
    head: { ref: 'feat/draft', sha: SHA_HEAD_1, repo: { full_name: 'acme/app' } },
  });
  const resDraft = await sendPrWebhook('del-pr-11-draft', {
    action: 'opened',
    installation: { id: 7 },
    repository: { id: 100, full_name: 'acme/app', private: true },
    pull_request: {
      number: 11,
      draft: true,
      title: 'WIP feature',
      html_url: 'https://github.com/acme/app/pull/11',
      user: { login: 'alice', type: 'User' },
      labels: [],
      base: { ref: 'main', sha: SHA_BASE_1 },
      head: { ref: 'feat/draft', sha: SHA_HEAD_1, repo: { full_name: 'acme/app' } },
    },
  });
  assert.equal(resDraft.statusCode, 202);

  // 2) Bot PR opened -> skipped (bot_author)
  prStateByNumber.set(12, {
    number: 12,
    state: 'open',
    draft: false,
    title: 'Bump deps',
    html_url: 'https://github.com/acme/app/pull/12',
    mergeable: true,
    mergeable_state: 'clean',
    labels: [],
    author: { login: 'dependabot[bot]', type: 'Bot' },
    base: { ref: 'main', sha: SHA_BASE_1, repo: { id: 100, full_name: 'acme/app' } },
    head: { ref: 'deps', sha: SHA_HEAD_1, repo: { full_name: 'acme/app' } },
  });
  await sendPrWebhook('del-pr-12-bot', {
    action: 'opened',
    installation: { id: 7 },
    repository: { id: 100, full_name: 'acme/app', private: true },
    pull_request: {
      number: 12,
      draft: false,
      title: 'Bump deps',
      html_url: 'https://github.com/acme/app/pull/12',
      user: { login: 'dependabot[bot]', type: 'Bot' },
      labels: [],
      base: { ref: 'main', sha: SHA_BASE_1 },
      head: { ref: 'deps', sha: SHA_HEAD_1, repo: { full_name: 'acme/app' } },
    },
  });

  const store = await openCommunicationStore(root);
  t.after(() => closeCommunicationStore(store));
  const dispatched: string[] = [];
  await processAutomationQueue(store, github, { root, controlPlaneDb: db }, async trigger => {
    dispatched.push(trigger.trigger_id);
  });
  assert.equal(dispatched.length, 0);

  // 3) PR #11 transitions from Draft to ready_for_review -> queued & runnable!
  prStateByNumber.set(11, { ...prStateByNumber.get(11)!, draft: false });
  const resReady = await sendPrWebhook('del-pr-11-ready', {
    action: 'ready_for_review',
    installation: { id: 7 },
    repository: { id: 100, full_name: 'acme/app', private: true },
    pull_request: {
      number: 11,
      draft: false,
      title: 'WIP feature',
      html_url: 'https://github.com/acme/app/pull/11',
      user: { login: 'alice', type: 'User' },
      labels: [],
      base: { ref: 'main', sha: SHA_BASE_1 },
      head: { ref: 'feat/draft', sha: SHA_HEAD_1, repo: { full_name: 'acme/app' } },
    },
  });
  assert.equal(resReady.statusCode, 202);
  await processAutomationQueue(store, github, { root, controlPlaneDb: db }, async trigger => {
    dispatched.push(trigger.trigger_id);
  });
  assert.equal(dispatched.length, 1);
  assert.equal(await hasRunnableWork(root, 'acme/app', 11), true);

  // 4) Reopened on same SHA -> deduped!
  await sendPrWebhook('del-pr-11-reopen-dup', {
    action: 'reopened',
    installation: { id: 7 },
    repository: { id: 100, full_name: 'acme/app', private: true },
    pull_request: {
      number: 11,
      draft: false,
      title: 'WIP feature',
      html_url: 'https://github.com/acme/app/pull/11',
      user: { login: 'alice', type: 'User' },
      labels: [],
      base: { ref: 'main', sha: SHA_BASE_1 },
      head: { ref: 'feat/draft', sha: SHA_HEAD_1, repo: { full_name: 'acme/app' } },
    },
  });
  await processAutomationQueue(store, github, { root, controlPlaneDb: db }, async trigger => {
    dispatched.push(trigger.trigger_id);
  });
  assert.equal(dispatched.length, 1);

  const ledger = await store.listAutomationTriggers({ repo: 'acme/app', limit: 20 });
  assert.ok(ledger.some(item => item.pr_number === 11 && item.status === 'skipped' && item.skip_reason === 'draft_pr'));
  assert.ok(ledger.some(item => item.pr_number === 12 && item.status === 'skipped' && item.skip_reason === 'bot_author'));
  assert.ok(ledger.some(item => item.pr_number === 11 && item.status === 'queued'));
  assert.ok(ledger.some(item => item.pr_number === 11 && item.status === 'skipped' && item.skip_reason === 'deduped'));
});

test('P1 CI failure & merge conflict back-check handle fork block, bot push anti-loop, mergeable null retry, and main push scan', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-wf-ci-conflict-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const report = await bootstrapControlPlane({ root, repositories: [{ fullName: 'acme/core' }] });
  const repo = report.repositories[0];
  const db = await openControlPlaneDb(root);
  t.after(() => db.close());
  await createRepositoryActorPermission(db, repo.id, { githubUserId: '201', loginCached: 'dev', tier: 'lv2' });
  await createRepositoryActorPermission(db, repo.id, { githubUserId: '202', loginCached: 'contributor', tier: 'lv1' });
  const rules = await listWorkflowRules(db, repo.id);
  const autoCi = rules.find(rule => rule.slug === 'auto-ci')!;
  const autoConflict = rules.find(rule => rule.slug === 'auto-conflict')!;
  await updateWorkflowRule(db, autoCi.id, { enabled: true, guardrails: { maxRunsPerPr: 1, cooldownSeconds: 0, triggerOnBotPush: false } }, { expectedRevision: autoCi.revision });
  await updateWorkflowRule(db, autoConflict.id, { enabled: true, guardrails: { maxRunsPerPr: 2, cooldownSeconds: 0, triggerOnBotPush: false } }, { expectedRevision: autoConflict.revision });

  let pr21MergeableChecks = 0;
  const prDetails = new Map<number, () => GitHubPullRequestDetails['pullRequest']>([
    [20, () => ({
      number: 20,
      state: 'open',
      draft: false,
      title: 'External fork PR',
      html_url: 'https://github.com/acme/core/pull/20',
      mergeable: true,
      mergeable_state: 'clean',
      labels: [],
      author: { id: '202', login: 'contributor', type: 'User' },
      base: { ref: 'main', sha: SHA_BASE_1, repo: { id: 200, full_name: 'acme/core' } },
      head: { ref: 'fork-branch', sha: SHA_HEAD_1, repo: { full_name: 'stranger/core' } },
    })],
    [21, () => {
      pr21MergeableChecks += 1;
      // First check returns null (GitHub still computing mergeability); second check returns false (dirty).
      const computed = pr21MergeableChecks >= 2;
      return {
        number: 21,
        state: 'open',
        draft: false,
        title: 'Feature with conflict',
        html_url: 'https://github.com/acme/core/pull/21',
        mergeable: computed ? false : null,
        mergeable_state: computed ? 'dirty' : 'unknown',
        labels: [],
        author: { id: '201', login: 'dev', type: 'User' },
        base: { ref: 'main', sha: SHA_BASE_2, repo: { id: 200, full_name: 'acme/core' } },
        head: { ref: 'feat/conflict', sha: SHA_HEAD_1, repo: { full_name: 'acme/core' } },
      };
    }],
    [22, () => ({
      number: 22,
      state: 'open',
      draft: false,
      title: 'Clean feature',
      html_url: 'https://github.com/acme/core/pull/22',
      mergeable: true,
      mergeable_state: 'clean',
      labels: [],
      author: { id: '201', login: 'dev', type: 'User' },
      base: { ref: 'main', sha: SHA_BASE_2, repo: { id: 200, full_name: 'acme/core' } },
      head: { ref: 'feat/clean', sha: SHA_HEAD_2, repo: { full_name: 'acme/core' } },
    })],
    [23, () => ({
      number: 23,
      state: 'open',
      draft: false,
      title: 'Bot pushed commit',
      html_url: 'https://github.com/acme/core/pull/23',
      mergeable: true,
      mergeable_state: 'clean',
      labels: [],
      author: { id: '201', login: 'dev', type: 'User' },
      base: { ref: 'main', sha: SHA_BASE_1, repo: { id: 200, full_name: 'acme/core' } },
      head: { ref: 'feat/bot-fix', sha: SHA_HEAD_3, repo: { full_name: 'acme/core' } },
    })],
  ]);

  // Simulate PatchPaw having pushed SHA_HEAD_3 on PR #23
  await writeState(statePath(patchpawPaths(root).state, 'acme/core', 23), {
    repo: 'acme/core',
    pr_number: 23,
    run_id: 'prev-run',
    current_head_sha: SHA_HEAD_3,
    phase: 'ci_completed',
    repair_attempts: 1,
    last_patchpaw_commit: SHA_HEAD_3,
    waiting_for_ci: false,
    active: false,
    pid: 0,
  });

  const openPrs: GitHubOpenPullRequestSummary[] = [
    {
      number: 21,
      draft: false,
      title: 'Feature with conflict',
      html_url: 'https://github.com/acme/core/pull/21',
      author: { login: 'dev', type: 'User' },
      labels: [],
      base: { ref: 'main', sha: SHA_BASE_2, repo: { full_name: 'acme/core' } },
      head: { ref: 'feat/conflict', sha: SHA_HEAD_1, repo: { full_name: 'acme/core' } },
    },
    {
      number: 22,
      draft: false,
      title: 'Clean feature',
      html_url: 'https://github.com/acme/core/pull/22',
      author: { login: 'dev', type: 'User' },
      labels: [],
      base: { ref: 'main', sha: SHA_BASE_2, repo: { full_name: 'acme/core' } },
      head: { ref: 'feat/clean', sha: SHA_HEAD_2, repo: { full_name: 'acme/core' } },
    },
  ];

  const github: GitHubReader = {
    async readPullRequest(_inst, fullName, number) {
      const pr = prDetails.get(number)!();
      return {
        repository: { id: 200, full_name: fullName, private: true },
        pullRequest: { number, base: { sha: pr.base.sha, repo: { id: 200 } }, head: { sha: pr.head.sha } },
      };
    },
    async readPullRequestDetails(_inst, fullName, number) {
      return {
        repository: { id: 200, full_name: fullName, private: true, default_branch: 'main' },
        pullRequest: prDetails.get(number)!(),
      };
    },
    async listOpenPullRequests() {
      return openPrs;
    },
  };

  const app = buildServer({
    webhookSecret: WEBHOOK_SECRET,
    snapshotRoot: join(root, 'snapshots'),
    testRepo: 'owner/other',
    root,
    publicOrigin: ORIGIN,
    adminToken: ADMIN_TOKEN,
  }, github);
  t.after(() => app.close());

  const sendEvent = async (event: string, delivery: string, payload: Record<string, unknown>) => {
    const raw = JSON.stringify(payload);
    return app.inject({
      method: 'POST',
      url: '/github/webhook',
      payload: raw,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWebhook(raw),
        'x-github-event': event,
        'x-github-delivery': delivery,
      },
    });
  };

  // 1) Fork PR CI failure -> blocked by fork_pr_write_blocked
  const forkCi = await sendEvent('check_suite', 'del-ci-fork-20', {
    action: 'completed',
    installation: { id: 9 },
    repository: { id: 200, full_name: 'acme/core' },
    check_suite: {
      id: 501,
      head_branch: 'fork-branch',
      head_sha: SHA_HEAD_1,
      conclusion: 'failure',
      pull_requests: [{ number: 20 }],
    },
  });
  assert.equal(forkCi.statusCode, 202);

  // 2) Bot-pushed commit CI failure -> blocked by bot_push_ignored
  const botPushCi = await sendEvent('check_suite', 'del-ci-botpush-23', {
    action: 'completed',
    installation: { id: 9 },
    repository: { id: 200, full_name: 'acme/core' },
    check_suite: {
      id: 502,
      head_branch: 'feat/bot-fix',
      head_sha: SHA_HEAD_3,
      conclusion: 'failure',
      pull_requests: [{ number: 23 }],
    },
  });
  assert.equal(botPushCi.statusCode, 202);

  // 3) Push to main -> back-checks open PRs #21 (mergeable null -> dirty) and #22 (clean)
  const mainPush = await sendEvent('push', 'del-push-main-1', {
    ref: 'refs/heads/main',
    before: SHA_BASE_1,
    after: SHA_BASE_2,
    deleted: false,
    installation: { id: 9 },
    repository: { id: 200, full_name: 'acme/core', default_branch: 'main' },
  });
  assert.equal(mainPush.statusCode, 202);

  const store = await openCommunicationStore(root);
  t.after(() => closeCommunicationStore(store));
  const dispatched: Array<{ pr: number; cmd: string; reason?: string }> = [];

  let clock = new Date(Date.now() + 1000);
  await processAutomationQueue(
    store,
    github,
    { root, controlPlaneDb: db, now: () => clock, mergeableRetryDelaysMs: [1000, 2000] },
    async trigger => {
      dispatched.push({ pr: trigger.pr_number, cmd: trigger.command_slash_name, reason: trigger.context.source_reason });
    },
  );
  // On first pass, PR #21 mergeable was null -> scheduled for retry (+1000ms), PR #22 skipped (not_conflicted)
  assert.equal(dispatched.length, 0);

  // Advance clock by 2 seconds and run second pass -> PR #21 now resolves mergeable=false -> queued!
  clock = new Date(clock.getTime() + 2000);
  await processAutomationQueue(
    store,
    github,
    { root, controlPlaneDb: db, now: () => clock, mergeableRetryDelaysMs: [1000, 2000] },
    async trigger => {
      dispatched.push({ pr: trigger.pr_number, cmd: trigger.command_slash_name, reason: trigger.context.source_reason });
    },
  );
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0], { pr: 21, cmd: 'conflict', reason: 'target_branch_updated' });

  // Verify Admin API exposes rules, overview, and trigger ledger cleanly.
  const auth = await loginAdmin(app);
  const overviewRes = await app.inject({
    method: 'GET',
    url: '/api/admin/workflows',
    headers: { cookie: auth.cookie },
  });
  assert.equal(overviewRes.statusCode, 200);
  const overview = overviewRes.json().data;
  assert.equal(overview.repositories.length, 1);
  assert.equal(overview.rules.length, 3);

  const triggersRes = await app.inject({
    method: 'GET',
    url: '/api/admin/workflows/triggers?repo=acme/core',
    headers: { cookie: auth.cookie },
  });
  assert.equal(triggersRes.statusCode, 200);
  const ledger = triggersRes.json().data as Array<{ pr_number: number; status: string; skip_reason: string | null }>;
  assert.ok(ledger.some(row => row.pr_number === 20 && row.status === 'skipped' && row.skip_reason === 'fork_pr_write_blocked'));
  assert.ok(ledger.some(row => row.pr_number === 23 && row.status === 'skipped' && row.skip_reason === 'bot_push_ignored'));
  assert.ok(ledger.some(row => row.pr_number === 22 && row.status === 'skipped' && row.skip_reason === 'not_conflicted'));
  assert.ok(ledger.some(row => row.pr_number === 21 && row.status === 'queued'));
});

test('P1 Admin API supports repository workflow CRUD, pr_labeled matching, and maxRunsPerPr/cooldown guardrails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-wf-admin-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const report = await bootstrapControlPlane({ root, repositories: [{ fullName: 'acme/web' }] });
  const repo = report.repositories[0];
  const db = await openControlPlaneDb(root);
  t.after(() => db.close());
  const commands = await listCommands(db, repo.id);
  const reviewCmd = commands.find(cmd => cmd.slashName === 'review')!;

  const prHeadByNum = new Map<number, string>([[31, SHA_HEAD_1]]);
  const prLabelsByNum = new Map<number, string[]>([[31, ['needs-review']]]);
  const github: GitHubReader = {
    async readPullRequest(_inst, fullName, number) {
      return {
        repository: { id: 300, full_name: fullName, private: true },
        pullRequest: { number, base: { sha: SHA_BASE_1, repo: { id: 300 } }, head: { sha: prHeadByNum.get(number)! } },
      };
    },
    async readPullRequestDetails(_inst, fullName, number) {
      return {
        repository: { id: 300, full_name: fullName, private: true, default_branch: 'main' },
        pullRequest: {
          number,
          state: 'open',
          draft: false,
          title: 'Labeled PR',
          html_url: `https://github.com/acme/web/pull/${number}`,
          mergeable: true,
          mergeable_state: 'clean',
          labels: prLabelsByNum.get(number) ?? [],
          author: { login: 'dev', type: 'User' },
          base: { ref: 'main', sha: SHA_BASE_1, repo: { id: 300, full_name: 'acme/web' } },
          head: { ref: 'feat/ui', sha: prHeadByNum.get(number)!, repo: { full_name: 'acme/web' } },
        },
      };
    },
  };

  const app = buildServer({
    webhookSecret: WEBHOOK_SECRET,
    snapshotRoot: join(root, 'snapshots'),
    testRepo: 'owner/other',
    root,
    publicOrigin: ORIGIN,
    adminToken: ADMIN_TOKEN,
  }, github);
  t.after(() => app.close());
  const auth = await loginAdmin(app);

  // List seeded rules via Admin API
  const listRes = await app.inject({
    method: 'GET',
    url: `/api/admin/repositories/${encodeURIComponent(repo.id)}/workflows`,
    headers: { cookie: auth.cookie },
  });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.json().data.length, 3);

  // Create a pr_labeled rule with max_runs_per_pr = 1
  const createRes = await app.inject({
    method: 'POST',
    url: `/api/admin/repositories/${encodeURIComponent(repo.id)}/workflows`,
    headers: { cookie: auth.cookie, origin: auth.origin, 'content-type': 'application/json' },
    payload: JSON.stringify({
      slug: 'label-review',
      display_name: 'Review on Label',
      trigger_type: 'pr_labeled',
      command_id: reviewCmd.id,
      enabled: true,
      filters: { require_labels: ['needs-review'] },
      guardrails: { max_runs_per_pr: 1, cooldown_seconds: 0, trigger_on_bot_push: false },
    }),
  });
  assert.equal(createRes.statusCode, 200);
  const createdRule = createRes.json().data;
  assert.equal(createdRule.slug, 'label-review');
  assert.equal(createdRule.enabled, true);

  // Fire first pr_labeled webhook -> queued
  const sendLabeled = async (delivery: string, headSha: string, labelName: string) => {
    const raw = JSON.stringify({
      action: 'labeled',
      installation: { id: 12 },
      repository: { id: 300, full_name: 'acme/web' },
      label: { name: labelName },
      pull_request: {
        number: 31,
        draft: false,
        title: 'Labeled PR',
        html_url: 'https://github.com/acme/web/pull/31',
        user: { login: 'dev', type: 'User' },
        labels: [{ name: labelName }],
        base: { ref: 'main', sha: SHA_BASE_1 },
        head: { ref: 'feat/ui', sha: headSha, repo: { full_name: 'acme/web' } },
      },
    });
    return app.inject({
      method: 'POST',
      url: '/github/webhook',
      payload: raw,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWebhook(raw),
        'x-github-event': 'pull_request',
        'x-github-delivery': delivery,
      },
    });
  };

  assert.equal((await sendLabeled('del-lbl-1', SHA_HEAD_1, 'needs-review')).statusCode, 202);
  const store = await openCommunicationStore(root);
  t.after(() => closeCommunicationStore(store));
  const dispatched: string[] = [];
  await processAutomationQueue(store, github, { root, controlPlaneDb: db }, async trigger => {
    dispatched.push(trigger.trigger_id);
  });
  assert.equal(dispatched.length, 1);

  // Second label event on a NEW head SHA -> hits max_runs_per_pr (1/1) -> skipped!
  prHeadByNum.set(31, SHA_HEAD_2);
  assert.equal((await sendLabeled('del-lbl-2', SHA_HEAD_2, 'needs-review')).statusCode, 202);
  await processAutomationQueue(store, github, { root, controlPlaneDb: db }, async trigger => {
    dispatched.push(trigger.trigger_id);
  });
  assert.equal(dispatched.length, 1);

  const ledger = await store.listAutomationTriggers({ repo: 'acme/web', limit: 10 });
  assert.ok(ledger.some(row => row.status === 'skipped' && row.skip_reason === 'max_runs_reached'));

  // PATCH & DELETE via Admin API
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/admin/repositories/${encodeURIComponent(repo.id)}/workflows/${createdRule.id}`,
    headers: { cookie: auth.cookie, origin: auth.origin, 'content-type': 'application/json' },
    payload: JSON.stringify({ enabled: false, expected_revision: createdRule.revision }),
  });
  assert.equal(patchRes.statusCode, 200);
  const patched = patchRes.json().data;
  assert.equal(patched.enabled, false);
  assert.equal(patched.revision, 2);

  const deleteRes = await app.inject({
    method: 'DELETE',
    url: `/api/admin/repositories/${encodeURIComponent(repo.id)}/workflows/${createdRule.id}?expected_revision=${patched.revision}`,
    headers: { cookie: auth.cookie, origin: auth.origin },
  });
  assert.equal(deleteRes.statusCode, 200);
  assert.equal(deleteRes.json().data.deleted, true);
});

test('P1 ci_failed automatically skips when PR has merge conflicts or is awaiting approval', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-wf-ci-guard-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const report = await bootstrapControlPlane({ root, repositories: [{ fullName: 'acme/guard' }] });
  const repo = report.repositories[0];
  const db = await openControlPlaneDb(root);
  t.after(() => db.close());
  const rules = await listWorkflowRules(db, repo.id);
  const autoCi = rules.find(rule => rule.slug === 'auto-ci')!;
  await updateWorkflowRule(db, autoCi.id, { enabled: true }, { expectedRevision: autoCi.revision });

  // PR #41 has merge conflict (dirty); PR #42 is clean but already awaiting_approval.
  await writeState(statePath(patchpawPaths(root).state, 'acme/guard', 42), {
    repo: 'acme/guard',
    pr_number: 42,
    run_id: 'plan-run-42',
    current_head_sha: SHA_HEAD_2,
    phase: 'awaiting_approval',
    repair_attempts: 0,
    last_patchpaw_commit: null,
    waiting_for_ci: false,
    active: false,
    pid: 0,
  });

  const github: GitHubReader = {
    async readPullRequest(_inst, fullName, number) {
      return {
        repository: { id: 400, full_name: fullName, private: true },
        pullRequest: { number, base: { sha: SHA_BASE_1, repo: { id: 400 } }, head: { sha: number === 41 ? SHA_HEAD_1 : SHA_HEAD_2 } },
      };
    },
    async readPullRequestDetails(_inst, fullName, number) {
      return {
        repository: { id: 400, full_name: fullName, private: true, default_branch: 'main' },
        pullRequest: {
          number,
          state: 'open',
          draft: false,
          title: `PR ${number}`,
          html_url: `https://github.com/acme/guard/pull/${number}`,
          mergeable: number === 41 ? false : true,
          mergeable_state: number === 41 ? 'dirty' : 'clean',
          labels: [],
          author: { login: 'dev', type: 'User' },
          base: { ref: 'main', sha: SHA_BASE_1, repo: { id: 400, full_name: 'acme/guard' } },
          head: { ref: `feat/${number}`, sha: number === 41 ? SHA_HEAD_1 : SHA_HEAD_2, repo: { full_name: 'acme/guard' } },
        },
      };
    },
  };

  const app = buildServer({
    webhookSecret: WEBHOOK_SECRET,
    snapshotRoot: join(root, 'snapshots'),
    testRepo: 'owner/other',
    root,
    publicOrigin: ORIGIN,
    adminToken: ADMIN_TOKEN,
  }, github);
  t.after(() => app.close());

  const sendCiFailure = async (delivery: string, prNumber: number, headSha: string) => {
    const raw = JSON.stringify({
      action: 'completed',
      installation: { id: 15 },
      repository: { id: 400, full_name: 'acme/guard' },
      check_suite: { id: prNumber * 10, head_branch: `feat/${prNumber}`, head_sha: headSha, conclusion: 'failure', pull_requests: [{ number: prNumber }] },
    });
    return app.inject({
      method: 'POST',
      url: '/github/webhook',
      payload: raw,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signWebhook(raw), 'x-github-event': 'check_suite', 'x-github-delivery': delivery },
    });
  };

  assert.equal((await sendCiFailure('del-ci-41', 41, SHA_HEAD_1)).statusCode, 202);
  assert.equal((await sendCiFailure('del-ci-42', 42, SHA_HEAD_2)).statusCode, 202);

  const store = await openCommunicationStore(root);
  t.after(() => closeCommunicationStore(store));
  const dispatched: string[] = [];
  await processAutomationQueue(store, github, { root, controlPlaneDb: db }, async trigger => {
    dispatched.push(trigger.trigger_id);
  });
  assert.equal(dispatched.length, 0);

  const ledger = await store.listAutomationTriggers({ repo: 'acme/guard', limit: 10 });
  assert.ok(ledger.some(row => row.pr_number === 41 && row.status === 'skipped' && row.skip_reason === 'pr_conflicted'));
  assert.ok(ledger.some(row => row.pr_number === 42 && row.status === 'skipped' && row.skip_reason === 'awaiting_approval'));
});

test('P1 ci_failed allows cross-task handoff after /conflict push while still blocking /ci self-loops', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-wf-handoff-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const report = await bootstrapControlPlane({ root, repositories: [{ fullName: 'acme/handoff' }] });
  const repo = report.repositories[0];
  const db = await openControlPlaneDb(root);
  t.after(() => db.close());
  await createRepositoryActorPermission(db, repo.id, { githubUserId: '501', loginCached: 'dev', tier: 'lv1' });
  const rules = await listWorkflowRules(db, repo.id);
  const autoCi = rules.find(rule => rule.slug === 'auto-ci')!;
  await updateWorkflowRule(db, autoCi.id, { enabled: true }, { expectedRevision: autoCi.revision });

  // PR #51 head was pushed by /conflict -> auto-ci should hand off and queue!
  await writeState(statePath(patchpawPaths(root).state, 'acme/handoff', 51), {
    repo: 'acme/handoff',
    pr_number: 51,
    run_id: 'conflict-run-51',
    current_head_sha: SHA_HEAD_1,
    phase: 'conflict_completed',
    repair_attempts: 1,
    last_patchpaw_commit: SHA_HEAD_1,
    last_patchpaw_task: 'conflict',
    waiting_for_ci: false,
    active: false,
    pid: 0,
  });

  // PR #52 head was pushed by /ci -> auto-ci must stay blocked by bot_push_ignored!
  await writeState(statePath(patchpawPaths(root).state, 'acme/handoff', 52), {
    repo: 'acme/handoff',
    pr_number: 52,
    run_id: 'ci-run-52',
    current_head_sha: SHA_HEAD_2,
    phase: 'ci_completed',
    repair_attempts: 1,
    last_patchpaw_commit: SHA_HEAD_2,
    last_patchpaw_task: 'ci',
    waiting_for_ci: false,
    active: false,
    pid: 0,
  });

  const github: GitHubReader = {
    async readPullRequest(_inst, fullName, number) {
      return {
        repository: { id: 500, full_name: fullName, private: true },
        pullRequest: { number, base: { sha: SHA_BASE_1, repo: { id: 500 } }, head: { sha: number === 51 ? SHA_HEAD_1 : SHA_HEAD_2 } },
      };
    },
    async readPullRequestDetails(_inst, fullName, number) {
      return {
        repository: { id: 500, full_name: fullName, private: true, default_branch: 'main' },
        pullRequest: {
          number,
          state: 'open',
          draft: false,
          title: `PR ${number}`,
          html_url: `https://github.com/acme/handoff/pull/${number}`,
          mergeable: true,
          mergeable_state: 'unstable',
          labels: [],
          author: { id: '501', login: 'dev', type: 'User' },
          base: { ref: 'main', sha: SHA_BASE_1, repo: { id: 500, full_name: 'acme/handoff' } },
          head: { ref: `feat/${number}`, sha: number === 51 ? SHA_HEAD_1 : SHA_HEAD_2, repo: { full_name: 'acme/handoff' } },
        },
      };
    },
  };

  const app = buildServer({
    webhookSecret: WEBHOOK_SECRET,
    snapshotRoot: join(root, 'snapshots'),
    testRepo: 'owner/other',
    root,
    publicOrigin: ORIGIN,
    adminToken: ADMIN_TOKEN,
  }, github);
  t.after(() => app.close());

  const sendCi = async (delivery: string, prNumber: number, headSha: string) => {
    const raw = JSON.stringify({
      action: 'completed',
      installation: { id: 16 },
      repository: { id: 500, full_name: 'acme/handoff' },
      check_suite: { id: prNumber * 10, head_branch: `feat/${prNumber}`, head_sha: headSha, conclusion: 'failure', pull_requests: [{ number: prNumber }] },
    });
    return app.inject({
      method: 'POST',
      url: '/github/webhook',
      payload: raw,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signWebhook(raw), 'x-github-event': 'check_suite', 'x-github-delivery': delivery },
    });
  };

  assert.equal((await sendCi('del-handoff-51', 51, SHA_HEAD_1)).statusCode, 202);
  assert.equal((await sendCi('del-handoff-52', 52, SHA_HEAD_2)).statusCode, 202);

  const store = await openCommunicationStore(root);
  t.after(() => closeCommunicationStore(store));
  const dispatched: number[] = [];
  await processAutomationQueue(store, github, { root, controlPlaneDb: db }, async trigger => {
    dispatched.push(trigger.pr_number);
  });
  assert.deepEqual(dispatched, [51]);

  const ledger = await store.listAutomationTriggers({ repo: 'acme/handoff', limit: 10 });
  assert.ok(ledger.some(row => row.pr_number === 51 && row.status === 'queued'));
  assert.ok(ledger.some(row => row.pr_number === 52 && row.status === 'skipped' && row.skip_reason === 'bot_push_ignored'));
});

