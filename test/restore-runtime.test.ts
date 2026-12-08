import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupRuntime } from '../src/migration/backup.ts';
import { restoreRuntime } from '../src/migration/restore.ts';
import { patchpawPaths } from '../src/config/paths.ts';

const DB_URL = 'postgres://patchpaw:patchpaw@localhost:5432/patchpaw';

test('runtime restore v2 verifies pg_dump and preserves the pre-restore runtime as a recoverable archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-runtime-restore-'));
  const paths = patchpawPaths(root);
  await mkdir(join(paths.state, 'owner__repo'), { recursive: true });
  await writeFile(join(paths.state, 'owner__repo', 'pr-7.json'), JSON.stringify({ active: false, phase: 'closed' }));
  await mkdir(join(paths.runs, 'run-1'), { recursive: true });
  await writeFile(join(paths.runs, 'run-1', 'manifest.json'), '{"safe":true}\n');
  const backup = await backupRuntime({
    runtimeHome: root,
    databaseUrl: DB_URL,
    pgDumpRunner: async (_url, outputFile) => {
      await writeFile(outputFile, 'PGDMP-TEST-DATA');
    },
  });

  await writeFile(join(paths.state, 'owner__repo', 'pr-7.json'), JSON.stringify({ active: false, phase: 'changed' }));
  await writeFile(join(paths.runs, 'run-1', 'new.txt'), 'not in backup\n');
  let restoredDumpPath = '';
  const restored = await restoreRuntime({
    runtimeHome: root,
    backupPath: backup.backup_path,
    databaseUrl: DB_URL,
    pgRestoreRunner: async (_url, dumpFile) => {
      restoredDumpPath = dumpFile;
    },
  });
  assert.equal(restored.restored_database, 'databases/patchpaw.dump');
  assert.match(restoredDumpPath, /databases\/patchpaw\.dump$/);
  assert.deepEqual(restored.restored_paths.sort(), ['data/state', 'runs']);
  assert.equal(JSON.parse(await readFile(join(paths.state, 'owner__repo', 'pr-7.json'), 'utf8')).phase, 'closed');
  assert.equal(await stat(join(paths.runs, 'run-1', 'new.txt')).then(() => true, () => false), false);
  assert.equal(await stat(restored.previous_runtime_path).then(() => true, () => false), true);
});

test('runtime restore rejects a tampered pg_dump before changing the runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-runtime-restore-tampered-'));
  const paths = patchpawPaths(root);
  await mkdir(join(paths.state, 'owner__repo'), { recursive: true });
  await writeFile(join(paths.state, 'owner__repo', 'pr-7.json'), JSON.stringify({ active: false, phase: 'closed' }));
  const backup = await backupRuntime({
    runtimeHome: root,
    databaseUrl: DB_URL,
    pgDumpRunner: async (_url, outputFile) => {
      await writeFile(outputFile, 'PGDMP-ORIGINAL');
    },
  });
  await writeFile(join(backup.backup_path, 'databases', 'patchpaw.dump'), 'tampered\n');
  await assert.rejects(
    restoreRuntime({
      runtimeHome: root,
      backupPath: backup.backup_path,
      databaseUrl: DB_URL,
      pgRestoreRunner: async () => {},
    }),
    /hash or size mismatch/,
  );
  assert.equal(JSON.parse(await readFile(join(paths.state, 'owner__repo', 'pr-7.json'), 'utf8')).phase, 'closed');
});

test('runtime restore reinstalls included SCM secret slots with restricted permissions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-runtime-restore-scm-'));
  const paths = patchpawPaths(root);
  await mkdir(join(paths.secrets, 'scm'), { recursive: true });
  await writeFile(join(paths.secrets, 'scm', 'gitlab-one.key'), 'original-token\n', { mode: 0o600 });
  const backup = await backupRuntime({
    runtimeHome: root,
    databaseUrl: DB_URL,
    pgDumpRunner: async (_url, outputFile) => {
      await writeFile(outputFile, 'PGDMP-SECRET-TEST');
    },
  });
  await writeFile(join(paths.secrets, 'scm', 'gitlab-one.key'), 'changed-token\n', { mode: 0o600 });
  await restoreRuntime({
    runtimeHome: root,
    backupPath: backup.backup_path,
    databaseUrl: DB_URL,
    pgRestoreRunner: async () => {},
  });
  assert.equal(await readFile(join(paths.secrets, 'scm', 'gitlab-one.key'), 'utf8'), 'original-token\n');
  if (process.platform !== 'win32') assert.equal((await stat(join(paths.secrets, 'scm', 'gitlab-one.key'))).mode & 0o777, 0o600);
});
