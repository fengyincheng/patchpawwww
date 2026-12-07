import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { requireDatabaseUrl } from '../config/env.ts';
import { patchpawPaths } from '../config/paths.ts';
import { withRuntimeLock } from './runtime-lock.ts';

const execFileAsync = promisify(execFile);

export const RUNTIME_BACKUP_SCHEMA_VERSION = 'patchpaw.runtime-backup.v2';

export interface RuntimeBackupPgDump {
  format: 'custom';
  file: string;
  bytes: number;
  sha256: string;
  database_url_redacted: string;
}

export interface RuntimeBackupFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface RuntimeBackupReport {
  schema_version: typeof RUNTIME_BACKUP_SCHEMA_VERSION;
  created_at: string;
  runtime_home: string;
  backup_path: string;
  active_workers: Array<{ path: string; pid: number }>;
  pg_dump: RuntimeBackupPgDump;
  copied_paths: string[];
  missing_paths: string[];
  files: RuntimeBackupFile[];
  excluded_paths: string[];
}

export type PgDumpRunner = (databaseUrl: string, outputFile: string) => Promise<void>;

export function redactDatabaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    return '***';
  }
}

async function defaultPgDumpRunner(databaseUrl: string, outputFile: string): Promise<void> {
  try {
    await execFileAsync('pg_dump', [
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      '--file',
      outputFile,
      databaseUrl,
    ], { maxBuffer: 10 * 1024 * 1024 });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === 'ENOENT') {
      throw new Error('pg_dump binary was not found in PATH; install postgresql-client to run backups.');
    }
    throw new Error(`pg_dump failed: ${err.stderr?.trim() || err.message}`);
  }
}

function portableRelative(root: string, path: string) {
  return relative(root, path).split(sep).join('/');
}

async function exists(path: string) {
  try { await stat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function entries(path: string) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function activeWorkers(stateRoot: string) {
  const workers: Array<{ path: string; pid: number }> = [];
  for (const repository of await entries(stateRoot)) {
    if (!repository.isDirectory()) continue;
    for (const entry of await entries(join(stateRoot, repository.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(stateRoot, repository.name, entry.name);
      let value: Record<string, unknown>;
      try { value = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new Error(`Cannot inspect runtime state before backup: ${path}`);
      }
      if (value.active !== true) continue;
      if (!Number.isSafeInteger(value.pid) || Number(value.pid) <= 0) {
        throw new Error(`Cannot verify active worker marker before backup: ${path}`);
      }
      workers.push({ path, pid: Number(value.pid) });
    }
  }
  return workers;
}

async function sha256(path: string) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function fileBytes(path: string) {
  try { return (await stat(path)).size; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

async function durableFileRecords(root: string, relativeRoot: string): Promise<RuntimeBackupFile[]> {
  const records: RuntimeBackupFile[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const relativePath = relativeRoot ? `${relativeRoot}/${entry.name}` : entry.name;
    if (entry.isDirectory()) records.push(...await durableFileRecords(path, relativePath));
    else if (entry.isFile()) records.push({ path: relativePath, bytes: await fileBytes(path), sha256: await sha256(path) });
    else throw new Error(`Unsupported durable runtime entry in backup: ${path}`);
  }
  return records;
}

async function copyDurablePath(source: string, runtimeHome: string, stagingRoot: string) {
  if (!await exists(source)) return false;
  const destination = join(stagingRoot, 'files', portableRelative(runtimeHome, source));
  await mkdir(join(destination, '..'), { recursive: true, mode: 0o700 });
  await cp(source, destination, { recursive: true, force: false, errorOnExist: true });
  return durableFileRecords(destination, relative(runtimeHome, source).split(sep).join('/'));
}

async function protectSecretTree(path: string): Promise<void> {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await protectSecretTree(child);
    else if (entry.isFile()) await chmod(child, 0o600);
    else throw new Error(`Unsupported secret entry in backup: ${child}`);
  }
}

async function copySecretPath(source: string, runtimeHome: string, stagingRoot: string) {
  const copied = await copyDurablePath(source, runtimeHome, stagingRoot);
  if (copied) await protectSecretTree(join(stagingRoot, 'files', portableRelative(runtimeHome, source)));
  return copied;
}

/**
 * Create a rollback artifact for a PostgreSQL-backed PatchPaw runtime home.
 * Captures a consistent custom-format `pg_dump` alongside durable runtime state
 * and SCM secret slots (provider secrets remain excluded).
 */
export async function backupRuntime(options: {
  runtimeHome: string;
  destination?: string;
  databaseUrl?: string;
  pgDumpRunner?: PgDumpRunner;
}): Promise<RuntimeBackupReport> {
  const runtimeHome = resolve(options.runtimeHome);
  const databaseUrl = requireDatabaseUrl(options.databaseUrl);
  const runDump = options.pgDumpRunner ?? defaultPgDumpRunner;

  return withRuntimeLock(runtimeHome, 'exclusive', true, async () => {
    const paths = patchpawPaths(runtimeHome);
    const workers = await activeWorkers(paths.state);
    if (workers.length) throw new Error(`Active PatchPaw workers found; refusing backup: ${JSON.stringify(workers)}`);

    const backupRoot = resolve(options.destination ?? join(paths.backups, `runtime-${new Date().toISOString().replaceAll(/[^0-9]/g, '')}-${randomUUID().slice(0, 8)}`));
    if (await exists(backupRoot)) throw new Error(`Backup destination already exists: ${backupRoot}`);
    await mkdir(join(backupRoot, '..'), { recursive: true, mode: 0o700 });
    const stagingRoot = `${backupRoot}.tmp-${randomUUID()}`;
    let committed = false;
    try {
      await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
      const dumpRel = 'databases/patchpaw.dump';
      const dumpPath = join(stagingRoot, dumpRel);
      await mkdir(join(dumpPath, '..'), { recursive: true, mode: 0o700 });
      await runDump(databaseUrl, dumpPath);
      if (!await exists(dumpPath)) {
        throw new Error(`pg_dump did not produce backup file: ${dumpPath}`);
      }
      await chmod(dumpPath, 0o600);
      const pgDumpMeta: RuntimeBackupPgDump = {
        format: 'custom',
        file: dumpRel,
        bytes: await fileBytes(dumpPath),
        sha256: await sha256(dumpPath),
        database_url_redacted: redactDatabaseUrl(databaseUrl),
      };

      const durableSources = [paths.state, paths.outbox, paths.runs, paths.snapshots];
      const scmSecretSources = [join(paths.secrets, 'scm'), join(paths.secrets, 'scm-webhook')];
      const copiedPaths: string[] = [];
      const missingPaths: string[] = [];
      const files: RuntimeBackupFile[] = [];
      for (const source of durableSources) {
        const copied = await copyDurablePath(source, runtimeHome, stagingRoot);
        const relativePath = portableRelative(runtimeHome, source);
        if (copied) { copiedPaths.push(relativePath); files.push(...copied); }
        else missingPaths.push(relativePath);
      }
      for (const source of scmSecretSources) {
        const copied = await copySecretPath(source, runtimeHome, stagingRoot);
        const relativePath = portableRelative(runtimeHome, source);
        if (copied) { copiedPaths.push(relativePath); files.push(...copied); }
        else missingPaths.push(relativePath);
      }

      const report: RuntimeBackupReport = {
        schema_version: RUNTIME_BACKUP_SCHEMA_VERSION,
        created_at: new Date().toISOString(),
        runtime_home: runtimeHome,
        backup_path: backupRoot,
        active_workers: workers,
        pg_dump: pgDumpMeta,
        copied_paths: copiedPaths,
        missing_paths: missingPaths,
        files,
        excluded_paths: ['secrets', 'repos', 'workspaces', 'logs', 'cache', 'tmp', 'locks'],
      };
      await writeFile(join(stagingRoot, 'manifest.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      await rename(stagingRoot, backupRoot);
      committed = true;
      return report;
    } finally {
      if (!committed) await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
