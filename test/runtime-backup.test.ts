import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupRuntime, RUNTIME_BACKUP_SCHEMA_VERSION } from '../src/migration/backup.ts';
import { withRuntimeLock } from '../src/migration/runtime-lock.ts';
import { patchpawPaths } from '../src/config/paths.ts';

test('runtime backup v2 uses pg_dump custom format, redacts DB credentials, excludes provider secrets, and includes SCM slots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-runtime-backup-'));
  const paths = patchpawPaths(root);
  await mkdir(paths.secrets, { recursive: true });
  await writeFile(join(paths.secrets, 'provider.key'), 'must-not-be-backed-up\n', { mode: 0o600 });
  await mkdir(join(paths.secrets, 'scm'), { recursive: true });
  await writeFile(join(paths.secrets, 'scm', 'gitlab-one.key'), 'gitlab-token\n', { mode: 0o600 });
  await mkdir(join(paths.state, 'owner__repo'), { recursive: true });
  await writeFile(join(paths.state, 'owner__repo', 'pr-7.json'), JSON.stringify({ active: false, phase: 'closed' }));
  await mkdir(join(paths.runs, 'run-1'), { recursive: true });
  await writeFile(join(paths.runs, 'run-1', 'manifest.json'), '{"safe":true}\n');

  const first = await backupRuntime({
    runtimeHome: root,
    databaseUrl: 'postgres://patchpaw:super-secret-pg-pass@db.internal:5432/patchpaw',
    pgDumpRunner: async (_url, outputFile) => {
      await writeFile(outputFile, 'PGDMP-MOCK-CUSTOM-FORMAT\n');
    },
  });

  assert.equal(first.schema_version, RUNTIME_BACKUP_SCHEMA_VERSION);
  assert.equal(first.pg_dump.format, 'custom');
  assert.equal(first.pg_dump.file, 'databases/patchpaw.dump');
  assert.equal(first.pg_dump.bytes > 0, true);
  assert.equal(first.pg_dump.database_url_redacted.includes('super-secret-pg-pass'), false);
  assert.ok(first.pg_dump.database_url_redacted.includes('***'));
  assert.ok(first.files.some(file => file.path.endsWith('data/state/owner__repo/pr-7.json')));
  assert.deepEqual(first.active_workers, []);
  assert.ok(first.excluded_paths.includes('secrets'));
  assert.equal((await stat(first.backup_path)).mode & 0o777, 0o700);
  assert.equal(await stat(join(first.backup_path, 'manifest.json')).then(() => true), true);
  assert.equal(await stat(join(first.backup_path, 'databases', 'patchpaw.dump')).then(() => true), true);
  assert.equal(await stat(join(first.backup_path, 'files', 'data', 'state', 'owner__repo', 'pr-7.json')).then(() => true), true);
  assert.equal(await stat(join(first.backup_path, 'secrets')).then(() => true, () => false), false);
  const manifestText = await readFile(join(first.backup_path, 'manifest.json'), 'utf8');
  assert.equal(manifestText.includes('must-not-be-backed-up'), false);
  assert.equal(manifestText.includes('super-secret-pg-pass'), false);
  assert.equal(await readFile(join(first.backup_path, 'files', 'secrets', 'scm', 'gitlab-one.key'), 'utf8'), 'gitlab-token\n');

  await assert.rejects(
    backupRuntime({
      runtimeHome: root,
      destination: first.backup_path,
      databaseUrl: 'postgres://patchpaw:pass@localhost:5432/patchpaw',
      pgDumpRunner: async () => {},
    }),
    /already exists/,
  );
});

test('runtime backup refuses a marked active worker before creating a destination', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-runtime-backup-active-'));
  const paths = patchpawPaths(root);
  await mkdir(join(paths.state, 'owner__repo'), { recursive: true });
  await writeFile(join(paths.state, 'owner__repo', 'pr-7.json'), JSON.stringify({ active: true, pid: 12345 }));
  await assert.rejects(
    backupRuntime({
      runtimeHome: root,
      databaseUrl: 'postgres://patchpaw:pass@localhost:5432/patchpaw',
      pgDumpRunner: async () => {},
    }),
    /Active PatchPaw workers/,
  );
  assert.equal(await stat(paths.backups).then(() => true, () => false), false);
});

test('runtime backup refuses an active marker whose ownership cannot be verified', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-runtime-backup-invalid-active-'));
  const paths = patchpawPaths(root);
  await mkdir(join(paths.state, 'owner__repo'), { recursive: true });
  await writeFile(join(paths.state, 'owner__repo', 'pr-7.json'), JSON.stringify({ active: true }));
  await assert.rejects(
    backupRuntime({
      runtimeHome: root,
      databaseUrl: 'postgres://patchpaw:pass@localhost:5432/patchpaw',
      pgDumpRunner: async () => {},
    }),
    /Cannot verify active worker marker/,
  );
  assert.equal(await stat(paths.backups).then(() => true, () => false), false);
});

test('runtime backup cannot race a worker holding the shared runtime lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-runtime-backup-lock-'));
  let enter!: () => void;
  let leave!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const release = new Promise<void>(resolve => { leave = resolve; });
  const worker = withRuntimeLock(root, 'shared', false, async () => { enter(); await release; });
  await entered;
  await assert.rejects(
    backupRuntime({
      runtimeHome: root,
      databaseUrl: 'postgres://patchpaw:pass@localhost:5432/patchpaw',
      pgDumpRunner: async () => {},
    }),
    /cutover lock is busy/,
  );
  leave();
  await worker;
});
