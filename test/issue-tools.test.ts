import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { createTaskSession, runtimeExecutionFromSnapshot } from '../src/harness/runtime.ts';
import { Trace } from '../src/harness/trace.ts';
import {
  ALL_ISSUE_TOOL_NAMES,
  ISSUE_ACTIVATION_TOOL_NAME,
  ISSUE_TOOL_NAMES,
  createProgressiveIssueTools,
} from '../src/harness/issue-tools.ts';
import { buildServer } from '../src/server/app.ts';
import { normalizePullRequestClosedEvent } from '../src/github/automation-webhook.ts';
import { buildIssueMarker, computeIssueFingerprint, parseIssueMarker, parsePrLinkedIssuesBlock, upsertPrLinkedIssuesBlock } from '../src/github/issues.ts';
import { ScmIssueError, type ScmIssue, type ScmIssueAdapter, type ScmIssueComment, type ScmIssueDetail, type ScmIssueLabel, type ScmLinkedIssue } from '../src/scm/types.ts';
import type { CommandSnapshot } from '../src/control-plane/snapshots.ts';
import { git } from '../src/workspace/git.ts';
import { fixture as prFixture } from './helpers/pr-fixture.ts';
import { runPullRequest } from '../src/runner/pull-request.ts';
import { getRepositoryByName, openControlPlaneDb, closeControlPlaneDb, updateRepository } from '../src/control-plane/index.ts';

type Reply = { text?: string; tool?: string; args?: Record<string, unknown> };
type RecordedRequest = {
  tools?: Array<{ function: { name: string } }>;
  messages?: Array<{ role?: string; content?: unknown }>;
};

async function createGitWorkspace(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  await git(workspace, ['init', '-b', 'main']);
  await git(workspace, ['config', 'user.name', 'Fixture']);
  await git(workspace, ['config', 'user.email', 'fixture@localhost']);
  await writeFile(join(workspace, 'app.ts'), 'export const ok = true;\n');
  await git(workspace, ['add', '.']);
  await git(workspace, ['commit', '-m', 'init']);
  const head = (await git(workspace, ['rev-parse', 'HEAD'])).stdout.trim();
  return { root, ws: { path: workspace, initialHead: head, mainSha: head, unmerged: [], mergePending: false } };
}

async function withMockProvider(replies: Reply[], run: (requests: RecordedRequest[], baseUrl: string) => Promise<void>) {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as RecordedRequest;
    requests.push(body);
    const reply = replies[requests.length - 1] ?? { text: 'Done.' };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      id: `resp-${requests.length}`,
      model: 'fixture-model',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: reply.text ?? (reply.tool ? '' : 'Done.'),
          ...(reply.tool ? {
            tool_calls: [{
              id: `call-${requests.length}`,
              type: 'function',
              function: { name: reply.tool, arguments: JSON.stringify(reply.args ?? {}) },
            }],
          } : {}),
        },
        finish_reason: reply.tool ? 'tool_calls' : 'stop',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = { key: process.env.ZAI_API_KEY, url: process.env.ZAI_BASE_URL };
  process.env.ZAI_API_KEY = 'fixture-key';
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  process.env.ZAI_BASE_URL = baseUrl;
  try {
    await run(requests, baseUrl);
  } finally {
    for (const [name, value] of [['ZAI_API_KEY', previous.key], ['ZAI_BASE_URL', previous.url]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function makeSnapshot(baseUrl: string, overrides: {
  templateType?: CommandSnapshot['template_type'];
  permission?: 'read_only' | 'read_write' | 'read_write_approval';
  issuesEnabled?: boolean;
  issuesMaxPerPr?: number;
} = {}): CommandSnapshot {
  const templateType = overrides.templateType ?? 'review';
  const permission = overrides.permission ?? 'read_only';
  return {
    schema_version: 'patchpaw.command-snapshot.v1',
    snapshot_id: `snap-${templateType}`,
    execution_id: `exec-${templateType}`,
    repository: {
      id: 'repo-1',
      full_name: 'owner/lab',
      ...(overrides.issuesEnabled !== undefined ? { issues_enabled: overrides.issuesEnabled } : {}),
      ...(overrides.issuesMaxPerPr !== undefined ? { issues_max_per_pr: overrides.issuesMaxPerPr } : {}),
    },
    target: templateType === 'conversation' ? 'conversation' : 'command',
    template_type: templateType,
    ...(templateType === 'conversation'
      ? { conversation_profile: { id: 'conv-1', revision: 1, permission: 'read_only', enabled: true } }
      : { command: { id: 'cmd-1', slash_name: `/${templateType}`, revision: 1, execution_type: templateType, permission, enabled: true } }),
    composition: {
      output_contract: { kind: 'none' },
      parts: [{
        kind: 'prompt',
        position: 1,
        asset_id: 'prompt-1',
        slug: 'main',
        role: 'main',
        revision: 1,
        sha256: 'abc',
        content: 'Complete the task.',
      }],
    },
    output_budget: { requested: 60_000, effective: 60_000, source: 'default', wire_key: 'max_tokens' },
    provider: {
      id: 'prov-1',
      type: 'zhipu',
      display_name: 'Fixture',
      base_url: baseUrl,
      revision: 1,
      credential_ref: 'env:ZAI_API_KEY',
      model: { id: 'm-1', identifier: 'fixture-model', display_name: 'Fixture', revision: 1 },
      request_options: {},
    },
    toolset_version: 'patchpaw-toolset-v1',
    snapshot_created_at: new Date(0).toISOString(),
  };
}

function createInMemoryIssueAdapter(options: { initialIssues?: ScmIssue[]; initialLabels?: ScmIssueLabel[]; initialPrBody?: string } = {}) {
  let nextIssueNumber = 100;
  let nextCommentId = 500;
  let prBody = options.initialPrBody ?? 'Author PR description.';
  const issues = new Map<number, ScmIssue>();
  const comments = new Map<number, ScmIssueComment[]>();
  const labels = new Map<string, ScmIssueLabel>();
  for (const label of options.initialLabels ?? [{ name: 'bug', color: 'd73a4a' }]) {
    labels.set(label.name.toLowerCase(), label);
  }
  for (const issue of options.initialIssues ?? []) {
    issues.set(issue.number, issue);
    nextIssueNumber = Math.max(nextIssueNumber, issue.number + 1);
  }

  const adapter: ScmIssueAdapter = {
    async listIssues(_projectId, opts) {
      let list = [...issues.values()];
      if (opts?.state && opts.state !== 'all') list = list.filter(item => item.state === opts.state);
      if (opts?.labels?.length) {
        const wanted = new Set(opts.labels.map(label => label.toLowerCase()));
        list = list.filter(item => item.labels.some(label => wanted.has(label.toLowerCase())));
      }
      return list.slice(0, opts?.limit ?? 30);
    },
    async getIssue(_projectId, issueNumber, opts): Promise<ScmIssueDetail> {
      const issue = issues.get(issueNumber);
      if (!issue) throw new ScmIssueError('not_found', `Issue #${issueNumber} not found`, 404);
      return {
        ...issue,
        comments: opts?.includeComments === false ? [] : [...(comments.get(issueNumber) ?? [])],
      };
    },
    async listLabels() {
      return [...labels.values()];
    },
    async createIssue(_projectId, input) {
      const num = nextIssueNumber++;
      for (const name of input.labels ?? []) {
        if (!labels.has(name.toLowerCase())) labels.set(name.toLowerCase(), { name });
      }
      const created: ScmIssue = {
        number: num,
        title: input.title,
        body: input.body,
        state: 'open',
        labels: [...(input.labels ?? [])],
        url: `https://github.com/owner/lab/issues/${num}`,
        author: { id: '999', login: 'patchpawwww[bot]' },
        commentsCount: 0,
      };
      issues.set(num, created);
      return created;
    },
    async commentIssue(_projectId, issueNumber, body) {
      const issue = issues.get(issueNumber);
      if (!issue) throw new ScmIssueError('not_found', `Issue #${issueNumber} not found`, 404);
      const comment: ScmIssueComment = {
        id: nextCommentId++,
        author: 'patchpawwww[bot]',
        authorId: '999',
        body,
        url: `${issue.url}#issuecomment-${nextCommentId}`,
      };
      const existing = comments.get(issueNumber) ?? [];
      existing.push(comment);
      comments.set(issueNumber, existing);
      issue.commentsCount = existing.length;
      return comment;
    },
    async updateIssue(_projectId, issueNumber, input) {
      const issue = issues.get(issueNumber);
      if (!issue) throw new ScmIssueError('not_found', `Issue #${issueNumber} not found`, 404);
      if (input.title !== undefined) issue.title = input.title;
      if (input.body !== undefined) issue.body = input.body;
      if (input.labels !== undefined) issue.labels = [...input.labels];
      if (input.addLabels?.length) {
        issue.labels = [...new Set([...issue.labels, ...input.addLabels])];
      }
      if (input.state !== undefined) issue.state = input.state;
      if (input.stateReason !== undefined) issue.stateReason = input.stateReason;
      return issue;
    },
    async closeIssue(_projectId, issueNumber, input) {
      const issue = issues.get(issueNumber);
      if (!issue) throw new ScmIssueError('not_found', `Issue #${issueNumber} not found`, 404);
      if (input?.comment) await adapter.commentIssue('owner/lab', issueNumber, input.comment);
      issue.state = 'closed';
      issue.stateReason = input?.reason ?? 'completed';
      return issue;
    },
    async linkIssuesToChangeRequest(_projectId, _prNumber, issueNumbers) {
      const nextBody = upsertPrLinkedIssuesBlock(prBody, issueNumbers);
      const updated = nextBody !== prBody;
      prBody = nextBody;
      return { updated, linkedIssueNumbers: parsePrLinkedIssuesBlock(prBody) };
    },
    async listLinkedIssues(_projectId, prNumber, opts): Promise<ScmLinkedIssue[]> {
      const linked: ScmLinkedIssue[] = [];
      for (const issue of issues.values()) {
        const marker = parseIssueMarker(issue.body);
        if (!marker || marker.prNumber !== prNumber) continue;
        if (opts?.linkMode && marker.linkMode !== opts.linkMode) continue;
        if (opts?.state && opts.state !== 'all' && issue.state !== opts.state) continue;
        linked.push({ ...issue, marker });
      }
      return linked;
    },
    async closeUnmergedChangeRequestIssues(_projectId, prNumber, opts) {
      const targets = await adapter.listLinkedIssues('owner/lab', prNumber, { linkMode: 'closes', state: 'open' });
      const closed: number[] = [];
      for (const issue of targets) {
        await adapter.closeIssue('owner/lab', issue.number, { comment: opts?.comment, reason: opts?.reason ?? 'not_planned' });
        closed.push(issue.number);
      }
      return { ok: true, closed, errors: [] };
    },
  };

  return {
    adapter,
    getPrBody: () => prBody,
    getIssues: () => [...issues.values()],
    getComments: (num: number) => [...(comments.get(num) ?? [])],
  };
}

function toolNames(req: RecordedRequest | undefined) {
  return (req?.tools ?? []).map(tool => tool.function.name);
}

test('progressive activation starts with activate_issue_tools only and unlocks full tools after activation across read-only and writable tasks', async t => {
  const { root, ws } = await createGitWorkspace('patchpaw-issue-prog-');
  t.after(async () => rm(root, { recursive: true, force: true }));

  const store = createInMemoryIssueAdapter();
  for (const [taskName, readOnly, permission] of [
    ['review', true, 'read_only'],
    ['conversation', true, 'read_only'],
    ['custom', false, 'read_write'],
    ['ci', false, 'read_write'],
    ['conflict', true, 'read_only'],
  ] as const) {
    await withMockProvider([
      { tool: ISSUE_ACTIVATION_TOOL_NAME, args: {} },
      { tool: 'list_labels', args: {} },
      {
        tool: 'create_issue',
        args: {
          title: `Issue from ${taskName}`,
          body: 'Detailed finding',
          labels: ['bug', 'needs-triage'],
          link_to_pr: 'closes',
        },
      },
      { text: `Completed ${taskName}` },
    ], async (requests, baseUrl) => {
      const execution = runtimeExecutionFromSnapshot(
        makeSnapshot(baseUrl, { templateType: taskName, permission }),
        root,
        { ZAI_API_KEY: 'fixture-key' },
      );
      const session = createTaskSession({
        task: taskName,
        prompt: '',
        ws,
        trace: new Trace(join(root, `trace-${taskName}`)),
        runId: `run-${taskName}`,
        readOnly,
        execution,
        issueContext: {
          adapter: store.adapter,
          projectId: 'owner/lab',
          repo: 'owner/lab',
          prNumber: 7,
          prUrl: 'https://github.com/owner/lab/pull/7',
          commitSha: ws.initialHead,
        },
      });
      try {
        const answer = await session.turn(`Run ${taskName}`);
        assert.match(answer, new RegExp(`Completed ${taskName}`));
      } finally {
        await session.close();
      }

      const initialTools = toolNames(requests[0]);
      assert.ok(initialTools.includes(ISSUE_ACTIVATION_TOOL_NAME), `${taskName} exposes activate_issue_tools initially`);
      for (const hiddenTool of ISSUE_TOOL_NAMES) {
        assert.ok(!initialTools.includes(hiddenTool), `${taskName} hides ${hiddenTool} before activation`);
      }

      const systemText = JSON.stringify(requests[0].messages);
      assert.match(systemText, /activate_issue_tools/);

      const unlockedTools = toolNames(requests[1]);
      assert.ok(!unlockedTools.includes(ISSUE_ACTIVATION_TOOL_NAME), `${taskName} hides activate_issue_tools after activation`);
      for (const issueTool of ISSUE_TOOL_NAMES) {
        assert.ok(unlockedTools.includes(issueTool), `${taskName} unlocks ${issueTool} after activation`);
      }

      const skillToolMessage = requests[1].messages?.find(m => m.role === 'tool');
      assert.ok(skillToolMessage, 'activation tool result is returned to the model');
      assert.match(String(skillToolMessage?.content), /patchpaw:linked-issues:start/);
    });
  }

  assert.equal(store.getIssues().length, 5);
  assert.deepEqual(parsePrLinkedIssuesBlock(store.getPrBody()), [100, 101, 102, 103, 104]);
  assert.match(store.getPrBody(), /^Author PR description\./);
  assert.match(store.getPrBody(), /Closes #100/);
  assert.match(store.getPrBody(), /Closes #104/);
});

test('issue tools stay disabled when issuesEnabled=false or adapter is absent', async t => {
  const { root, ws } = await createGitWorkspace('patchpaw-issue-disabled-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const store = createInMemoryIssueAdapter();

  await withMockProvider([{ text: 'Done without issues' }], async (requests, baseUrl) => {
    const disabledExecution = runtimeExecutionFromSnapshot(
      makeSnapshot(baseUrl, { templateType: 'review', permission: 'read_only', issuesEnabled: false }),
      root,
      { ZAI_API_KEY: 'fixture-key' },
    );
    const s1 = createTaskSession({
      task: 'review',
      prompt: '',
      ws,
      trace: new Trace(join(root, 'trace-disabled')),
      runId: 'run-disabled',
      readOnly: true,
      execution: disabledExecution,
      issueContext: {
        adapter: store.adapter,
        projectId: 'owner/lab',
        repo: 'owner/lab',
        prNumber: 7,
      },
    });
    try {
      await s1.turn('Review');
    } finally {
      await s1.close();
    }
    const s2 = createTaskSession({
      task: 'review',
      prompt: '',
      ws,
      trace: new Trace(join(root, 'trace-no-adapter')),
      runId: 'run-no-adapter',
      readOnly: true,
      execution: runtimeExecutionFromSnapshot(makeSnapshot(baseUrl, { issuesEnabled: true }), root, { ZAI_API_KEY: 'fixture-key' }),
      issueContext: {
        adapter: undefined,
        projectId: 'gitlab:1:project:9',
        repo: 'group/proj',
        prNumber: 7,
      },
    });
    try {
      await s2.turn('Review');
    } finally {
      await s2.close();
    }

    for (const req of requests) {
      const names = toolNames(req);
      for (const issueTool of ALL_ISSUE_TOOL_NAMES) {
        assert.ok(!names.includes(issueTool), `disabled session must not expose ${issueTool}`);
      }
      assert.doesNotMatch(JSON.stringify(req.messages), /activate_issue_tools/);
    }
  });
});

test('issue tools handle 403 and remote errors softly without crashing the run', async t => {
  const { root, ws } = await createGitWorkspace('patchpaw-issue-soft-err-');
  t.after(async () => rm(root, { recursive: true, force: true }));

  const baseStore = createInMemoryIssueAdapter();
  const forbiddenAdapter: ScmIssueAdapter = {
    ...baseStore.adapter,
    async listIssues() {
      throw new ScmIssueError('permission_denied', 'Resource not accessible by integration', 403, 'Issues: Read and write');
    },
    async createIssue() {
      throw new ScmIssueError('permission_denied', 'Resource not accessible by integration', 403, 'Issues: Read and write');
    },
    async listLinkedIssues() {
      return [];
    },
  };

  await withMockProvider([
    { tool: ISSUE_ACTIVATION_TOOL_NAME, args: {} },
    { tool: 'list_issues', args: { state: 'open' } },
    { tool: 'create_issue', args: { title: 'Blocked issue', body: 'Should degrade cleanly', link_to_pr: 'related' } },
    { text: 'Review completed; Issue creation skipped due to missing Issues: Read and write permission (403).' },
  ], async (requests, baseUrl) => {
    const execution = runtimeExecutionFromSnapshot(makeSnapshot(baseUrl), root, { ZAI_API_KEY: 'fixture-key' });
    const session = createTaskSession({
      task: 'review',
      prompt: '',
      ws,
      trace: new Trace(join(root, 'trace-403')),
      runId: 'run-403',
      readOnly: true,
      execution,
      issueContext: {
        adapter: forbiddenAdapter,
        projectId: 'owner/lab',
        repo: 'owner/lab',
        prNumber: 7,
      },
    });
    try {
      const answer = await session.turn('Review PR');
      assert.match(answer, /403/);
    } finally {
      await session.close();
    }

    const toolOutputs = requests
      .flatMap(req => req.messages ?? [])
      .filter(msg => msg.role === 'tool')
      .map(msg => JSON.parse(String(msg.content)));
    const listErr = toolOutputs.find(item => item.error_code === 'permission_denied');
    assert.ok(listErr, '403 returns structured permission_denied error');
    assert.equal(listErr.ok, false);
    assert.equal(listErr.status, 403);
    assert.equal(listErr.missing_permission, 'Issues: Read and write');
  });
});

test('per-PR cap (default 7), fingerprint dedup, related vs closes linking, and issue actions work accurately', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-issue-cap-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const preExistingFp = computeIssueFingerprint({ title: 'Existing bug', path: 'src/a.ts', line: 10 });
  const preExistingIssue: ScmIssue = {
    number: 50,
    title: 'Existing bug',
    body: `Already tracked\n\n${buildIssueMarker({ prNumber: 7, repo: 'owner/lab', linkMode: 'related', fingerprint: preExistingFp })}`,
    state: 'open',
    labels: ['bug'],
    url: 'https://github.com/owner/lab/issues/50',
    author: { id: '999', login: 'patchpawwww[bot]' },
  };
  const store = createInMemoryIssueAdapter({ initialIssues: [preExistingIssue] });
  const controller = createProgressiveIssueTools(
    {
      adapter: store.adapter,
      projectId: 'owner/lab',
      repo: 'owner/lab',
      prNumber: 7,
      prUrl: 'https://github.com/owner/lab/pull/7',
      commitSha: 'a'.repeat(40),
    },
    new Trace(join(root, 'trace')),
  );
  assert.equal(controller.maxIssuesPerPr, 7);

  // Duplicate of existing open issue #50 should be rejected without creating a new issue.
  const dupRes = await controller.tools.create_issue.execute!(
    { title: 'Existing bug', body: 'Dup details', link_to_pr: 'related', path: 'src/a.ts', line: 10 },
    {} as never,
  ) as Record<string, unknown>;
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.error_code, 'duplicate_issue');
  assert.equal(dupRes.existing_issue_number, 50);

  // Comment on existing issue #50 works.
  const commentRes = await controller.tools.comment_issue.execute!(
    { issue_number: 50, body: 'Seen again in commit aaaaaaaa' },
    {} as never,
  ) as Record<string, unknown>;
  assert.equal(commentRes.ok, true);
  assert.equal(store.getComments(50).length, 1);

  // Create 6 more issues (1 existing + 6 new = 7 total, reaching the default cap of 7).
  for (let i = 1; i <= 6; i++) {
    const res = await controller.tools.create_issue.execute!(
      {
        title: `Finding ${i}`,
        body: `Details ${i}`,
        link_to_pr: i === 1 ? 'closes' : 'related',
        labels: ['bug', `custom-label-${i}`],
      },
      {} as never,
    ) as Record<string, unknown>;
    assert.equal(res.ok, true, `issue ${i} should succeed`);
    assert.equal(res.pr_body_linked, i === 1);
  }
  assert.deepEqual(parsePrLinkedIssuesBlock(store.getPrBody()), [100]);

  // 8th issue for this PR must hit issue_limit_reached.
  const overflowRes = await controller.tools.create_issue.execute!(
    { title: 'Overflow finding 8', body: 'Should exceed cap', link_to_pr: 'related' },
    {} as never,
  ) as Record<string, unknown>;
  assert.equal(overflowRes.ok, false);
  assert.equal(overflowRes.error_code, 'issue_limit_reached');
  assert.equal(overflowRes.limit, 7);
  assert.equal(overflowRes.current_count, 7);

  // Update and close work cleanly.
  const updRes = await controller.tools.update_issue.execute!(
    { issue_number: 100, add_labels: ['high-priority'] },
    {} as never,
  ) as { ok: boolean; issue: ScmIssue };
  assert.equal(updRes.ok, true);
  assert.ok(updRes.issue.labels.includes('high-priority'));

  const closeRes = await controller.tools.close_issue.execute!(
    { issue_number: 100, comment: 'Fixed in latest push', reason: 'completed' },
    {} as never,
  ) as { ok: boolean; issue: ScmIssue };
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.issue.state, 'closed');

  // Verify custom per-PR limit (e.g. 2) is honored.
  const customCapStore = createInMemoryIssueAdapter();
  const customCapController = createProgressiveIssueTools(
    {
      adapter: customCapStore.adapter,
      projectId: 'owner/lab',
      repo: 'owner/lab',
      prNumber: 8,
      issuesMaxPerPr: 2,
    },
    new Trace(join(root, 'trace-custom-cap')),
  );
  assert.equal(customCapController.maxIssuesPerPr, 2);
  for (let i = 1; i <= 2; i++) {
    const res = await customCapController.tools.create_issue.execute!(
      { title: `Custom cap ${i}`, body: 'Body', link_to_pr: 'related' },
      {} as never,
    ) as { ok: boolean; issue?: ScmIssue };
    assert.equal(res.ok, true);
    assert.equal(parseIssueMarker(res.issue?.body)?.linkMode, 'related');
  }
  const third = await customCapController.tools.create_issue.execute!(
    { title: 'Custom cap 3', body: 'Body', link_to_pr: 'related' },
    {} as never,
  ) as Record<string, unknown>;
  assert.equal(third.ok, false);
  assert.equal(third.error_code, 'issue_limit_reached');
  assert.equal(third.limit, 2);
});

test('pull_request.closed webhook auto-closes closes-linked issues when unmerged, ignores merged PRs, and survives 403', async t => {
  const snapshotRoot = await mkdtemp(join(tmpdir(), 'patchpaw-pr-closed-hook-'));
  t.after(async () => rm(snapshotRoot, { recursive: true, force: true }));
  const secret = 'webhook-secret';
  const sign = (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

  const closesMarker = buildIssueMarker({ prNumber: 7, repo: 'owner/lab', linkMode: 'closes', fingerprint: 'fp-closes' });
  const relatedMarker = buildIssueMarker({ prNumber: 7, repo: 'owner/lab', linkMode: 'related', fingerprint: 'fp-related' });
  const closedCalls: Array<{ issue_number: number; state?: string; state_reason?: string }> = [];
  const commentCalls: Array<{ issue_number: number; body: string }> = [];
  let failWith403 = false;

  const mockOctokit = {
    async paginate(fn: (params: Record<string, unknown>) => Promise<{ data: unknown[] }>, params: Record<string, unknown>) {
      return (await fn(params)).data;
    },
    rest: {
      issues: {
        async listForRepo() {
          if (failWith403) {
            throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
          }
          return {
            data: [
              {
                number: 201,
                title: 'PR-coupled blocker',
                body: `Details\n\n${closesMarker}`,
                state: 'open',
                labels: [],
                html_url: 'https://github.com/owner/lab/issues/201',
                user: { id: 999, login: 'patchpawwww[bot]' },
              },
              {
                number: 202,
                title: 'Pre-existing related issue',
                body: `Details\n\n${relatedMarker}`,
                state: 'open',
                labels: [],
                html_url: 'https://github.com/owner/lab/issues/202',
                user: { id: 999, login: 'patchpawwww[bot]' },
              },
            ],
          };
        },
        async createComment(params: { issue_number: number; body: string }) {
          commentCalls.push({ issue_number: params.issue_number, body: params.body });
          return { data: { id: 1, html_url: 'https://github.com/owner/lab/issues/201#issuecomment-1', body: params.body, user: { id: 999, login: 'patchpawwww[bot]' } } };
        },
        async update(params: { issue_number: number; state?: string; state_reason?: string }) {
          closedCalls.push({ issue_number: params.issue_number, state: params.state, state_reason: params.state_reason });
          return {
            data: {
              number: params.issue_number,
              title: 'PR-coupled blocker',
              body: closesMarker,
              state: params.state ?? 'closed',
              state_reason: params.state_reason ?? 'not_planned',
              labels: [],
              html_url: `https://github.com/owner/lab/issues/${params.issue_number}`,
              user: { id: 999, login: 'patchpawwww[bot]' },
            },
          };
        },
      },
    },
  } as unknown as Octokit;

  const github = {
    async readPullRequest() {
      throw new Error('Should not be called for closed PR');
    },
    installation() {
      return mockOctokit;
    },
  };

  const app = buildServer({ webhookSecret: secret, snapshotRoot, testRepo: 'owner/lab' }, github);
  t.after(async () => app.close());

  // 1. Merged PR closed -> ignored, nothing closed.
  const mergedBody = JSON.stringify({
    action: 'closed',
    installation: { id: 42 },
    repository: { id: 10, full_name: 'owner/lab' },
    pull_request: { number: 7, merged: true },
  });
  const mergedRes = await app.inject({
    method: 'POST',
    url: '/github/webhook',
    payload: mergedBody,
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': sign(mergedBody),
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-merged',
    },
  });
  assert.equal(mergedRes.statusCode, 200);
  assert.equal(mergedRes.json().status, 'ignored');
  assert.equal(closedCalls.length, 0);

  // 2. Unmerged PR closed -> closes only 'closes'-linked issue #201, leaves 'related' #202 open.
  const unmergedBody = JSON.stringify({
    action: 'closed',
    installation: { id: 42 },
    repository: { id: 10, full_name: 'owner/lab' },
    pull_request: { number: 7, merged: false },
  });
  const unmergedRes = await app.inject({
    method: 'POST',
    url: '/github/webhook',
    payload: unmergedBody,
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': sign(unmergedBody),
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-unmerged',
    },
  });
  assert.equal(unmergedRes.statusCode, 200);
  assert.deepEqual(unmergedRes.json(), {
    status: 'unmerged_pr_issues_processed',
    delivery_id: 'deliv-unmerged',
    pr_number: 7,
    closed_issues: [201],
    ok: true,
  });
  assert.deepEqual(closedCalls, [{ issue_number: 201, state: 'closed', state_reason: 'not_planned' }]);
  assert.equal(commentCalls.length, 1);
  assert.equal(commentCalls[0].issue_number, 201);
  assert.match(commentCalls[0].body, /#7/);

  // 3. 403 permission error during webhook -> graceful 200 response without crashing webhook handling.
  failWith403 = true;
  const forbiddenRes = await app.inject({
    method: 'POST',
    url: '/github/webhook',
    payload: unmergedBody,
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': sign(unmergedBody),
      'x-github-event': 'pull_request',
      'x-github-delivery': 'deliv-403',
    },
  });
  assert.equal(forbiddenRes.statusCode, 200);
  assert.deepEqual(forbiddenRes.json(), {
    status: 'unmerged_pr_issues_processed',
    delivery_id: 'deliv-403',
    pr_number: 7,
    closed_issues: [],
    ok: false,
  });

  // Verify normalizer helper directly.
  assert.equal(normalizePullRequestClosedEvent({ action: 'opened' }, 'd1'), null);
  assert.deepEqual(normalizePullRequestClosedEvent(JSON.parse(unmergedBody), 'd2'), {
    event_kind: 'pr_closed',
    delivery_id: 'd2',
    installation_id: 42,
    repo: 'owner/lab',
    pr_number: 7,
    merged: false,
  });
});

test('runPullRequest exposes activate_issue_tools in review and omits it when issuesEnabled=false', async t => {
  const f = await prFixture(t, false);
  await f.mention('@patchpawwww /review', 201);
  const firstRun = await runPullRequest(f.config, 'owner/lab', 7);
  assert.equal(firstRun.status, 'review_completed');
  assert.ok(
    f.modelInputs[0].tools.some((tool: { function: { name: string } }) => tool.function.name === ISSUE_ACTIVATION_TOOL_NAME),
    'review task via runPullRequest exposes activate_issue_tools',
  );
  assert.ok(
    !f.modelInputs[0].tools.some((tool: { function: { name: string } }) => tool.function.name === 'create_issue'),
    'review task via runPullRequest does not expose create_issue before activation',
  );

  // Disable issues in control plane and verify activate_issue_tools is omitted on subsequent run.
  const db = await openControlPlaneDb(f.root);
  try {
    const repo = (await getRepositoryByName(db, 'owner/lab'))!;
    await updateRepository(db, repo.id, { issuesEnabled: false });
  } finally {
    closeControlPlaneDb(db);
  }
  const previousCount = f.modelInputs.length;
  await f.mention('@patchpawwww please explain', 202);
  const secondRun = await runPullRequest(f.config, 'owner/lab', 7);
  assert.equal(secondRun.status, 'conversation_completed');
  assert.ok(f.modelInputs.length > previousCount);
  assert.ok(
    !f.modelInputs[previousCount].tools.some((tool: { function: { name: string } }) => tool.function.name === ISSUE_ACTIVATION_TOOL_NAME),
    'conversation omits activate_issue_tools when issuesEnabled is false',
  );
});
