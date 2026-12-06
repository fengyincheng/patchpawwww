import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapControlPlane } from '../src/control-plane/bootstrap.ts';
import { buildServer } from '../src/server/app.ts';
import type { GitHubReader } from '../src/github/client.ts';
import {
  buildTraceProjection,
  extractFromModelResponseExcerpt,
  listTraceRuns,
} from '../src/observability/trace-projection.ts';

const ORIGIN = 'http://admin.patchpaw.test';
const ENV = { ZAI_BASE_URL: 'https://provider.test/v1', ZAI_MODEL: 'glm-trace-fixture' };
const github = {} as GitHubReader;

async function writeSampleRun(root: string, runId: string, options: {
  repo?: string;
  prNumber?: number;
  command?: string;
  status?: string;
  startedAt?: string;
} = {}) {
  const dir = join(root, 'runs', runId);
  await mkdir(dir, { recursive: true });
  const repo = options.repo ?? 'acme/widget';
  const prNumber = options.prNumber ?? 42;
  const command = options.command ?? 'conflict';
  const startedAt = options.startedAt ?? '2026-09-26T05:06:22.000Z';

  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    run_id: runId,
    repo,
    pr_number: prNumber,
    command,
    model: 'qwen3.8-flash',
    provider: 'https://provider.test/v1',
    execution_id: 1,
    started_at: startedAt,
    entry: 'scm_comment',
    request_author: 'alice',
    current_base_ref: 'main',
    current_base_tip_sha: 'b42c0f7ec1fc',
    initial_head_sha: '51f40fa5ee13',
    snapshot_sha256: '090361566367aa97',
    task_chain: [command],
  }));

  await writeFile(join(dir, 'command-snapshot.json'), JSON.stringify({
    command: { execution_type: command, permission: 'read_write_approval', slash_name: command },
    composition: {
      parts: [
        { kind: 'prompt', slug: 'conflict', role: 'conflict', revision: 3, content: 'Analyze conflict carefully.' },
        { kind: 'skill', slug: 'patchpaw-human-help', role: null, revision: 1, content: 'Ask for human help when needed.' },
      ],
    },
    output_budget: { effective: 60000 },
    provider: { type: 'qwen', model: { identifier: 'qwen3.8-flash' } },
    snapshot_sha256: '090361566367aa97',
  }));

  await writeFile(join(dir, 'result.json'), JSON.stringify({
    status: options.status ?? 'awaiting_approval',
    run_id: runId,
    repo,
    pr_number: prNumber,
    final_head_sha: '51f40fa5ee13',
    duration_ms: 15000,
    plan_id: 'plan-1234',
    body: 'Conflict plan ready for review.',
  }));

  await writeFile(join(dir, 'approval-plan-publication.json'), JSON.stringify({
    status: 'delivered',
    receipt: {
      delivery_id: 'del-1',
      remote_id: 9901,
      remote_url: `https://github.com/${repo}/pull/${prNumber}#issuecomment-9901`,
      published_at: '2026-09-26T05:06:37.000Z',
    },
  }));

  const events = [
    { time: '2026-09-26T05:06:22.000Z', event: 'phase', execution_id: 1, phase: 'inspect' },
    { time: '2026-09-26T05:06:23.000Z', event: 'worktree_created', execution_id: 1, workspace: '/tmp/ws' },
    { time: '2026-09-26T05:06:23.200Z', event: 'execution_started', execution_id: 1, workspace: '/tmp/ws' },
    { time: '2026-09-26T05:06:23.500Z', event: 'task_turn_start', execution_id: 1, task: command, turn: 1, prompt: '{"pr":42}' },
    {
      time: '2026-09-26T05:06:24.000Z',
      event: 'model_request',
      execution_id: 1,
      task: command,
      provider: 'qwen',
      model: 'qwen3.8-flash',
      request: 1,
      body_chars: 12000,
      output_budget: 60000,
      body_excerpt: '{"messages":[{"role":"system","content":"Authorization: Bearer sk-secret-1234567890"}]}',
    },
    { time: '2026-09-26T05:06:24.500Z', event: 'provider_retry', execution_id: 1, request: 1, attempt: 2, retry_after_ms: 500 },
    {
      time: '2026-09-26T05:06:30.000Z',
      event: 'model_response',
      execution_id: 1,
      task: command,
      provider: 'qwen',
      model: 'qwen3.8-flash',
      request: 1,
      attempt: 2,
      status: 200,
      duration_ms: 5500,
      raw_chars: 420,
      raw_excerpt: JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            reasoning_content: 'Check git diff and grep markers in parallel.',
            tool_calls: [
              { function: { name: 'git_diff' } },
              { function: { name: 'mastra_workspace_grep' } },
            ],
          },
        }],
      }),
    },
    { time: '2026-09-26T05:06:30.050Z', event: 'tool_start', execution_id: 1, task: command, index: 1, tool: 'git_diff', args: { path: 'app.js' }, args_chars: 18 },
    { time: '2026-09-26T05:06:30.051Z', event: 'tool_start', execution_id: 1, task: command, index: 2, tool: 'mastra_workspace_grep', args: { pattern: '<<<<<<<' }, args_chars: 24 },
    { time: '2026-09-26T05:06:30.090Z', event: 'tool_end', execution_id: 1, task: command, index: 1, tool: 'git_diff', duration_ms: 40, result_chars: 900, output_excerpt: 'diff --git a/app.js b/app.js', output_sha256: 'abc123def456', output_truncated: false },
    { time: '2026-09-26T05:06:30.110Z', event: 'tool_end', execution_id: 1, task: command, index: 2, tool: 'mastra_workspace_grep', duration_ms: 59, result_chars: 80, output_excerpt: 'app.js:12:<<<<<<< HEAD', output_sha256: 'fed654cba321', output_truncated: false },
    {
      time: '2026-09-26T05:06:30.120Z',
      event: 'model_step',
      execution_id: 1,
      task: command,
      finish_reason: 'tool-calls',
      usage: { inputTokens: 8000, cachedInputTokens: 6000, outputTokens: 450, reasoningTokens: 320, totalTokens: 8450 },
    },
    { time: '2026-09-26T05:06:37.000Z', event: 'execution_completed', execution_id: 1, status: options.status ?? 'awaiting_approval' },
  ];

  await writeFile(join(dir, 'trace.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
}

test('extractFromModelResponseExcerpt parses both complete and truncated JSON reasoning_content', () => {
  const truncated = '{"id":"cmpl-1","choices":[{"index":0,"message":{"role":"assistant","reasoning_content":"First line\\nSecond line with \\"quote\\"';
  const parsed = extractFromModelResponseExcerpt(truncated);
  assert.equal(parsed.reasoning, 'First line\nSecond line with "quote"');
});

test('listTraceRuns and buildTraceProjection project real local runs and redact secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-trace-proj-'));
  await writeSampleRun(root, '2026-09-26T05-06-22-000Z-run1', { repo: 'acme/widget', prNumber: 42 });
  await writeSampleRun(root, '2026-09-27T05-06-22-000Z-run2', { repo: 'other/app', prNumber: 9, startedAt: '2026-09-27T05:06:22.000Z', status: 'completed' });
  // Corrupt run directory must be skipped safely
  await mkdir(join(root, 'runs', 'corrupt-dir'), { recursive: true });
  await writeFile(join(root, 'runs', 'corrupt-dir', 'manifest.json'), '{bad json');

  const all = await listTraceRuns(root);
  assert.equal(all.length, 2);
  assert.equal(all[0].run_id, '2026-09-27T05-06-22-000Z-run2');

  const filtered = await listTraceRuns(root, { repo: 'acme/widget' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].pr_number, 42);

  const proj = await buildTraceProjection(root, { runId: '2026-09-26T05-06-22-000Z-run1' });
  assert.equal(proj.schema_version, 'patchpaw.trace-projection.v1');
  assert.equal(proj.run.status, 'awaiting_approval');
  assert.equal(proj.metrics.model_calls, 1);
  assert.equal(proj.metrics.retries, 1);
  assert.equal(proj.metrics.tool_calls, 2);
  assert.equal(proj.tokens.total, 8450);
  assert.equal(proj.tokens.cache_hit, 6000);
  assert.equal(proj.tokens.reasoning, 320);
  assert.equal(proj.skills.length, 1);
  assert.equal(proj.skills[0].name, 'patchpaw-human-help');
  assert.equal(proj.publication.any_delivered, true);

  const modelCard = proj.cards.find(c => c.kind === 'model');
  assert.ok(modelCard);
  assert.equal(modelCard.reasoning, 'Check git diff and grep markers in parallel.');
  assert.deepEqual(modelCard.invocations, ['tool-1', 'tool-2']);

  // Secret redaction check
  assert.equal(JSON.stringify(proj).includes('sk-secret-1234567890'), false);
});

test('admin API exposes read-only trace endpoints behind session auth with safe path validation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-trace-api-'));
  await bootstrapControlPlane({ root, env: ENV, repositories: [{ fullName: 'acme/widget' }] });
  await writeSampleRun(root, '2026-09-26T05-06-22-000Z-run1', { repo: 'acme/widget', prNumber: 42 });

  const app = buildServer(
    { root, webhookSecret: 'fixture', snapshotRoot: join(root, 'snapshots'), testRepo: 'acme/widget', adminToken: 'admin-secret', publicOrigin: ORIGIN, bootstrapEnv: ENV },
    github,
    false,
  );
  t.after(() => app.close());

  // Unauthenticated access denied
  const unauth = await app.inject({ method: 'GET', url: '/api/admin/runs' });
  assert.equal(unauth.statusCode, 401);

  // Login
  const login = await app.inject({
    method: 'POST',
    url: '/api/admin/auth/login',
    payload: JSON.stringify({ token: 'admin-secret' }),
    headers: { 'content-type': 'application/json', origin: ORIGIN },
  });
  assert.equal(login.statusCode, 200);
  const cookie = String(login.headers['set-cookie']).split(';', 1)[0];

  // List runs
  const listRes = await app.inject({ method: 'GET', url: '/api/admin/runs', headers: { cookie } });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.json().data.length, 1);

  // Fetch specific trace
  const traceRes = await app.inject({ method: 'GET', url: '/api/admin/runs/2026-09-26T05-06-22-000Z-run1/trace', headers: { cookie } });
  assert.equal(traceRes.statusCode, 200);
  assert.equal(traceRes.json().data.run.run_id, '2026-09-26T05-06-22-000Z-run1');
  assert.equal(traceRes.json().data.tokens.total, 8450);

  // Resolve by repo#PR
  const resolveRes = await app.inject({ method: 'GET', url: '/api/admin/runs/resolve?q=acme%2Fwidget%2342', headers: { cookie } });
  assert.equal(resolveRes.statusCode, 200);
  assert.equal(resolveRes.json().data.run.run_id, '2026-09-26T05-06-22-000Z-run1');

  // Path traversal rejected cleanly with 400
  const unsafeRes = await app.inject({ method: 'GET', url: '/api/admin/runs/..%2Fetc%2Fpasswd/trace', headers: { cookie } });
  assert.equal(unsafeRes.statusCode, 400);

  // Missing run returns 404 or 422 (manifest missing)
  const missingRes = await app.inject({ method: 'GET', url: '/api/admin/runs/resolve?q=nonexistent-run-xyz', headers: { cookie } });
  assert.equal(missingRes.statusCode, 404);
});
