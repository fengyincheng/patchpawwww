import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Memory } from '@mastra/memory';
import { LibSQLStore } from '@mastra/libsql';
import { pathToFileURL } from 'node:url';
import {
  bootstrapControlPlane,
  createCommand,
  createPrompt,
  createWorkflowRule,
  listCommands,
  openControlPlaneDb,
} from '../src/control-plane/index.ts';
import { acquirePrLock, inspectPrLock } from '../src/runner/pr-lock.ts';
import { runPullRequest } from '../src/runner/pull-request.ts';
import { saveHumanReply } from '../src/runner/human-feedback.ts';
import {
  readPerRunState,
  readState,
  statePath,
  workerStatus,
  writePerRunState,
  writeState,
} from '../src/runner/state.ts';
import { closeCommunicationStore, openCommunicationStore } from '../src/runner/communication-store.ts';
import { dispatchIdleQueuedAutomationTriggers } from '../src/runner/automation-evaluator.ts';
import { reconcileDeadActiveRuns } from '../src/runner/pr-claim.ts';
import { inspectRunnablePrWork } from '../src/runner/runnable.ts';
import { patchpawPaths } from '../src/config/paths.ts';
import { createTaskSession } from '../src/harness/runtime.ts';
import { prMemoryPath, prThreadId } from '../src/harness/pr-memory.ts';
import { Trace } from '../src/harness/trace.ts';
import { buildTraceProjection } from '../src/observability/trace-projection.ts';
import { readStateForRun } from '../src/observability/run-reader.ts';
import { startOutboundScheduler } from '../src/runner/outbound-scheduler.ts';
import { enqueueReviewDelivery, listOutbound } from '../src/runner/outbound.ts';
import { fixture } from './helpers/pr-fixture.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(20);
  }
  throw new Error('waitFor timed out');
}

async function setupWorkflowRepo(root: string, repoName = 'owner/lab') {
  const report = await bootstrapControlPlane({ root, repositories: [{ fullName: repoName }] });
  const repo = report.repositories[0]!;
  const db = await openControlPlaneDb(root);
  const commands = await listCommands(db, repo.id);
  const reviewCmd = commands.find(c => c.slashName === 'review')!;
  const ciCmd = commands.find(c => c.slashName === 'ci')!;
  const readmePrompt = await createPrompt(db, {
    scope: 'repository',
    repositoryId: repo.id,
    slug: 'readme-explainer',
    title: 'PR README Explainer',
    content: 'CUSTOM_TASK_MARKER Explain PR #{{prNumber}} clearly without editing files.',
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
  const reviewRule = await createWorkflowRule(db, {
    repositoryId: repo.id,
    slug: 'p15-auto-review',
    displayName: 'P1.5 Auto Review',
    triggerType: 'pr_opened',
    commandId: reviewCmd.id,
    enabled: true,
  });
  const readmeRule = await createWorkflowRule(db, {
    repositoryId: repo.id,
    slug: 'p15-auto-readme',
    displayName: 'P1.5 Auto Readme',
    triggerType: 'pr_opened',
    commandId: readmeCmd.id,
    enabled: true,
  });
  const ciRule = await createWorkflowRule(db, {
    repositoryId: repo.id,
    slug: 'p15-auto-ci',
    displayName: 'P1.5 Auto CI',
    triggerType: 'ci_failed',
    commandId: ciCmd.id,
    enabled: true,
  });
  return { db, repo, reviewCmd, readmeCmd, ciCmd, reviewRule, readmeRule, ciRule };
}

async function enqueueTrigger(input: {
  root: string;
  repo: string;
  repositoryId: string;
  prNumber: number;
  ruleId: string;
  ruleSlug: string;
  triggerType: string;
  commandId: string;
  commandSlashName: string;
  deliveryId: string;
  triggerId: string;
  headSha: string;
  baseSha: string;
}) {
  const store = await openCommunicationStore(input.root);
  try {
    const now = new Date().toISOString();
    const existing = await store.getAutomationEventByDeliveryId(input.deliveryId);
    const event = existing ?? await store.insertAutomationEvent({
      deliveryId: input.deliveryId,
      repo: input.repo,
      eventKind: input.triggerType === 'ci_failed' ? 'check_suite_failed' : 'pr_lifecycle',
      prNumber: input.prNumber,
      branchRef: 'main',
      headSha: input.headSha,
      payload: {},
      now,
    }).then(r => r.record);
    const inserted = await store.insertAutomationTrigger({
      triggerId: input.triggerId,
      eventId: event!.id,
      repo: input.repo,
      repositoryId: input.repositoryId,
      prNumber: input.prNumber,
      ruleId: input.ruleId,
      ruleSlug: input.ruleSlug,
      ruleDisplayName: input.ruleSlug,
      triggerType: input.triggerType,
      commandId: input.commandId,
      commandSlashName: input.commandSlashName,
      headSha: input.headSha,
      baseSha: input.baseSha,
      dedupeKey: `${input.ruleSlug}:${input.headSha}`,
      status: 'queued',
      context: {
        event_delivery_id: input.deliveryId,
        event_kind: input.triggerType === 'ci_failed' ? 'check_suite_failed' : 'pr_lifecycle',
        installation_id: 42,
        summary: `Triggered ${input.ruleSlug}`,
      },
      now,
    });
    return inserted;
  } finally {
    await closeCommunicationStore(store);
  }
}

test('pr-lock enforces shared concurrency cap, writer anti-starvation, and dead-PID reclamation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'patchpaw-pr-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'pr-7.json');

  // 1. Multiple shared locks up to maxShared=2; 3rd shared waits until one releases.
  const r1 = await acquirePrLock(target, 'shared', { maxShared: 2 });
  const r2 = await acquirePrLock(target, 'shared', { maxShared: 2 });
  let snap = await inspectPrLock(target);
  assert.equal(snap.sharedOwners.length, 2);

  let r3Acquired = false;
  const r3Promise = acquirePrLock(target, 'shared', { maxShared: 2 }).then(rel => {
    r3Acquired = true;
    return rel;
  });
  await sleep(60);
  assert.equal(r3Acquired, false, 'maxShared=2 must block 3rd reader');
  await r1();
  const r3 = await r3Promise;
  assert.equal(r3Acquired, true);

  // 2. Writer anti-starvation: while r2 and r3 hold shared, writer registers waiter-exclusive;
  //    a subsequent reader r4 must wait behind the writer rather than starving it.
  const order: string[] = [];
  const writerPromise = acquirePrLock(target, 'exclusive', { maxShared: 4 }).then(async rel => {
    order.push('writer');
    await sleep(40);
    await rel();
  });
  await waitFor(async () => (await inspectPrLock(target)).exclusiveWaiters.length === 1);

  const r4Promise = acquirePrLock(target, 'shared', { maxShared: 4 }).then(async rel => {
    order.push('reader4');
    await rel();
  });
  await sleep(60);
  assert.deepEqual(order, [], 'neither writer nor reader4 may enter before active readers drain');

  await r2();
  await r3();
  await Promise.all([writerPromise, r4Promise]);
  assert.deepEqual(order, ['writer', 'reader4'], 'writer must run before newly arriving reader4');

  // 3. Dead PID reclamation (SIGKILL) for a real child holding shared lock.
  const lockModuleUrl = new URL('../src/runner/pr-lock.ts', import.meta.url).href;
  const child = spawn(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e',
    `import { acquirePrLock } from ${JSON.stringify(lockModuleUrl)};
     await acquirePrLock(${JSON.stringify(target)}, 'shared');
     process.stdout.write('LOCKED\\n');
     setInterval(() => {}, 1000);`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', chunk => {
      if (String(chunk).includes('LOCKED')) resolve();
    });
    child.once('error', reject);
  });
  assert.equal((await inspectPrLock(target)).sharedOwners.length, 1);
  child.kill('SIGKILL');
  await new Promise<void>(resolve => child.once('exit', () => resolve()));

  const reclaimedWriter = await acquirePrLock(target, 'exclusive', { timeoutMs: 2000 });
  await reclaimedWriter();
});

test('two read-only automation rules execute concurrently with isolated worktrees, traces, and outbox delivery', async t => {
  const f = await fixture(t, false);
  const { db, repo, reviewCmd, readmeCmd, reviewRule, readmeRule } = await setupWorkflowRepo(f.root);
  t.after(() => db.close());

  const bothActive = deferred<void>();
  let activeModelCalls = 0;
  let maxConcurrentModelCalls = 0;
  f.control.holdModel = async () => {
    activeModelCalls++;
    maxConcurrentModelCalls = Math.max(maxConcurrentModelCalls, activeModelCalls);
    if (maxConcurrentModelCalls >= 2) bothActive.resolve();
    await Promise.race([bothActive.promise, sleep(3000)]);
    activeModelCalls--;
  };

  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: reviewRule.id,
    ruleSlug: reviewRule.slug,
    triggerType: 'pr_opened',
    commandId: reviewCmd.id,
    commandSlashName: 'review',
    deliveryId: 'del-p15-read-1',
    triggerId: 'trig-p15-review',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });
  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: readmeRule.id,
    ruleSlug: readmeRule.slug,
    triggerType: 'pr_opened',
    commandId: readmeCmd.id,
    commandSlashName: 'readme',
    deliveryId: 'del-p15-read-2',
    triggerId: 'trig-p15-readme',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });

  const inspected = await inspectRunnablePrWork(f.root, 'owner/lab', 7, { controlPlaneDb: db, botLogin: f.config.botLogin });
  assert.equal(inspected.headMode, 'read');
  assert.equal(inspected.leadingReadCount, 2);

  const [res1, res2] = await Promise.all([
    runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7),
    runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7),
  ]);

  assert.equal(maxConcurrentModelCalls, 2, 'both read-only runs must overlap inside model execution');
  const statuses = [res1.status, res2.status].sort();
  assert.deepEqual(statuses, ['custom_completed', 'review_completed']);
  assert.notEqual(res1.run_id, res2.run_id);

  const store = await openCommunicationStore(f.root);
  try {
    const triggers = await store.listAutomationTriggers({ repo: 'owner/lab', limit: 10 });
    const tReview = triggers.find(item => item.trigger_id === 'trig-p15-review')!;
    const tReadme = triggers.find(item => item.trigger_id === 'trig-p15-readme')!;
    assert.equal(tReview.status, 'dispatched');
    assert.equal(tReadme.status, 'dispatched');
    assert.notEqual(tReview.run_id, tReadme.run_id);
  } finally {
    await closeCommunicationStore(store);
  }

  // Verify isolated worktrees were disposed, per-run states settled, and Trace Studio projections work.
  assert.deepEqual(await readdir(join(f.root, 'workspaces')), []);
  const finalState = await readState(statePath(patchpawPaths(f.root).state, 'owner/lab', 7));
  assert.equal(workerStatus(finalState), 'idle');
  assert.equal(finalState?.active_runs?.length ?? 0, 0);

  for (const runId of [String(res1.run_id), String(res2.run_id)]) {
    const perRun = await readPerRunState(patchpawPaths(f.root).runs, runId);
    assert.equal(perRun?.active, false);
    const resolvedState = await readStateForRun(f.root, runId);
    assert.equal(resolvedState?.run_id, runId);
    const projection = await buildTraceProjection(f.root, { runId });
    assert.equal(projection.run.status, 'succeeded');
    assert.equal(projection.run.worker, 'idle');
  }
});

test('write-capable task never overlaps read-only tasks and is not starved by later readers', async t => {
  const f = await fixture(t, false);
  const { db, repo, reviewCmd, readmeCmd, reviewRule, readmeRule } = await setupWorkflowRepo(f.root);
  t.after(() => db.close());

  const writePrompt = await createPrompt(db, {
    scope: 'repository',
    repositoryId: repo.id,
    slug: 'write-custom-prompt',
    title: 'Write Custom Prompt',
    content: 'CUSTOM_TASK_MARKER inspect PR #{{prNumber}} with write capability.',
  });
  const writeCmd = await createCommand(db, {
    repositoryId: repo.id,
    slashName: 'writecheck',
    displayName: '/writecheck',
    executionType: 'custom',
    permission: 'read_write',
    providerModelId: reviewCmd.providerModelId,
    enabled: true,
    promptBindings: [{ assetId: writePrompt.id, position: 1, enabled: true, bindingKind: 'main' }],
  });
  const writeRule = await createWorkflowRule(db, {
    repositoryId: repo.id,
    slug: 'p15-auto-writecheck',
    displayName: 'P1.5 Auto Write Check',
    triggerType: 'pr_synchronized',
    commandId: writeCmd.id,
    enabled: true,
  });

  const r1InModel = deferred<void>();
  const r1Release = deferred<void>();
  const timeline: Array<{ label: string; event: 'start' | 'end'; active: number }> = [];
  let active = 0;

  f.control.holdModel = async () => {
    active++;
    const idx = f.modelInputs.length;
    const label = idx === 1 ? 'read1' : idx === 2 ? 'write' : 'read2';
    timeline.push({ label, event: 'start', active });
    if (idx === 1) {
      r1InModel.resolve();
      await r1Release.promise;
    } else {
      await sleep(30);
    }
    timeline.push({ label, event: 'end', active });
    active--;
  };

  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: reviewRule.id,
    ruleSlug: reviewRule.slug,
    triggerType: 'pr_opened',
    commandId: reviewCmd.id,
    commandSlashName: 'review',
    deliveryId: 'del-mix-1',
    triggerId: 'trig-mix-r1',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });

  const pRead1 = runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7);
  await r1InModel.promise;

  // Queue read_write task and a second read (/readme) while read1 is active.
  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: writeRule.id,
    ruleSlug: writeRule.slug,
    triggerType: 'pr_synchronized',
    commandId: writeCmd.id,
    commandSlashName: 'writecheck',
    deliveryId: 'del-mix-2',
    triggerId: 'trig-mix-write',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });
  const pWriter = runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7);
  await waitFor(async () => (await inspectPrLock(statePath(patchpawPaths(f.root).state, 'owner/lab', 7))).exclusiveWaiters.length === 1);

  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: readmeRule.id,
    ruleSlug: readmeRule.slug,
    triggerType: 'pr_opened',
    commandId: readmeCmd.id,
    commandSlashName: 'readme',
    deliveryId: 'del-mix-3',
    triggerId: 'trig-mix-r2',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });
  const pRead2 = runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7);
  await sleep(50);
  // Writer & read2 must still be waiting while read1 holds the shared lock.
  assert.equal(f.modelInputs.length, 1);

  r1Release.resolve();
  const [resR1, resW, resR2] = await Promise.all([pRead1, pWriter, pRead2]);
  assert.equal(resR1.status, 'review_completed');
  assert.equal(resW.status, 'custom_completed');
  assert.equal(resR2.status, 'custom_completed');

  const writeStartIdx = timeline.findIndex(e => e.label === 'write' && e.event === 'start');
  const writeEndIdx = timeline.findIndex(e => e.label === 'write' && e.event === 'end');
  const read1EndIdx = timeline.findIndex(e => e.label === 'read1' && e.event === 'end');
  const read2StartIdx = timeline.findIndex(e => e.label === 'read2' && e.event === 'start');
  assert.ok(read1EndIdx < writeStartIdx, 'writer must start only after read1 ends');
  assert.ok(writeEndIdx < read2StartIdx, 'read2 must not starve writer and must start after writer ends');
  assert.equal(timeline[writeStartIdx]?.active, 1, 'writer must run exclusively');
});

test('/stop broadcasts stop to all active concurrent readers and /close refuses while readers are active', async t => {
  const f = await fixture(t, false);
  const { db, repo, reviewCmd, readmeCmd, reviewRule, readmeRule } = await setupWorkflowRepo(f.root);
  t.after(() => db.close());

  const path = statePath(patchpawPaths(f.root).state, 'owner/lab', 7);
  const bothRunning = deferred<void>();
  let inModel = 0;
  f.control.holdModel = async () => {
    inModel++;
    if (inModel >= 2) bothRunning.resolve();
    await sleep(4000);
  };

  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: reviewRule.id,
    ruleSlug: reviewRule.slug,
    triggerType: 'pr_opened',
    commandId: reviewCmd.id,
    commandSlashName: 'review',
    deliveryId: 'del-stop-1',
    triggerId: 'trig-stop-1',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });
  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: readmeRule.id,
    ruleSlug: readmeRule.slug,
    triggerType: 'pr_opened',
    commandId: readmeCmd.id,
    commandSlashName: 'readme',
    deliveryId: 'del-stop-2',
    triggerId: 'trig-stop-2',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });

  const p1 = runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7);
  const p2 = runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7);
  await bothRunning.promise;
  await waitFor(async () => (await inspectPrLock(path)).sharedOwners.length === 2);

  // /close while readers are active must refuse cleanly without destroying anything.
  await saveHumanReply(path, {
    repo: 'owner/lab',
    pr_number: 7,
    installation_id: 42,
    comment_id: 500,
    author: 'owner',
    body: '@patchpawwww /close',
    url: 'https://github.com/owner/lab/pull/7#issuecomment-500',
  });
  const closeAttempt = await runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7);
  assert.equal(closeAttempt.status, 'close_refused_active_worker');
  assert.equal(
    f.publishedComments.filter(comment => String(comment.body).includes('请先 /stop')).length,
    1,
    'active /close refusal must publish exactly one notice',
  );

  // Now post /stop: both concurrent readers must abort and settle cleanly.
  await saveHumanReply(path, {
    repo: 'owner/lab',
    pr_number: 7,
    installation_id: 42,
    comment_id: 501,
    author: 'owner',
    body: '@patchpawwww /stop',
    url: 'https://github.com/owner/lab/pull/7#issuecomment-501',
  });

  const [s1, s2] = await Promise.all([p1, p2]);
  assert.equal(s1.status, 'stopped');
  assert.equal(s2.status, 'stopped');

  const afterStop = await readState(path);
  assert.equal(workerStatus(afterStop), 'idle');
  assert.equal(afterStop?.active_stop, undefined);
  assert.ok(afterStop?.handled_comment_ids?.includes(500));
  assert.ok(afterStop?.handled_comment_ids?.includes(501));

  // After readers drain, /close must succeed cleanly.
  await saveHumanReply(path, {
    repo: 'owner/lab',
    pr_number: 7,
    installation_id: 42,
    comment_id: 502,
    author: 'owner',
    body: '@patchpawwww /close',
    url: 'https://github.com/owner/lab/pull/7#issuecomment-502',
  });
  const closed = await runPullRequest({ ...f.config, controlPlaneDb: db }, 'owner/lab', 7);
  assert.equal(closed.status, 'closed');
});

test('PR memory isolates concurrent read-only runs and merges completed blocks without interleaving', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-pr-mem-iso-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const memoryRoot = join(root, 'memory');
  const pr = { root: memoryRoot, repo: 'Owner/Repo', number: 12 };
  const threadId = prThreadId(pr.repo, pr.number);

  // Seed initial canonical history.
  await mkdir(memoryRoot, { recursive: true });
  const canonical = prMemoryPath(memoryRoot, pr.repo, pr.number);
  const seedStore = new LibSQLStore({ id: 'seed', url: pathToFileURL(canonical).href });
  const seedMem = new Memory({
    storage: seedStore,
    options: { lastMessages: 100, semanticRecall: false, workingMemory: { enabled: false }, generateTitle: false },
  });
  await seedMem.saveThread({
    thread: { id: threadId, resourceId: threadId, title: 'seed', createdAt: new Date(1_700_000_000_000), updatedAt: new Date(1_700_000_000_000) },
  });
  await seedMem.saveMessages({
    messages: [{
      id: 'seed-msg-1',
      threadId,
      resourceId: threadId,
      role: 'user',
      createdAt: new Date(1_700_000_000_000),
      content: { format: 2, parts: [{ type: 'text', text: 'seed-baseline-context' }] },
    }],
  });
  await seedMem.settled();
  await seedStore.close();

  const old = { key: process.env.ZAI_API_KEY, url: process.env.ZAI_BASE_URL };
  process.env.ZAI_API_KEY = 'fixture';
  process.env.ZAI_BASE_URL = 'https://model.fixture/v1';
  t.after(() => {
    for (const [k, v] of [['ZAI_API_KEY', old.key], ['ZAI_BASE_URL', old.url]]) {
      if (v === undefined) delete process.env[k!];
      else process.env[k!] = v;
    }
  });

  const seenByPrompt = new Map<string, string>();
  const runBFinished = deferred<void>();
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const joined = JSON.stringify(body.messages);
    const isRunC = joined.includes('PROMPT_RUN_C');
    const isRunA = !isRunC && joined.includes('PROMPT_RUN_A');
    const isRunB = !isRunC && joined.includes('PROMPT_RUN_B');
    if (isRunA) {
      // Wait until Run B finishes and merges its answer, then check if Run A sees Run B's in-flight/merged text!
      await runBFinished.promise;
      seenByPrompt.set('A', joined);
      return new Response(JSON.stringify({
        id: 'rep-a', model: 'fixture',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ANSWER_FROM_A' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (isRunB) {
      seenByPrompt.set('B', joined);
      return new Response(JSON.stringify({
        id: 'rep-b', model: 'fixture',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ANSWER_FROM_B' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    seenByPrompt.set('C', joined);
    return new Response(JSON.stringify({
      id: 'rep-c', model: 'fixture',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ANSWER_FROM_C' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { headers: { 'Content-Type': 'application/json' } });
  });

  const sessionA = createTaskSession({
    task: 'review',
    runId: 'iso-run-a',
    prompt: 'Review',
    readOnly: true,
    prMemory: { ...pr, isolation: 'isolated_snapshot' },
    trace: new Trace(join(root, 'runs', 'iso-run-a')),
    ws: { path: root, initialHead: '', mainSha: '', unmerged: [], mergePending: false },
  });
  const sessionB = createTaskSession({
    task: 'custom',
    runId: 'iso-run-b',
    prompt: 'Readme',
    readOnly: true,
    prMemory: { ...pr, isolation: 'isolated_snapshot' },
    trace: new Trace(join(root, 'runs', 'iso-run-b')),
    ws: { path: root, initialHead: '', mainSha: '', unmerged: [], mergePending: false },
  });

  const pA = sessionA.turn('PROMPT_RUN_A').finally(() => sessionA.close());
  await sleep(40);
  await sessionB.turn('PROMPT_RUN_B').finally(() => sessionB.close());
  runBFinished.resolve();
  await pA;

  // During execution, Run A must see seed baseline, NOT Run B's prompt/answer.
  assert.match(seenByPrompt.get('A') ?? '', /seed-baseline-context/);
  assert.doesNotMatch(seenByPrompt.get('A') ?? '', /PROMPT_RUN_B|ANSWER_FROM_B/);
  assert.match(seenByPrompt.get('B') ?? '', /seed-baseline-context/);
  assert.doesNotMatch(seenByPrompt.get('B') ?? '', /PROMPT_RUN_A|ANSWER_FROM_A/);

  // After both isolated sessions closed and merged, a follow-up session sees BOTH blocks cleanly in order!
  const sessionC = createTaskSession({
    task: 'conversation',
    runId: 'follow-up-c',
    prompt: 'Followup',
    readOnly: true,
    prMemory: { ...pr, isolation: 'shared_direct' },
    trace: new Trace(join(root, 'runs', 'follow-up-c')),
    ws: { path: root, initialHead: '', mainSha: '', unmerged: [], mergePending: false },
  });
  await sessionC.turn('PROMPT_RUN_C').finally(() => sessionC.close());

  const seenC = seenByPrompt.get('C') ?? '';
  assert.match(seenC, /seed-baseline-context/);
  assert.match(seenC, /ANSWER_FROM_B/);
  assert.match(seenC, /ANSWER_FROM_A/);
  assert.ok(seenC.indexOf('ANSWER_FROM_B') < seenC.indexOf('PROMPT_RUN_A'), 'Run B block must precede Run A block without interleaving');
});

test('reconcileDeadActiveRuns recovers crashed active_runs lease and settles stuck running trigger', async t => {
  const f = await fixture(t, false);
  const { db, repo, reviewCmd, reviewRule } = await setupWorkflowRepo(f.root);
  t.after(() => db.close());

  const path = statePath(patchpawPaths(f.root).state, 'owner/lab', 7);
  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: reviewRule.id,
    ruleSlug: reviewRule.slug,
    triggerType: 'pr_opened',
    commandId: reviewCmd.id,
    commandSlashName: 'review',
    deliveryId: 'del-crash-1',
    triggerId: 'trig-crash-1',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });

  const store = await openCommunicationStore(f.root);
  try {
    await store.claimAutomationTriggerById('trig-crash-1');
  } finally {
    await closeCommunicationStore(store);
  }

  // Spawn a real short-lived process, get its dead PID after it exits, and plant an active_runs lease.
  const shortChild = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await new Promise<void>(resolve => shortChild.once('exit', () => resolve()));
  const deadPid = shortChild.pid!;
  const crashedRunId = 'crashed-run-1';
  const runsRoot = patchpawPaths(f.root).runs;

  await writePerRunState(runsRoot, {
    repo: 'owner/lab',
    pr_number: 7,
    run_id: crashedRunId,
    mode: 'read',
    task: 'review',
    current_head_sha: 'a'.repeat(40),
    phase: 'review_running',
    waiting_for_ci: false,
    active: true,
    pid: deadPid,
    updated_at: new Date().toISOString(),
  });
  await writeState(path, {
    repo: 'owner/lab',
    pr_number: 7,
    run_id: crashedRunId,
    current_head_sha: 'a'.repeat(40),
    phase: 'review_running',
    repair_attempts: 0,
    last_patchpaw_commit: null,
    waiting_for_ci: false,
    active: true,
    pid: deadPid,
    active_runs: [{
      run_id: crashedRunId,
      pid: deadPid,
      mode: 'read',
      task: 'review',
      phase: 'review_running',
      started_at: new Date().toISOString(),
      trigger_id: 'trig-crash-1',
    }],
  });

  assert.equal(workerStatus(await readState(path)), 'interrupted');
  await reconcileDeadActiveRuns(f.root, path);

  const reconciled = await readState(path);
  assert.equal(workerStatus(reconciled), 'idle');
  assert.equal(reconciled?.active_runs?.length ?? 0, 0);
  const perRun = await readPerRunState(runsRoot, crashedRunId);
  assert.equal(perRun?.active, false);

  const storeAfter = await openCommunicationStore(f.root);
  try {
    const trigger = await storeAfter.getAutomationTrigger('trig-crash-1');
    assert.equal(trigger?.status, 'failed');
    assert.equal(trigger?.last_error?.code, 'worker_interrupted');
  } finally {
    await closeCommunicationStore(storeAfter);
  }
});

test('delayed review finalization converges even when a sibling concurrent run updated top-level state.run_id', async t => {
  const f = await fixture(t, false);
  const path = statePath(patchpawPaths(f.root).state, 'owner/lab', 7);
  const delayedRunId = 'delayed-review-run';
  const siblingRunId = 'sibling-readme-run';
  const { git } = await import('../src/workspace/git.ts');
  const headSha = (await git(f.remote, ['rev-parse', 'feature'])).stdout.trim();
  const workspace = join(f.root, 'workspaces', delayedRunId);
  await mkdir(workspace, { recursive: true });
  const trace = new Trace(join(f.root, 'runs', delayedRunId));
  trace.save('manifest.json', { run_id: delayedRunId, repo: 'owner/lab', pr_number: 7, workspace_path: workspace, started_at: new Date().toISOString() });
  trace.save('review.json', { head_sha: headSha, summary: 'summary', recommendation: 'comment', findings: [], limitations: [] });
  await writePerRunState(patchpawPaths(f.root).runs, {
    repo: 'owner/lab',
    pr_number: 7,
    run_id: delayedRunId,
    mode: 'read',
    task: 'review',
    current_head_sha: headSha,
    phase: 'review_publishing',
    waiting_for_ci: false,
    active: false,
    pid: process.pid,
    updated_at: new Date().toISOString(),
  });
  await writeState(path, {
    repo: 'owner/lab',
    pr_number: 7,
    run_id: siblingRunId,
    current_head_sha: headSha,
    phase: 'custom_completed',
    repair_attempts: 0,
    last_patchpaw_commit: null,
    waiting_for_ci: false,
    active: false,
    pid: process.pid,
    active_runs: [],
  });

  const stored = await enqueueReviewDelivery({
    root: f.root,
    repo: 'owner/lab',
    prNumber: 7,
    purpose: 'pr_review',
    semanticKey: `review:${delayedRunId}:${headSha}`,
    headSha,
    review: { summary: 'summary', recommendation: 'comment', findings: [], limitations: [] },
    mentions: ['owner'],
    botLogin: 'patchpawwww[bot]',
    runId: delayedRunId,
  });

  const scheduler = startOutboundScheduler({ ...f.config }, 5);
  await scheduler.ready;
  await waitFor(async () => {
    const items = await listOutbound(f.root, { repo: 'owner/lab', prNumber: 7 });
    const row = items.find(i => i.item.delivery_id === stored.item.delivery_id);
    return row?.item.status === 'delivered' && row?.item.lifecycle_status === 'finalized';
  });
  scheduler.stop();

  const result = JSON.parse(await readFile(join(f.root, 'runs', delayedRunId, 'result.json'), 'utf8'));
  assert.equal(result.status, 'review_completed');
  const perRun = await readPerRunState(patchpawPaths(f.root).runs, delayedRunId);
  assert.equal(perRun?.phase, 'review_completed');
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
});

test('dispatchIdleQueuedAutomationTriggers allows shared readers below cap and skips exclusive-locked PRs', async t => {
  const f = await fixture(t, false);
  const { db, repo, reviewCmd, reviewRule } = await setupWorkflowRepo(f.root);
  t.after(() => db.close());

  await enqueueTrigger({
    root: f.root,
    repo: 'owner/lab',
    repositoryId: repo.id,
    prNumber: 7,
    ruleId: reviewRule.id,
    ruleSlug: reviewRule.slug,
    triggerType: 'pr_opened',
    commandId: reviewCmd.id,
    commandSlashName: 'review',
    deliveryId: 'del-idle-1',
    triggerId: 'trig-idle-1',
    headSha: 'a'.repeat(40),
    baseSha: f.base,
  });

  const path = statePath(patchpawPaths(f.root).state, 'owner/lab', 7);
  const store = await openCommunicationStore(f.root);
  t.after(() => closeCommunicationStore(store));

  // While 1 shared reader is active (below default cap 4), dispatch still fires for queued trigger.
  const relShared = await acquirePrLock(path, 'shared');
  const dispatchedShared: string[] = [];
  await dispatchIdleQueuedAutomationTriggers(store, f.root, async trig => {
    dispatchedShared.push(trig.trigger_id);
  });
  assert.deepEqual(dispatchedShared, ['trig-idle-1']);
  await relShared();

  // While an exclusive writer holds the lock, dispatch is suppressed.
  const relExclusive = await acquirePrLock(path, 'exclusive');
  const dispatchedExclusive: string[] = [];
  await dispatchIdleQueuedAutomationTriggers(store, f.root, async trig => {
    dispatchedExclusive.push(trig.trigger_id);
  });
  assert.deepEqual(dispatchedExclusive, []);
  await relExclusive();
});


