import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import type { Pool, PoolClient } from 'pg';
import { openCommunicationStore } from '../src/runner/communication-store.ts';
import { statePath } from '../src/runner/state.ts';
import { inspectLegacyRuntime, migrateRuntime, migrateSqliteToPg } from '../src/migration/runtime.ts';
import { workerEnvironment } from '../src/runner/dispatch.ts';
import { disposeWorkspacePath, ensureRepo, fetchPRState, createWorktree, repoCachePath } from '../src/workspace/repo-store.ts';
import { git } from '../src/workspace/git.ts';
import { Trace } from '../src/harness/trace.ts';
import { patchpawPaths } from '../src/config/paths.ts';

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-runtime-migration-'));
  const legacyHome = join(root, 'source');
  const runtimeHome = join(root, 'runtime');
  await mkdir(join(legacyHome, 'var'), { recursive: true });
  return { root, legacyHome, legacyVar: join(legacyHome, 'var'), runtimeHome };
}

async function seedCommunicationSqlite(dbPath: string) {
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE communication_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE outbound_delivery (
        id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id TEXT NOT NULL UNIQUE, semantic_key TEXT NOT NULL,
        repo TEXT NOT NULL, pr_number INTEGER NOT NULL, kind TEXT NOT NULL, purpose TEXT NOT NULL,
        payload_json TEXT NOT NULL, marker TEXT NOT NULL, source_json TEXT NOT NULL, status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0, last_attempt_at TEXT, next_attempt_at TEXT NOT NULL,
        sending_until_at TEXT, last_error_json TEXT, receipt_json TEXT, lifecycle_status TEXT NOT NULL,
        finalized_at TEXT, finalization_attempt_count INTEGER NOT NULL DEFAULT 0,
        finalization_last_error_json TEXT, next_finalization_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE inbound_comment (
        id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
        comment_id INTEGER NOT NULL, reply_json TEXT NOT NULL, status TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL, last_error_json TEXT, rejected_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE automation_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id TEXT NOT NULL UNIQUE, repo TEXT NOT NULL, event_kind TEXT NOT NULL,
        pr_number INTEGER, branch_ref TEXT, head_sha TEXT, payload_json TEXT NOT NULL, status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, last_error_json TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE automation_trigger (
        id INTEGER PRIMARY KEY AUTOINCREMENT, trigger_id TEXT NOT NULL UNIQUE, event_id INTEGER NOT NULL, repo TEXT NOT NULL,
        repository_id TEXT NOT NULL, pr_number INTEGER NOT NULL, rule_id TEXT NOT NULL, rule_slug TEXT NOT NULL,
        rule_display_name TEXT NOT NULL DEFAULT '', trigger_type TEXT NOT NULL, command_id TEXT NOT NULL,
        command_slash_name TEXT NOT NULL, head_sha TEXT, base_sha TEXT, dedupe_key TEXT, status TEXT NOT NULL,
        skip_reason TEXT, run_id TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
        last_error_json TEXT, context_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO communication_meta(key, value) VALUES ('schema_version', '1'), ('file_queue_import_v1', '2026-09-09T00:00:00.000Z');
      INSERT INTO outbound_delivery(
        delivery_id, semantic_key, repo, pr_number, kind, purpose, payload_json, marker, source_json,
        status, attempt_count, next_attempt_at, lifecycle_status, created_at, updated_at
      ) VALUES (
        'del-1', 'existing', 'Owner/Repo', 7, 'comment', 'conversation_reply',
        '{"body":"existing","mentions":["owner"]}', '<!-- m -->', '{}',
        'pending', 0, '2026-09-09T00:00:00.000Z', 'finalized', '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z'
      );
    `);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  return '2026-09-09T00:00:00.000Z';
}

async function seedTerminalWorkspace(legacyVar: string, legacyHome: string) {
  const remote = join(legacyHome, 'fixture-remote');
  await mkdir(remote, { recursive: true });
  await git(remote, ['init', '-b', 'main']);
  await git(remote, ['config', 'user.name', 'Fixture']);
  await git(remote, ['config', 'user.email', 'fixture@localhost']);
  await writeFile(join(remote, 'file.txt'), 'fixture\n');
  await git(remote, ['add', '.']); await git(remote, ['commit', '-m', 'fixture']);
  const head = (await git(remote, ['rev-parse', 'HEAD'])).stdout.trim();
  const trace = new Trace(join(legacyHome, 'fixture-trace'));
  await ensureRepo(legacyVar, 'owner/repo', remote, trace);
  await fetchPRState(legacyVar, 'owner/repo', { headSha: head, baseRef: 'main', headFetch: { kind: 'origin' } }, trace);
  const workspace = join(legacyVar, 'workspaces', 'terminal-run');
  await createWorktree(legacyVar, 'owner/repo', workspace, head, trace);
  await mkdir(join(legacyVar, 'runs', 'terminal-run'), { recursive: true });
  await writeFile(join(legacyVar, 'runs', 'terminal-run', 'manifest.json'), JSON.stringify({
    run_id: 'terminal-run', repo: 'owner/repo', pr_number: 7, workspace_path: workspace,
  }) + '\n');
  await writeFile(join(legacyVar, 'runs', 'terminal-run', 'result.json'), JSON.stringify({ status: 'review_completed' }) + '\n');
  await writeFile(statePath(join(legacyVar, 'state'), 'owner/repo', 7), JSON.stringify({
    repo: 'owner/repo', pr_number: 7, run_id: 'terminal-run', phase: 'review_completed', active: false, pid: 1,
  }) + '\n');
  return { workspace, repo: repoCachePath(legacyVar, 'owner/repo') };
}

test('runtime migration copies durable data, keeps historical manifests, and does Git-aware terminal cleanup', async () => {
  const f = await makeRoot();
  const marker = await seedCommunicationSqlite(join(f.legacyVar, 'communication.db'));
  const queue = join(f.legacyVar, 'outbox', 'owner%2Frepo', 'pr-7');
  await mkdir(queue, { recursive: true });
  await writeFile(join(queue, 'legacy.json'), JSON.stringify({ semantic_key: 'existing' }) + '\n');
  await mkdir(join(f.legacyVar, 'memory'), { recursive: true });
  const memDb = new DatabaseSync(join(f.legacyVar, 'memory', 'thread.db'));
  memDb.exec('CREATE TABLE memory_fixture(value TEXT)');
  memDb.exec("INSERT INTO memory_fixture VALUES ('memory')");
  memDb.close();
  await mkdir(join(f.legacyVar, 'snapshots', 'owner__repo', 'pr-7'), { recursive: true });
  await writeFile(join(f.legacyVar, 'snapshots', 'owner__repo', 'pr-7', 'snapshot.json'), '{"historic":true}\n');
  await mkdir(join(f.legacyVar, 'state', 'owner__repo'), { recursive: true });
  const workspace = await seedTerminalWorkspace(f.legacyVar, f.legacyHome);
  const manifestPath = join(f.legacyVar, 'runs', 'terminal-run', 'manifest.json');
  const historicalManifest = await readFile(manifestPath, 'utf8');

  const before = await inspectLegacyRuntime(f.legacyHome, f.runtimeHome);
  assert.equal(before.workspaceDirs, 1);
  assert.equal(before.workspaces[0]?.disposition, 'terminal');
  assert.equal(before.communication?.meta.file_queue_import_v1, marker);

  const prevUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const report = await migrateRuntime({ legacyHome: f.legacyHome, runtimeHome: f.runtimeHome, cleanupTerminalWorkspaces: true });

    assert.deepEqual(report.removedTerminalWorkspaces, [workspace.workspace]);
    assert.equal(report.after.stateFiles, 1);
    assert.equal(report.after.memoryDbs, 1);
    assert.equal(report.after.runDirs, 1);
    assert.equal(report.after.snapshotFiles, 1);
    assert.equal(report.after.repoDirs, 1);
    assert.equal(report.after.workspaceDirs, 0);
    assert.equal(report.after.communication?.meta.schema_version, '1');
    assert.equal(report.after.communication?.meta.file_queue_import_v1, marker);
    assert.equal(report.after.communication?.outbound, 1);
    assert.equal(await readFile(join(report.legacyArchivedRoot, 'runs', 'terminal-run', 'manifest.json'), 'utf8'), historicalManifest);
    assert.equal(await readFile(join(f.runtimeHome, 'runs', 'terminal-run', 'manifest.json'), 'utf8'), historicalManifest);
    assert.match(await readFile(join(f.runtimeHome, 'data', 'outbox', 'owner%2Frepo', 'pr-7', 'legacy.json'), 'utf8'), /existing/);
    await assert.rejects(stat(workspace.workspace), { code: 'ENOENT' });
    const worktrees = (await git(join(f.runtimeHome, 'repos', 'owner%2Frepo.git'), ['worktree', 'list', '--porcelain'])).stdout;
    assert.equal(worktrees.trim().split('\n').length, 2);
    assert.match(worktrees, /^bare$/m);
  } finally {
    if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl;
  }

  const reopened = await openCommunicationStore(f.runtimeHome, f.legacyHome);
  await reopened.close();
});

test('one-shot migrateSqliteToPg migrates control-plane, communication, and memory DBs, verifies parity, and archives old .db files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-sqlite-to-pg-'));
  const paths = patchpawPaths(root);
  await mkdir(paths.data, { recursive: true });
  await mkdir(paths.memory, { recursive: true });

  // 1. Seed control-plane.db
  const cpDb = new DatabaseSync(paths.controlPlaneDb);
  cpDb.exec(`
    CREATE TABLE control_plane_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE control_plane_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE builtin_asset_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, report_json TEXT NOT NULL);
    CREATE TABLE repositories (id TEXT PRIMARY KEY, full_name_normalized TEXT NOT NULL, display_name TEXT NOT NULL, scm_kind TEXT NOT NULL, connection_id TEXT, remote_project_id TEXT, path_with_namespace TEXT, web_url TEXT, clone_url TEXT, storage_key TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE scm_connections (id TEXT PRIMARY KEY, kind TEXT NOT NULL, instance_url TEXT NOT NULL, credential_ref TEXT, webhook_mode TEXT NOT NULL, webhook_secret_ref TEXT, bot_user_id TEXT, bot_login TEXT, project_ids_json TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE prompt_assets (id TEXT PRIMARY KEY, scope TEXT NOT NULL, repository_id TEXT, slug TEXT NOT NULL, title TEXT NOT NULL, role TEXT, content TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, source_public_id TEXT, source_public_revision INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE skill_assets (id TEXT PRIMARY KEY, scope TEXT NOT NULL, repository_id TEXT, slug TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, content TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, source_public_id TEXT, source_public_revision INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE providers (id TEXT PRIMARY KEY, type TEXT NOT NULL, display_name TEXT NOT NULL, base_url TEXT NOT NULL, credential_ref TEXT, request_options_json TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE provider_models (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model_identifier TEXT NOT NULL, display_name TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE commands (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, slash_name TEXT NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL, execution_type TEXT NOT NULL, permission TEXT NOT NULL, provider_model_id TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE command_prompts (command_id TEXT NOT NULL, prompt_asset_id TEXT NOT NULL, position INTEGER NOT NULL, enabled INTEGER NOT NULL, binding_kind TEXT NOT NULL);
    CREATE TABLE command_skills (command_id TEXT NOT NULL, skill_asset_id TEXT NOT NULL, position INTEGER NOT NULL, enabled INTEGER NOT NULL);
    CREATE TABLE conversation_profiles (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, display_name TEXT NOT NULL, provider_model_id TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE profile_prompts (profile_id TEXT NOT NULL, prompt_asset_id TEXT NOT NULL, position INTEGER NOT NULL, enabled INTEGER NOT NULL, binding_kind TEXT NOT NULL);
    CREATE TABLE profile_skills (profile_id TEXT NOT NULL, skill_asset_id TEXT NOT NULL, position INTEGER NOT NULL, enabled INTEGER NOT NULL);
    CREATE TABLE bootstrap_markers (id TEXT PRIMARY KEY, repository_id TEXT, seed_key TEXT NOT NULL, resource_kind TEXT NOT NULL, resource_id TEXT, source_digest TEXT NOT NULL, source_revision INTEGER, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE workflow_rules (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, slug TEXT NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL, trigger_type TEXT NOT NULL, command_id TEXT NOT NULL, enabled INTEGER NOT NULL, filters_json TEXT NOT NULL, guardrails_json TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO control_plane_meta VALUES ('schema_version', '5'), ('migration_version', '5');
    INSERT INTO repositories VALUES ('repo-1', 'Owner/Lab', 'Owner/Lab', 'github', NULL, NULL, NULL, NULL, NULL, 'owner/lab', 1, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z');
    INSERT INTO providers VALUES ('prov-1', 'zhipu', 'Zhipu', 'https://api.z.ai/v4', 'env:ZAI_API_KEY', '{"temperature":0.2}', 1, 1, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z');
  `);
  cpDb.close();

  // 2. Seed communication.db
  await seedCommunicationSqlite(paths.communicationDb);

  // 3. Seed data/memory/*.db (mastra_threads + mastra_messages)
  const memDb = new DatabaseSync(join(paths.memory, 'pr-7.db'));
  memDb.exec(`
    CREATE TABLE mastra_threads (id TEXT PRIMARY KEY, resourceId TEXT, title TEXT, metadata TEXT, createdAt TEXT, updatedAt TEXT);
    CREATE TABLE mastra_messages (id TEXT PRIMARY KEY, thread_id TEXT, content TEXT, role TEXT, type TEXT, createdAt TEXT, resourceId TEXT);
    INSERT INTO mastra_threads VALUES ('github:owner/lab:pr:7', 'github:owner/lab:pr:7', 'PR 7', NULL, '2026-09-09T00:00:00.000Z', '2026-09-09T00:01:00.000Z');
    INSERT INTO mastra_messages VALUES ('msg-1', 'github:owner/lab:pr:7', '{"text":"hello"}', 'user', 'text', '2026-09-09T00:00:05.000Z', 'github:owner/lab:pr:7');
    INSERT INTO mastra_messages VALUES ('msg-2', 'github:owner/lab:pr:7', 'plain reply', 'assistant', 'text', '2026-09-09T00:00:10.000Z', 'github:owner/lab:pr:7');
  `);
  memDb.close();

  // Minimal in-memory PG Pool mock that tracks inserted row counts per table
  const counts = new Map<string, number>();
  const insertedQueries: Array<{ sql: string; params: unknown[] }> = [];
  const mockClient = {
    query: async (sql: string, params: unknown[] = []) => {
      insertedQueries.push({ sql, params });
      const insertMatch = sql.match(/^INSERT INTO ([a-z_]+)\(/i);
      if (insertMatch) {
        const table = insertMatch[1]!;
        counts.set(table, (counts.get(table) ?? 0) + 1);
      }
      const countMatch = sql.match(/^SELECT COUNT\(\*\)::int AS count FROM ([a-z_]+)$/i);
      if (countMatch) {
        return { rows: [{ count: counts.get(countMatch[1]!) ?? 0 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  } as unknown as PoolClient;
  const mockPool = {
    connect: async () => mockClient,
  } as unknown as Pool;

  const report = await migrateSqliteToPg({
    runtimeHome: root,
    pool: mockPool,
    archiveLegacyDbs: true,
  });

  assert.equal(report.controlPlaneMigrated, true);
  assert.equal(report.communicationMigrated, true);
  assert.equal(report.memoryDbsMigrated, 1);
  assert.equal(report.parity.find(p => p.table === 'repositories')?.sqliteRows, 1);
  assert.equal(report.parity.find(p => p.table === 'providers')?.sqliteRows, 1);
  assert.equal(report.parity.find(p => p.table === 'outbound_delivery')?.sqliteRows, 1);
  assert.equal(report.parity.find(p => p.table === 'pr_threads')?.sqliteRows, 1);
  assert.equal(report.parity.find(p => p.table === 'pr_messages')?.sqliteRows, 2);

  // Verify lowercase normalization on repositories & outbound_delivery
  const repoInsert = insertedQueries.find(q => q.sql.includes('INSERT INTO repositories('));
  assert.equal(repoInsert?.params[1], 'owner/lab');
  const outboundInsert = insertedQueries.find(q => q.sql.includes('INSERT INTO outbound_delivery('));
  assert.equal(outboundInsert?.params[3], 'owner/repo');

  // Verify zero SQLite leftovers remain in data/
  assert.equal(await stat(paths.controlPlaneDb).then(() => true, () => false), false);
  assert.equal(await stat(paths.communicationDb).then(() => true, () => false), false);
  assert.equal((await readdir(paths.memory)).length, 0);
  assert.ok(report.archiveDir && report.archivedPaths.length >= 3);
});

test('non-test runtime strictly refuses to start without DATABASE_URL', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
  delete env.DATABASE_URL;
  const moduleUrl = new URL('../src/control-plane/db.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', `import { openControlPlaneDb } from ${JSON.stringify(moduleUrl)}; await openControlPlaneDb('/tmp/unused');`],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stderr }));
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /DATABASE_URL is required/);
});

test('paused workspace blocks migration and is never deleted', async () => {
  const f = await makeRoot();
  const workspace = join(f.legacyVar, 'workspaces', 'paused-run');
  await mkdir(workspace, { recursive: true });
  const path = statePath(join(f.legacyVar, 'state'), 'owner/repo', 7);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ repo: 'owner/repo', pr_number: 7, run_id: 'paused-run', phase: 'needs_human', active: false, pid: 1 }) + '\n');
  await writeFile(`${path}.paused.json`, JSON.stringify({
    status: 'needs_human', run_id: 'paused-run', execution_id: 1,
    task: 'conflict', base_sha: 'base', base_ref: 'main', local_head: 'head', workspace: { path: workspace },
  }) + '\n');
  const inventory = await inspectLegacyRuntime(f.legacyHome, f.runtimeHome);
  assert.equal(inventory.workspaces[0]?.disposition, 'paused');
  await assert.rejects(migrateRuntime({ legacyHome: f.legacyHome, runtimeHome: f.runtimeHome, cleanupTerminalWorkspaces: true }), /Paused workspaces/);
  assert.equal((await stat(workspace)).isDirectory(), true);
});

test('a failed migration removes its staging tree and never publishes a partial runtime', async () => {
  const f = await makeRoot();
  await seedCommunicationSqlite(join(f.legacyVar, 'communication.db'));
  await assert.rejects(migrateRuntime({ legacyHome: f.legacyHome, runtimeHome: f.runtimeHome, cleanupTerminalWorkspaces: true }), /Required runtime directory is missing/);
  assert.equal(await stat(f.runtimeHome).then(() => true, () => false), false);
  assert.equal((await readdir(f.root)).some(name => name.startsWith('runtime.migration-')), false);
});

test('workspace disposal refuses the shared repository, durable data, and runtime home', async () => {
  const f = await makeRoot();
  for (const target of [join(f.runtimeHome, 'repos'), join(f.runtimeHome, 'data'), f.runtimeHome]) {
    await assert.rejects(disposeWorkspacePath(f.runtimeHome, 'owner/repo', target), /outside the workspace boundary/);
  }
});

test('detached workers always receive the selected runtime home', () => {
  assert.equal(workerEnvironment('fixture-runtime-home', { PATCHPAW_HOME: '/old', TEST: 'kept' }).PATCHPAW_HOME, 'fixture-runtime-home');
  assert.equal(workerEnvironment('fixture-runtime-home', { PATCHPAW_HOME: '/old', TEST: 'kept' }).TEST, 'kept');
});
