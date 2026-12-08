import { cp, mkdir, readdir, readFile, readlink, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Pool, PoolClient } from 'pg';
import { legacyRuntimePaths, patchpawPaths } from '../config/paths.ts';
import { disposeWorkspacePath, repoCachePath, withRepoLock } from '../workspace/repo-store.ts';
import { git } from '../workspace/git.ts';
import { getSharedPgPool } from '../db/pool.ts';
import { ensurePgSchema, PG_COMMUNICATION_SCHEMA_VERSION, PG_CONTROL_PLANE_MIGRATION_VERSION, PG_CONTROL_PLANE_SCHEMA_VERSION } from '../db/bootstrap.ts';
import { withCutoverSourceLock } from './runtime-lock.ts';

const terminalStatuses = new Set([
  'already_completed', 'ci_completed', 'ci_still_red', 'closed', 'conflict_completed', 'custom_completed',
  'conversation_completed', 'harness_failed', 'model_output_truncated', 'needs_human', 'provider_unavailable',
  'repair_failed', 'review_completed', 'stopped',
]);

export interface CommunicationSummary {
  integrity: string;
  journalMode: string;
  meta: Record<string, string>;
  outbound: number;
  inbound: number;
  walBytes: number;
}

export interface RuntimeWorkspace {
  path: string;
  runId: string;
  repo?: string;
  disposition: 'paused' | 'terminal' | 'unknown';
  status?: string;
  manifestPath?: string;
  statePath?: string;
}

export interface LegacyRuntimeInventory {
  legacyHome: string;
  legacyRoot: string;
  stateFiles: number;
  memoryDbs: number;
  runDirs: number;
  snapshotFiles: number;
  repoDirs: number;
  workspaceDirs: number;
  outboxFiles: number;
  inboundFiles: number;
  activeWorkers: Array<{ path: string; pid: number }>;
  workspaces: RuntimeWorkspace[];
  communication?: CommunicationSummary;
}

export interface RuntimeMigrationReport {
  before: LegacyRuntimeInventory;
  legacyArchivedRoot: string;
  removedTerminalWorkspaces: string[];
  cleanupErrors: string[];
  after: {
    runtimeHome: string;
    stateFiles: number;
    memoryDbs: number;
    runDirs: number;
    snapshotFiles: number;
    repoDirs: number;
    workspaceDirs: number;
    outboxFiles: number;
    communication?: CommunicationSummary;
  };
  pgMigration?: SqliteToPgMigrationReport;
}

export interface TableParityCount {
  table: string;
  sqliteRows: number;
  pgRows: number;
}

export interface SqliteToPgMigrationReport {
  runtimeHome: string;
  dryRun: boolean;
  controlPlaneMigrated: boolean;
  communicationMigrated: boolean;
  memoryDbsMigrated: number;
  parity: TableParityCount[];
  archivedPaths: string[];
  archiveDir: string | null;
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

async function countFiles(path: string, predicate: (name: string) => boolean = () => true): Promise<number> {
  let count = 0;
  for (const entry of await entries(path)) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) count += await countFiles(child, predicate);
    else if (entry.isFile() && predicate(entry.name)) count++;
  }
  return count;
}

async function countDirectories(path: string) {
  return (await entries(path)).filter(entry => entry.isDirectory()).length;
}

async function jsonFile(path: string): Promise<Record<string, unknown> | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function openSqliteReadonly(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true });
}

function sqliteAll(db: DatabaseSync, sql: string): Array<Record<string, unknown>> {
  return db.prepare(sql).all() as Array<Record<string, unknown>>;
}

function sqliteTableExists(db: DatabaseSync, tableName: string): boolean {
  const rows = sqliteAll(db, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${tableName.replaceAll("'", "''")}'`);
  return rows.length > 0;
}

function parseJsonSafe(raw: unknown, fallback: unknown) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function parseBoolInt(raw: unknown, defaultVal = false): boolean {
  if (raw === null || raw === undefined) return defaultVal;
  if (typeof raw === 'boolean') return raw;
  return Number(raw) === 1 || String(raw).toLowerCase() === 'true';
}

function parseIsoOrNow(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim() && Number.isFinite(Date.parse(raw))) {
    return new Date(raw).toISOString();
  }
  return new Date().toISOString();
}

function parseNullableIso(raw: unknown): string | null {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const str = String(raw);
  return Number.isFinite(Date.parse(str)) ? new Date(str).toISOString() : null;
}

async function readCommunication(path: string): Promise<CommunicationSummary | undefined> {
  if (!await exists(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = String(sqliteAll(db, 'PRAGMA integrity_check')[0]?.integrity_check ?? '');
    const journalMode = String(sqliteAll(db, 'PRAGMA journal_mode')[0]?.journal_mode ?? '');
    const meta: Record<string, string> = {};
    for (const row of sqliteAll(db, 'SELECT key, value FROM communication_meta ORDER BY key')) {
      meta[String(row.key)] = String(row.value);
    }
    const outbound = Number(sqliteAll(db, 'SELECT COUNT(*) AS count FROM outbound_delivery')[0]?.count ?? 0);
    const inbound = Number(sqliteAll(db, 'SELECT COUNT(*) AS count FROM inbound_comment')[0]?.count ?? 0);
    let walBytes = 0;
    try { walBytes = (await stat(`${path}-wal`)).size; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { integrity, journalMode, meta, outbound, inbound, walBytes };
  } finally { db.close(); }
}

async function stateFacts(stateRoot: string) {
  const files: Array<{ path: string; value: Record<string, unknown> }> = [];
  const paused: Array<{ path: string; workspace: string; runId: string }> = [];
  const activeWorkers: Array<{ path: string; pid: number }> = [];
  for (const repoDir of await entries(stateRoot)) {
    if (!repoDir.isDirectory()) continue;
    const directory = join(stateRoot, repoDir.name);
    for (const file of await entries(directory)) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const path = join(directory, file.name);
      const value = await jsonFile(path);
      if (!value) continue;
      files.push({ path, value });
      if (file.name.endsWith('.paused.json')) {
        const workspace = value.workspace as Record<string, unknown> | undefined;
        if (typeof workspace?.path === 'string' && typeof value.run_id === 'string') {
          paused.push({ path, workspace: resolve(workspace.path), runId: value.run_id });
        }
      } else if (value.active === true) {
        if (!Number.isSafeInteger(value.pid) || Number(value.pid) <= 0) {
          throw new Error(`Cannot verify active worker marker before migration: ${path}`);
        }
        activeWorkers.push({ path, pid: Number(value.pid) });
      }
    }
  }
  return { files, paused, activeWorkers };
}

function pathContains(root: string, candidate: string) {
  const base = resolve(root).replaceAll('\\', '/');
  return candidate.split(/\0|\n/).some(value => {
    const trimmed = value.trim().replaceAll('\\', '/');
    return trimmed === base || trimmed.startsWith(`${base}/`) || trimmed.includes(`=${base}`) || trimmed.includes(` ${base}`);
  });
}

function isWithin(root: string, candidate: string) {
  const relativePath = relative(resolve(root), resolve(candidate));
  return relativePath !== '' && relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

async function processParent(pid: number) {
  try {
    const value = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = value.slice(value.lastIndexOf(')') + 1).trim().split(/\s+/);
    return Number(fields[1]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function processAncestors() {
  const ancestors = new Set<number>([process.pid]);
  let pid = process.pid;
  while (pid > 1) {
    const parent = await processParent(pid);
    if (!parent || !Number.isSafeInteger(parent) || parent <= 0 || ancestors.has(parent)) break;
    ancestors.add(parent);
    pid = parent;
  }
  return ancestors;
}

async function assertNoLegacyRuntimeProcesses(legacyRoot: string) {
  if (process.platform !== 'linux') return;
  const procEntries = await readdir('/proc', { withFileTypes: true }).catch(error => {
    throw new Error(`Cannot inspect legacy worker processes before migration: ${(error as Error).message}`);
  });
  const ancestors = await processAncestors();
  for (const entry of procEntries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    if (ancestors.has(pid)) continue;
    const values: string[] = [];
    for (const path of [`/proc/${pid}/cmdline`, `/proc/${pid}/environ`]) {
      try { values.push((await readFile(path)).toString('utf8')); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') {
          throw new Error(`Cannot inspect legacy worker process ${pid}: ${(error as Error).message}`);
        }
      }
    }
    try { values.push(await readlink(`/proc/${pid}/cwd`)); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') {
        throw new Error(`Cannot inspect legacy worker process ${pid}: ${(error as Error).message}`);
      }
    }
    try {
      for (const fd of await readdir(`/proc/${pid}/fd`)) {
        try { values.push(await readlink(`/proc/${pid}/fd/${fd}`)); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') {
            throw new Error(`Cannot inspect legacy worker process ${pid}: ${(error as Error).message}`);
          }
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') {
        throw new Error(`Cannot inspect legacy worker process ${pid}: ${(error as Error).message}`);
      }
    }
    if (values.some(value => pathContains(legacyRoot, value))) {
      throw new Error(`Legacy runtime process ${pid} still references ${legacyRoot}; refusing migration`);
    }
  }
}

async function runFacts(runsRoot: string) {
  const runs = new Map<string, { manifest?: Record<string, unknown>; result?: Record<string, unknown> }>();
  for (const entry of await entries(runsRoot)) {
    if (!entry.isDirectory()) continue;
    const directory = join(runsRoot, entry.name);
    runs.set(entry.name, {
      manifest: await jsonFile(join(directory, 'manifest.json')),
      result: await jsonFile(join(directory, 'result.json')),
    });
  }
  return runs;
}

export async function inspectLegacyRuntime(legacyHome: string, runtimeHome?: string): Promise<LegacyRuntimeInventory> {
  const legacy = legacyRuntimePaths(runtimeHome ?? legacyHome, legacyHome);
  const state = await stateFacts(legacy.state);
  const runs = await runFacts(legacy.runs);
  const pausedByPath = new Map(state.paused.map(value => [value.workspace, value]));
  const workspaces: RuntimeWorkspace[] = [];
  for (const entry of await entries(legacy.workspaces)) {
    if (!entry.isDirectory()) continue;
    const path = resolve(join(legacy.workspaces, entry.name));
    const run = runs.get(entry.name);
    const manifestPath = join(legacy.runs, entry.name, 'manifest.json');
    const manifest = run?.manifest;
    const resultStatus = typeof run?.result?.status === 'string' ? run.result.status : undefined;
    const stateEntry = state.files.find(({ value }) => value.run_id === entry.name && !value.closed_at);
    const stateStatus = typeof stateEntry?.value.phase === 'string' ? stateEntry.value.phase : undefined;
    const paused = pausedByPath.get(path);
    const status = resultStatus ?? stateStatus;
    workspaces.push({
      path,
      runId: entry.name,
      repo: typeof manifest?.repo === 'string' ? manifest.repo : undefined,
      disposition: paused ? 'paused' : status && terminalStatuses.has(status) ? 'terminal' : 'unknown',
      status,
      manifestPath: await exists(manifestPath) ? manifestPath : undefined,
      statePath: stateEntry?.path,
    });
  }
  return {
    legacyHome: resolve(legacyHome),
    legacyRoot: legacy.root,
    stateFiles: state.files.length,
    memoryDbs: await countFiles(legacy.memory, name => name.endsWith('.db')),
    runDirs: await countDirectories(legacy.runs),
    snapshotFiles: await countFiles(legacy.snapshots),
    repoDirs: await countDirectories(legacy.repos),
    workspaceDirs: workspaces.length,
    outboxFiles: await countFiles(legacy.outbox),
    inboundFiles: await countFiles(legacy.inbound),
    activeWorkers: state.activeWorkers,
    workspaces,
    communication: await readCommunication(legacy.communicationDb),
  };
}

async function checkpointSqliteDatabase(path: string, label: string) {
  const db = new DatabaseSync(path);
  try {
    const integrity = String(sqliteAll(db, 'PRAGMA integrity_check')[0]?.integrity_check ?? '');
    if (integrity !== 'ok') throw new Error(`${label} integrity check failed: ${integrity}`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
  let walBytes = 0;
  try { walBytes = (await stat(`${path}-wal`)).size; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (walBytes !== 0) throw new Error(`${label} WAL was not checkpointed: ${walBytes} bytes remain`);
}

export async function checkpointCommunicationDatabase(path: string) {
  return checkpointSqliteDatabase(path, 'communication.db');
}

function parseThreadCoordinates(threadId: string, resourceId: string | null): { repoNormalized: string; prNumber: number } | null {
  const candidate = threadId || resourceId || '';
  const ghMatch = candidate.match(/^github:(.+):pr:(\d+)$/i);
  if (ghMatch) {
    return { repoNormalized: ghMatch[1]!.toLowerCase(), prNumber: Number(ghMatch[2]) };
  }
  const glMatch = candidate.match(/^(gitlab:.+):(?:mr|pr):(\d+)$/i);
  if (glMatch) {
    return { repoNormalized: glMatch[1]!.toLowerCase(), prNumber: Number(glMatch[2]) };
  }
  return null;
}

function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = ['8', '9', 'a', 'b'][parseInt(hex[16]!, 16) % 4]!;
  const str = hex.join('');
  return `${str.slice(0, 8)}-${str.slice(8, 12)}-${str.slice(12, 16)}-${str.slice(16, 20)}-${str.slice(20, 32)}`;
}

async function pgCount(client: PoolClient, table: string): Promise<number> {
  const res = await client.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
  return Number((res.rows[0] as { count: number } | undefined)?.count ?? 0);
}

async function migrateControlPlaneSqliteToClient(sqlitePath: string, client: PoolClient, parity: TableParityCount[]) {
  const sqlite = openSqliteReadonly(sqlitePath);
  try {
    const tables: Array<{ name: string; migrate: () => Promise<number> }> = [
      {
        name: 'control_plane_meta',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'control_plane_meta')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT key, value FROM control_plane_meta');
          for (const r of rows) {
            const key = String(r.key);
            if (key === 'schema_version' || key === 'migration_version') continue;
            await client.query(
              `INSERT INTO control_plane_meta(key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
              [key, String(r.value)],
            );
          }
          await client.query(
            `INSERT INTO control_plane_meta(key, value) VALUES ('schema_version', $1) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            [PG_CONTROL_PLANE_SCHEMA_VERSION],
          );
          await client.query(
            `INSERT INTO control_plane_meta(key, value) VALUES ('migration_version', $1) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            [String(PG_CONTROL_PLANE_MIGRATION_VERSION)],
          );
          return rows.length;
        },
      },
      {
        name: 'control_plane_migrations',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'control_plane_migrations')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT version, applied_at FROM control_plane_migrations');
          for (const r of rows) {
            await client.query(
              `INSERT INTO control_plane_migrations(version, applied_at) VALUES ($1, $2::timestamptz) ON CONFLICT(version) DO NOTHING`,
              [Number(r.version), parseIsoOrNow(r.applied_at)],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'builtin_asset_migrations',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'builtin_asset_migrations')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT id, applied_at, report_json FROM builtin_asset_migrations');
          for (const r of rows) {
            await client.query(
              `INSERT INTO builtin_asset_migrations(id, applied_at, report_json) VALUES ($1, $2::timestamptz, $3::jsonb)
               ON CONFLICT(id) DO UPDATE SET applied_at = excluded.applied_at, report_json = excluded.report_json`,
              [String(r.id), parseIsoOrNow(r.applied_at), JSON.stringify(parseJsonSafe(r.report_json, {}))],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'repositories',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'repositories')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM repositories');
          for (const r of rows) {
            const fullName = String(r.full_name_normalized).trim().toLowerCase();
            await client.query(
              `INSERT INTO repositories(
                id, full_name_normalized, display_name, scm_kind, connection_id, remote_project_id,
                path_with_namespace, web_url, clone_url, storage_key, revision, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13::timestamptz)
              ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                fullName,
                String(r.display_name),
                String(r.scm_kind ?? 'github'),
                r.connection_id == null ? null : String(r.connection_id),
                r.remote_project_id == null ? null : String(r.remote_project_id),
                r.path_with_namespace == null ? null : String(r.path_with_namespace),
                r.web_url == null ? null : String(r.web_url),
                r.clone_url == null ? null : String(r.clone_url),
                String(r.storage_key ?? fullName),
                Number(r.revision ?? 1),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'scm_connections',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'scm_connections')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM scm_connections');
          for (const r of rows) {
            await client.query(
              `INSERT INTO scm_connections(
                id, kind, instance_url, credential_ref, webhook_mode, webhook_secret_ref,
                bot_user_id, bot_login, project_ids_json, enabled, revision, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::timestamptz, $13::timestamptz)
              ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                String(r.kind),
                String(r.instance_url),
                r.credential_ref == null ? null : String(r.credential_ref),
                String(r.webhook_mode ?? 'secret'),
                r.webhook_secret_ref == null ? null : String(r.webhook_secret_ref),
                r.bot_user_id == null ? null : String(r.bot_user_id),
                r.bot_login == null ? null : String(r.bot_login),
                JSON.stringify(parseJsonSafe(r.project_ids_json, [])),
                parseBoolInt(r.enabled, true),
                Number(r.revision ?? 1),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'prompt_assets',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'prompt_assets')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM prompt_assets');
          for (const r of rows) {
            await client.query(
              `INSERT INTO prompt_assets(
                id, scope, repository_id, slug, title, role, content, enabled, revision,
                source_public_id, source_public_revision, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13::timestamptz)
              ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                String(r.scope),
                r.repository_id == null ? null : String(r.repository_id),
                String(r.slug),
                String(r.title),
                r.role == null ? null : String(r.role),
                String(r.content),
                parseBoolInt(r.enabled, true),
                Number(r.revision ?? 1),
                r.source_public_id == null ? null : String(r.source_public_id),
                r.source_public_revision == null ? null : Number(r.source_public_revision),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'skill_assets',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'skill_assets')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM skill_assets');
          for (const r of rows) {
            await client.query(
              `INSERT INTO skill_assets(
                id, scope, repository_id, slug, title, description, content, enabled, revision,
                source_public_id, source_public_revision, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13::timestamptz)
              ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                String(r.scope),
                r.repository_id == null ? null : String(r.repository_id),
                String(r.slug),
                String(r.title),
                String(r.description ?? ''),
                String(r.content),
                parseBoolInt(r.enabled, true),
                Number(r.revision ?? 1),
                r.source_public_id == null ? null : String(r.source_public_id),
                r.source_public_revision == null ? null : Number(r.source_public_revision),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'providers',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'providers')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM providers');
          for (const r of rows) {
            await client.query(
              `INSERT INTO providers(
                id, type, display_name, base_url, credential_ref, request_options_json,
                embedding_enabled, embedding_model, embedding_dimension, embedding_base_url,
                enabled, revision, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, false, NULL, NULL, NULL, $7, $8, $9::timestamptz, $10::timestamptz)
              ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                String(r.type),
                String(r.display_name),
                String(r.base_url),
                r.credential_ref == null ? null : String(r.credential_ref),
                JSON.stringify(parseJsonSafe(r.request_options_json, {})),
                parseBoolInt(r.enabled, true),
                Number(r.revision ?? 1),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'provider_models',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'provider_models')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM provider_models');
          for (const r of rows) {
            await client.query(
              `INSERT INTO provider_models(id, provider_id, model_identifier, display_name, enabled, revision, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)
               ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                String(r.provider_id),
                String(r.model_identifier),
                String(r.display_name),
                parseBoolInt(r.enabled, true),
                Number(r.revision ?? 1),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'commands',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'commands')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM commands');
          for (const r of rows) {
            await client.query(
              `INSERT INTO commands(
                id, repository_id, slash_name, display_name, description, execution_type, permission,
                provider_model_id, enabled, revision, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz)
              ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                String(r.repository_id),
                String(r.slash_name),
                String(r.display_name),
                String(r.description ?? ''),
                String(r.execution_type),
                String(r.permission),
                String(r.provider_model_id),
                parseBoolInt(r.enabled, true),
                Number(r.revision ?? 1),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'command_prompts',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'command_prompts')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM command_prompts');
          for (const r of rows) {
            await client.query(
              `INSERT INTO command_prompts(command_id, prompt_asset_id, position, enabled, binding_kind)
               VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
              [String(r.command_id), String(r.prompt_asset_id), Number(r.position), parseBoolInt(r.enabled, true), String(r.binding_kind ?? 'main')],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'command_skills',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'command_skills')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM command_skills');
          for (const r of rows) {
            await client.query(
              `INSERT INTO command_skills(command_id, skill_asset_id, position, enabled)
               VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
              [String(r.command_id), String(r.skill_asset_id), Number(r.position), parseBoolInt(r.enabled, true)],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'conversation_profiles',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'conversation_profiles')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM conversation_profiles');
          for (const r of rows) {
            await client.query(
              `INSERT INTO conversation_profiles(id, repository_id, display_name, provider_model_id, enabled, revision, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)
               ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                String(r.repository_id),
                String(r.display_name),
                String(r.provider_model_id),
                parseBoolInt(r.enabled, true),
                Number(r.revision ?? 1),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'profile_prompts',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'profile_prompts')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM profile_prompts');
          for (const r of rows) {
            await client.query(
              `INSERT INTO profile_prompts(profile_id, prompt_asset_id, position, enabled, binding_kind)
               VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
              [String(r.profile_id), String(r.prompt_asset_id), Number(r.position), parseBoolInt(r.enabled, true), String(r.binding_kind ?? 'main')],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'profile_skills',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'profile_skills')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM profile_skills');
          for (const r of rows) {
            await client.query(
              `INSERT INTO profile_skills(profile_id, skill_asset_id, position, enabled)
               VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
              [String(r.profile_id), String(r.skill_asset_id), Number(r.position), parseBoolInt(r.enabled, true)],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'bootstrap_markers',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'bootstrap_markers')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM bootstrap_markers');
          for (const r of rows) {
            await client.query(
              `INSERT INTO bootstrap_markers(
                id, repository_id, seed_key, resource_kind, resource_id, source_digest, source_revision, state, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz)
              ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                r.repository_id == null ? null : String(r.repository_id),
                String(r.seed_key),
                String(r.resource_kind),
                r.resource_id == null ? null : String(r.resource_id),
                String(r.source_digest),
                r.source_revision == null ? null : Number(r.source_revision),
                String(r.state),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
      {
        name: 'workflow_rules',
        migrate: async () => {
          if (!sqliteTableExists(sqlite, 'workflow_rules')) return 0;
          const rows = sqliteAll(sqlite, 'SELECT * FROM workflow_rules');
          for (const r of rows) {
            await client.query(
              `INSERT INTO workflow_rules(
                id, repository_id, slug, display_name, description, trigger_type, command_id, enabled,
                filters_json, guardrails_json, revision, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12::timestamptz, $13::timestamptz)
              ON CONFLICT(id) DO NOTHING`,
              [
                String(r.id),
                String(r.repository_id),
                String(r.slug),
                String(r.display_name),
                String(r.description ?? ''),
                String(r.trigger_type),
                String(r.command_id),
                parseBoolInt(r.enabled, false),
                JSON.stringify(parseJsonSafe(r.filters_json, {})),
                JSON.stringify(parseJsonSafe(r.guardrails_json, {})),
                Number(r.revision ?? 1),
                parseIsoOrNow(r.created_at),
                parseIsoOrNow(r.updated_at),
              ],
            );
          }
          return rows.length;
        },
      },
    ];

    for (const table of tables) {
      const sqliteRows = await table.migrate();
      const pgRows = await pgCount(client, table.name);
      parity.push({ table: table.name, sqliteRows, pgRows });
      if (pgRows < sqliteRows) {
        throw new Error(`Parity check failed for ${table.name}: sqlite=${sqliteRows}, pg=${pgRows}`);
      }
    }
  } finally {
    sqlite.close();
  }
}

async function resetIdentitySequence(client: PoolClient, table: string) {
  await client.query(
    `SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE((SELECT MAX(id) FROM ${table}), 1), EXISTS(SELECT 1 FROM ${table}))`,
  );
}

async function migrateCommunicationSqliteToClient(sqlitePath: string, client: PoolClient, parity: TableParityCount[]) {
  const sqlite = openSqliteReadonly(sqlitePath);
  try {
    let metaCount = 0;
    if (sqliteTableExists(sqlite, 'communication_meta')) {
      const rows = sqliteAll(sqlite, 'SELECT key, value FROM communication_meta');
      for (const r of rows) {
        const key = String(r.key);
        if (key === 'schema_version') continue;
        await client.query(
          `INSERT INTO communication_meta(key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [key, String(r.value)],
        );
      }
      await client.query(
        `INSERT INTO communication_meta(key, value) VALUES ('schema_version', $1) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [PG_COMMUNICATION_SCHEMA_VERSION],
      );
      metaCount = rows.length;
    }
    parity.push({ table: 'communication_meta', sqliteRows: metaCount, pgRows: await pgCount(client, 'communication_meta') });

    let outboundCount = 0;
    if (sqliteTableExists(sqlite, 'outbound_delivery')) {
      const rows = sqliteAll(sqlite, 'SELECT * FROM outbound_delivery ORDER BY id ASC');
      for (const r of rows) {
        await client.query(
          `INSERT INTO outbound_delivery(
            id, delivery_id, semantic_key, repo, pr_number, kind, purpose, payload_json, marker, source_json,
            status, attempt_count, last_attempt_at, next_attempt_at, sending_until_at, last_error_json, receipt_json,
            lifecycle_status, finalized_at, finalization_attempt_count, finalization_last_error_json, next_finalization_at,
            created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb,
            $11, $12, $13::timestamptz, $14::timestamptz, $15::timestamptz, $16::jsonb, $17::jsonb,
            $18, $19::timestamptz, $20, $21::jsonb, $22::timestamptz, $23::timestamptz, $24::timestamptz
          ) ON CONFLICT DO NOTHING`,
          [
            Number(r.id),
            String(r.delivery_id),
            String(r.semantic_key),
            String(r.repo).trim().toLowerCase(),
            Number(r.pr_number),
            String(r.kind),
            String(r.purpose),
            JSON.stringify(parseJsonSafe(r.payload_json, {})),
            String(r.marker),
            JSON.stringify(parseJsonSafe(r.source_json, {})),
            String(r.status),
            Number(r.attempt_count ?? 0),
            parseNullableIso(r.last_attempt_at),
            parseIsoOrNow(r.next_attempt_at),
            parseNullableIso(r.sending_until_at),
            r.last_error_json == null ? null : JSON.stringify(parseJsonSafe(r.last_error_json, null)),
            r.receipt_json == null ? null : JSON.stringify(parseJsonSafe(r.receipt_json, null)),
            String(r.lifecycle_status),
            parseNullableIso(r.finalized_at),
            Number(r.finalization_attempt_count ?? 0),
            r.finalization_last_error_json == null ? null : JSON.stringify(parseJsonSafe(r.finalization_last_error_json, null)),
            parseNullableIso(r.next_finalization_at),
            parseIsoOrNow(r.created_at),
            parseIsoOrNow(r.updated_at),
          ],
        );
      }
      await resetIdentitySequence(client, 'outbound_delivery');
      outboundCount = rows.length;
    }
    const outboundPg = await pgCount(client, 'outbound_delivery');
    parity.push({ table: 'outbound_delivery', sqliteRows: outboundCount, pgRows: outboundPg });
    if (outboundPg < outboundCount) throw new Error(`Parity check failed for outbound_delivery: sqlite=${outboundCount}, pg=${outboundPg}`);

    let inboundCount = 0;
    if (sqliteTableExists(sqlite, 'inbound_comment')) {
      const rows = sqliteAll(sqlite, 'SELECT * FROM inbound_comment ORDER BY id ASC');
      for (const r of rows) {
        await client.query(
          `INSERT INTO inbound_comment(
            id, delivery_id, repo, pr_number, comment_id, reply_json, status, attempt_count, next_attempt_at,
            last_error_json, rejected_reason, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::timestamptz, $10::jsonb, $11, $12::timestamptz, $13::timestamptz)
          ON CONFLICT DO NOTHING`,
          [
            Number(r.id),
            String(r.delivery_id),
            String(r.repo).trim().toLowerCase(),
            Number(r.pr_number),
            Number(r.comment_id),
            JSON.stringify(parseJsonSafe(r.reply_json, {})),
            String(r.status),
            Number(r.attempt_count ?? 0),
            parseIsoOrNow(r.next_attempt_at),
            r.last_error_json == null ? null : JSON.stringify(parseJsonSafe(r.last_error_json, null)),
            r.rejected_reason == null ? null : String(r.rejected_reason),
            parseIsoOrNow(r.created_at),
            parseIsoOrNow(r.updated_at),
          ],
        );
      }
      await resetIdentitySequence(client, 'inbound_comment');
      inboundCount = rows.length;
    }
    const inboundPg = await pgCount(client, 'inbound_comment');
    parity.push({ table: 'inbound_comment', sqliteRows: inboundCount, pgRows: inboundPg });
    if (inboundPg < inboundCount) throw new Error(`Parity check failed for inbound_comment: sqlite=${inboundCount}, pg=${inboundPg}`);

    let eventCount = 0;
    if (sqliteTableExists(sqlite, 'automation_event')) {
      const rows = sqliteAll(sqlite, 'SELECT * FROM automation_event ORDER BY id ASC');
      for (const r of rows) {
        await client.query(
          `INSERT INTO automation_event(
            id, delivery_id, repo, event_kind, pr_number, branch_ref, head_sha, payload_json, status,
            attempt_count, next_attempt_at, last_error_json, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::timestamptz, $12::jsonb, $13::timestamptz, $14::timestamptz)
          ON CONFLICT DO NOTHING`,
          [
            Number(r.id),
            String(r.delivery_id),
            String(r.repo).trim().toLowerCase(),
            String(r.event_kind),
            r.pr_number == null ? null : Number(r.pr_number),
            r.branch_ref == null ? null : String(r.branch_ref),
            r.head_sha == null ? null : String(r.head_sha),
            JSON.stringify(parseJsonSafe(r.payload_json, {})),
            String(r.status),
            Number(r.attempt_count ?? 0),
            parseIsoOrNow(r.next_attempt_at),
            r.last_error_json == null ? null : JSON.stringify(parseJsonSafe(r.last_error_json, null)),
            parseIsoOrNow(r.created_at),
            parseIsoOrNow(r.updated_at),
          ],
        );
      }
      await resetIdentitySequence(client, 'automation_event');
      eventCount = rows.length;
    }
    const eventPg = await pgCount(client, 'automation_event');
    parity.push({ table: 'automation_event', sqliteRows: eventCount, pgRows: eventPg });
    if (eventPg < eventCount) throw new Error(`Parity check failed for automation_event: sqlite=${eventCount}, pg=${eventPg}`);

    let triggerCount = 0;
    if (sqliteTableExists(sqlite, 'automation_trigger')) {
      const rows = sqliteAll(sqlite, 'SELECT * FROM automation_trigger ORDER BY id ASC');
      for (const r of rows) {
        await client.query(
          `INSERT INTO automation_trigger(
            id, trigger_id, event_id, repo, repository_id, pr_number, rule_id, rule_slug, rule_display_name,
            trigger_type, command_id, command_slash_name, head_sha, base_sha, dedupe_key, status, skip_reason,
            run_id, attempt_count, next_attempt_at, last_error_json, context_json, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9,
            $10, $11, $12, $13, $14, $15, $16, $17,
            $18, $19, $20::timestamptz, $21::jsonb, $22::jsonb, $23::timestamptz, $24::timestamptz
          ) ON CONFLICT DO NOTHING`,
          [
            Number(r.id),
            String(r.trigger_id),
            Number(r.event_id),
            String(r.repo).trim().toLowerCase(),
            String(r.repository_id),
            Number(r.pr_number),
            String(r.rule_id),
            String(r.rule_slug),
            String(r.rule_display_name ?? ''),
            String(r.trigger_type),
            String(r.command_id),
            String(r.command_slash_name),
            r.head_sha == null ? null : String(r.head_sha),
            r.base_sha == null ? null : String(r.base_sha),
            r.dedupe_key == null ? null : String(r.dedupe_key),
            String(r.status),
            r.skip_reason == null ? null : String(r.skip_reason),
            r.run_id == null ? null : String(r.run_id),
            Number(r.attempt_count ?? 0),
            parseIsoOrNow(r.next_attempt_at),
            r.last_error_json == null ? null : JSON.stringify(parseJsonSafe(r.last_error_json, null)),
            JSON.stringify(parseJsonSafe(r.context_json, {})),
            parseIsoOrNow(r.created_at),
            parseIsoOrNow(r.updated_at),
          ],
        );
      }
      await resetIdentitySequence(client, 'automation_trigger');
      triggerCount = rows.length;
    }
    const triggerPg = await pgCount(client, 'automation_trigger');
    parity.push({ table: 'automation_trigger', sqliteRows: triggerCount, pgRows: triggerPg });
    if (triggerPg < triggerCount) throw new Error(`Parity check failed for automation_trigger: sqlite=${triggerCount}, pg=${triggerPg}`);
  } finally {
    sqlite.close();
  }
}

async function migrateMemorySqliteDbsToClient(memoryDir: string, client: PoolClient, parity: TableParityCount[]) {
  let dbCount = 0;
  let totalThreads = 0;
  let totalMessages = 0;
  for (const entry of await entries(memoryDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const dbPath = join(memoryDir, entry.name);
    const sqlite = openSqliteReadonly(dbPath);
    try {
      const migratedThreads = new Map<string, { repoNormalized: string; prNumber: number }>();
      if (sqliteTableExists(sqlite, 'mastra_threads')) {
        const threads = sqliteAll(sqlite, 'SELECT id, resourceId, createdAt, updatedAt FROM mastra_threads');
        for (const t of threads) {
          const threadId = String(t.id);
          const coords = parseThreadCoordinates(threadId, t.resourceId == null ? null : String(t.resourceId));
          if (!coords) continue;
          migratedThreads.set(threadId, coords);
          await client.query(
            `INSERT INTO pr_threads(thread_id, repo_normalized, pr_number, generation, history_version, summary_text, summary_through_seq, created_at, updated_at)
             VALUES ($1, $2, $3, 1, 0, NULL, 0, $4::timestamptz, $5::timestamptz)
             ON CONFLICT(thread_id) DO NOTHING`,
            [threadId, coords.repoNormalized, coords.prNumber, parseIsoOrNow(t.createdAt), parseIsoOrNow(t.updatedAt)],
          );
          totalThreads++;
        }
      }
      if (sqliteTableExists(sqlite, 'mastra_messages')) {
        const messages = sqliteAll(sqlite, 'SELECT id, thread_id, content, role, type, createdAt, resourceId FROM mastra_messages ORDER BY createdAt ASC, rowid ASC');
        const seqByThread = new Map<string, number>();
        for (const m of messages) {
          const threadId = String(m.thread_id);
          let coords = migratedThreads.get(threadId);
          if (!coords) {
            const parsed = parseThreadCoordinates(threadId, m.resourceId == null ? null : String(m.resourceId));
            if (!parsed) continue;
            coords = parsed;
            migratedThreads.set(threadId, coords);
            await client.query(
              `INSERT INTO pr_threads(thread_id, repo_normalized, pr_number, generation, history_version, summary_text, summary_through_seq, created_at, updated_at)
               VALUES ($1, $2, $3, 1, 0, NULL, 0, $4::timestamptz, $4::timestamptz)
               ON CONFLICT(thread_id) DO NOTHING`,
              [threadId, coords.repoNormalized, coords.prNumber, parseIsoOrNow(m.createdAt)],
            );
            totalThreads++;
          }
          const nextSeq = (seqByThread.get(threadId) ?? 0) + 1;
          seqByThread.set(threadId, nextSeq);
          const rawContent = String(m.content ?? '');
          const contentJson = parseJsonSafe(rawContent, { text: rawContent });
          const contentChars = rawContent.length;
          const tokenEstimate = Math.max(1, Math.ceil(contentChars / 4));
          const msgUuid = deterministicUuid(`legacy-mastra-msg:${threadId}:${String(m.id)}:${nextSeq}`);
          await client.query(
            `INSERT INTO pr_messages(id, thread_id, generation, run_id, commit_seq, turn_index, step_index, role, content_json, content_chars, token_estimate, created_at)
             VALUES ($1::uuid, $2, 1, $3, $4, 0, 0, $5, $6::jsonb, $7, $8, $9::timestamptz)
             ON CONFLICT(thread_id, generation, commit_seq) DO NOTHING`,
            [msgUuid, threadId, 'legacy-sqlite-import', nextSeq, String(m.role ?? 'assistant'), JSON.stringify(contentJson), contentChars, tokenEstimate, parseIsoOrNow(m.createdAt)],
          );
          totalMessages++;
        }
        for (const [threadId, maxSeq] of seqByThread.entries()) {
          await client.query(
            `UPDATE pr_threads SET history_version = GREATEST(history_version, $2), updated_at = NOW() WHERE thread_id = $1`,
            [threadId, maxSeq],
          );
        }
      }
      dbCount++;
    } finally {
      sqlite.close();
    }
  }
  const pgThreads = await pgCount(client, 'pr_threads');
  const pgMessages = await pgCount(client, 'pr_messages');
  parity.push({ table: 'pr_threads', sqliteRows: totalThreads, pgRows: pgThreads });
  parity.push({ table: 'pr_messages', sqliteRows: totalMessages, pgRows: pgMessages });
  if (pgThreads < totalThreads || pgMessages < totalMessages) {
    throw new Error(`Parity check failed for memory DBs: threads ${totalThreads}->${pgThreads}, messages ${totalMessages}->${pgMessages}`);
  }
  return dbCount;
}

async function archiveSqliteArtifacts(runtimeHome: string, pathsToArchive: string[]): Promise<{ archiveDir: string | null; archivedPaths: string[] }> {
  const existing = [];
  for (const target of pathsToArchive) {
    if (await exists(target)) existing.push(target);
  }
  if (existing.length === 0) return { archiveDir: null, archivedPaths: [] };
  const paths = patchpawPaths(runtimeHome);
  const archiveDir = join(paths.backups, `sqlite-archived-${new Date().toISOString().replaceAll(/[^0-9]/g, '')}-${randomUUID().slice(0, 8)}`);
  await mkdir(archiveDir, { recursive: true, mode: 0o700 });
  const archivedPaths: string[] = [];
  for (const source of existing) {
    const rel = relative(resolve(runtimeHome), resolve(source));
    const dest = rel && !rel.startsWith('..') && !isAbsolute(rel)
      ? join(archiveDir, rel)
      : join(archiveDir, basename(source));
    await mkdir(join(dest, '..'), { recursive: true, mode: 0o700 });
    await rename(source, dest);
    archivedPaths.push(dest);
  }
  return { archiveDir, archivedPaths };
}

/**
 * One-shot migration of control-plane.db (17 tables), communication.db (5 tables),
 * and data/memory/*.db (mastra_threads/mastra_messages) into PostgreSQL, with parity
 * verification and archival of legacy SQLite files.
 */
export async function migrateSqliteToPg(options: {
  runtimeHome: string;
  legacyHome?: string;
  databaseUrl?: string;
  pool?: Pool;
  archiveLegacyDbs?: boolean;
  dryRun?: boolean;
}): Promise<SqliteToPgMigrationReport> {
  const runtimeHome = resolve(options.runtimeHome);
  const paths = patchpawPaths(runtimeHome);
  const legacy = options.legacyHome ? legacyRuntimePaths(runtimeHome, options.legacyHome) : undefined;

  const controlPlaneDb = (await exists(paths.controlPlaneDb)) ? paths.controlPlaneDb : undefined;
  const communicationDb = (await exists(paths.communicationDb))
    ? paths.communicationDb
    : (legacy && await exists(legacy.communicationDb) ? legacy.communicationDb : undefined);
  const memoryDir = (await exists(paths.memory))
    ? paths.memory
    : (legacy && await exists(legacy.memory) ? legacy.memory : undefined);

  const pool = options.pool ?? getSharedPgPool(options.databaseUrl);
  await ensurePgSchema(pool);

  const parity: TableParityCount[] = [];
  let memoryDbsMigrated = 0;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      if (controlPlaneDb) {
        await migrateControlPlaneSqliteToClient(controlPlaneDb, client, parity);
      }
      if (communicationDb) {
        await migrateCommunicationSqliteToClient(communicationDb, client, parity);
      }
      if (memoryDir) {
        memoryDbsMigrated = await migrateMemorySqliteDbsToClient(memoryDir, client, parity);
      }
      if (options.dryRun) {
        await client.query('ROLLBACK');
      } else {
        await client.query('COMMIT');
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }

  let archiveDir: string | null = null;
  let archivedPaths: string[] = [];
  if (!options.dryRun && options.archiveLegacyDbs !== false) {
    const candidates: string[] = [];
    for (const dbFile of [controlPlaneDb, communicationDb]) {
      if (!dbFile) continue;
      candidates.push(dbFile, `${dbFile}-wal`, `${dbFile}-shm`);
    }
    if (memoryDir) {
      for (const entry of await entries(memoryDir)) {
        if (entry.isFile() && (/\.db(?:-(?:wal|shm))?$/.test(entry.name))) {
          candidates.push(join(memoryDir, entry.name));
        }
      }
    }
    const archived = await archiveSqliteArtifacts(runtimeHome, candidates);
    archiveDir = archived.archiveDir;
    archivedPaths = archived.archivedPaths;
  }

  return {
    runtimeHome,
    dryRun: Boolean(options.dryRun),
    controlPlaneMigrated: Boolean(controlPlaneDb),
    communicationMigrated: Boolean(communicationDb),
    memoryDbsMigrated,
    parity,
    archivedPaths,
    archiveDir,
  };
}

async function copyDirectoryContents(source: string, destination: string) {
  if (!await exists(source)) throw new Error(`Required runtime directory is missing: ${source}`);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const entry of await entries(source)) {
    await cp(join(source, entry.name), join(destination, entry.name), { recursive: true, force: false, errorOnExist: true });
  }
}

async function copySqliteDatabase(source: string, destination: string) {
  const db = new DatabaseSync(source);
  try {
    const integrity = String(sqliteAll(db, 'PRAGMA integrity_check')[0]?.integrity_check ?? '');
    if (integrity !== 'ok') throw new Error(`SQLite integrity check failed for ${source}: ${integrity}`);
    await mkdir(join(destination, '..'), { recursive: true, mode: 0o700 });
    db.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
  } finally { db.close(); }
  const destDb = new DatabaseSync(destination, { readOnly: true });
  try {
    const integrity = String(sqliteAll(destDb, 'PRAGMA integrity_check')[0]?.integrity_check ?? '');
    if (integrity !== 'ok') throw new Error(`SQLite migrated database integrity check failed for ${destination}: ${integrity}`);
  } finally { destDb.close(); }
  const { chmod } = await import('node:fs/promises');
  await chmod(destination, 0o600);
}

async function copyMemoryDatabases(source: string, destination: string) {
  if (!await exists(source)) throw new Error(`Required runtime directory is missing: ${source}`);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const entry of await entries(source)) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) {
      if (entry.name.endsWith('-wal') || entry.name.endsWith('-shm')) continue;
      throw new Error(`Unsupported memory runtime entry: ${join(source, entry.name)}`);
    }
    await copySqliteDatabase(join(source, entry.name), join(destination, entry.name));
  }
}

async function ensureEmptyDestination(path: string) {
  const current = await entries(path);
  if (current.length) throw new Error(`Runtime destination must be absent or empty: ${path}`);
}

async function quarantineTerminalWorkspaces(legacyRoot: string, workspaces: RuntimeWorkspace[]) {
  const quarantineRoot = join(legacyRoot, `.patchpaw-migration-workspaces-${randomUUID()}`);
  const moved: Array<{ source: string; quarantine: string }> = [];
  try {
    for (const workspace of workspaces) {
      const relativePath = relative(legacyRoot, workspace.path);
      if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
        throw new Error(`Terminal workspace escapes the legacy runtime root: ${workspace.path}`);
      }
      const quarantine = join(quarantineRoot, relativePath);
      await mkdir(join(quarantine, '..'), { recursive: true, mode: 0o700 });
      await rename(workspace.path, quarantine);
      moved.push({ source: workspace.path, quarantine });
    }
    return { quarantineRoot, moved };
  } catch (error) {
    try { await restoreQuarantinedWorkspaces(quarantineRoot, moved); }
    catch (restoreError) {
      throw new Error(`Terminal workspace quarantine failed and recovery is incomplete; inspect ${quarantineRoot}: ${(restoreError as Error).message}`, { cause: error });
    }
    throw error;
  }
}

async function restoreQuarantinedWorkspaces(quarantineRoot: string, moved: Array<{ source: string; quarantine: string }>) {
  const failures: string[] = [];
  for (const item of [...moved].reverse()) {
    try {
      if (!await exists(item.quarantine)) continue;
      if (await exists(item.source)) throw new Error(`source path already exists: ${item.source}`);
      await mkdir(join(item.source, '..'), { recursive: true, mode: 0o700 });
      await rename(item.quarantine, item.source);
    } catch (error) { failures.push(`${item.source}: ${(error as Error).message}`); }
  }
  if (failures.length) throw new Error(failures.join('; '));
  await rm(quarantineRoot, { recursive: true, force: true });
}

async function pruneStagedTerminalWorktrees(stagingRoot: string, workspaces: RuntimeWorkspace[]) {
  const repos = new Set(workspaces.flatMap(workspace => workspace.repo ? [workspace.repo] : []));
  for (const repo of repos) {
    const cache = repoCachePath(stagingRoot, repo);
    await withRepoLock(cache, async () => {
      await git(cache, ['worktree', 'prune', '--expire=now']);
    });
  }
}

async function runtimeSourceFingerprint(root: string, paths: string[]) {
  const facts: string[] = [];
  const visit = async (path: string) => {
    if (path.endsWith('-shm')) return;
    let info;
    try { info = await stat(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { facts.push(`${relative(root, path)}:missing`); return; }
      throw error;
    }
    if (path.endsWith('-wal') && info.isFile() && info.size === 0) {
      facts.push(`${relative(root, path)}:missing`);
      return;
    }
    const kind = info.isDirectory() ? 'd' : info.isFile() ? 'f' : 'other';
    const digest = info.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex') : '';
    facts.push(`${relative(root, path)}:${kind}:${info.size}:${digest}`);
    if (info.isDirectory()) {
      const children = (await readdir(path, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
      for (const child of children) await visit(join(path, child.name));
    }
  };
  for (const path of paths) await visit(path);
  return facts.join('\n');
}

function fingerprintDiff(before: string, after: string) {
  const left = new Set(before.split('\n'));
  const right = new Set(after.split('\n'));
  return [...new Set([...left].filter(value => !right.has(value)).concat([...right].filter(value => !left.has(value))))].slice(0, 12);
}

interface CutoverJournal {
  version: 1;
  runtimeHome: string;
  legacyRoot: string;
  stagingRoot: string;
  archivedLegacyRoot: string;
  state: 'prepared' | 'source_archived' | 'published';
}

async function writeCutoverJournal(path: string, journal: CutoverJournal) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(journal)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

function validCutoverPath(value: unknown, expected: string) {
  return typeof value === 'string' && resolve(value) === expected;
}

async function recoverOrphanedWorkspaceQuarantines(legacyRoot: string) {
  for (const entry of await entries(legacyRoot)) {
    if (!entry.isDirectory() || !entry.name.startsWith('.patchpaw-migration-workspaces-')) continue;
    const quarantineRoot = join(legacyRoot, entry.name);
    const quarantinedWorkspaces = join(quarantineRoot, 'workspaces');
    for (const workspace of await entries(quarantinedWorkspaces)) {
      if (!workspace.isDirectory()) throw new Error(`Unsupported orphaned workspace quarantine entry: ${join(quarantinedWorkspaces, workspace.name)}`);
      const target = join(legacyRoot, 'workspaces', workspace.name);
      if (await exists(target)) throw new Error(`Cannot recover orphaned workspace quarantine; target exists: ${target}`);
      await mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
      await rename(join(quarantinedWorkspaces, workspace.name), target);
    }
    if ((await entries(quarantinedWorkspaces)).length) throw new Error(`Orphaned workspace quarantine is not empty: ${quarantinedWorkspaces}`);
    await rm(quarantineRoot, { recursive: true, force: true });
  }
}

async function recoverInterruptedMigration(runtimeHome: string, legacyRoot: string) {
  const parent = join(runtimeHome, '..');
  const prefix = `${basename(resolve(runtimeHome))}.migration-`;
  for (const entry of await entries(parent)) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.journal.json')) continue;
    const journalPath = join(parent, entry.name);
    let journal: CutoverJournal;
    try { journal = JSON.parse(await readFile(journalPath, 'utf8')) as CutoverJournal; }
    catch (error) { throw new Error(`Cannot recover migration journal ${journalPath}: ${(error as Error).message}`); }
    const stagingRoot = typeof journal.stagingRoot === 'string' ? resolve(journal.stagingRoot) : '';
    const archivedLegacyRoot = typeof journal.archivedLegacyRoot === 'string' ? resolve(journal.archivedLegacyRoot) : '';
    if (journal.version !== 1 || !validCutoverPath(journal.runtimeHome, resolve(runtimeHome))
      || !validCutoverPath(journal.legacyRoot, resolve(legacyRoot))
      || !isWithin(parent, stagingRoot) || !isWithin(parent, archivedLegacyRoot)
      || !['prepared', 'source_archived', 'published'].includes(journal.state)) {
      throw new Error(`Unsupported migration journal: ${journalPath}`);
    }
    const runtimeExists = await exists(runtimeHome);
    const archiveExists = await exists(archivedLegacyRoot);
    const legacyExists = await exists(legacyRoot);
    if (runtimeExists) {
      if (journal.state === 'prepared') {
        throw new Error(`Migration journal does not prove a complete published runtime: ${journalPath}`);
      }
      await rm(stagingRoot, { recursive: true, force: true });
      await unlink(journalPath);
      continue;
    }
    if (archiveExists && legacyExists) throw new Error(`Migration journal has both legacy source and archive: ${journalPath}`);
    if (archiveExists && !legacyExists) await rename(archivedLegacyRoot, legacyRoot);
    if (await exists(legacyRoot)) {
      await rm(stagingRoot, { recursive: true, force: true });
      await unlink(journalPath);
      continue;
    }
    throw new Error(`Cannot recover migration journal without legacy source: ${journalPath}`);
  }
}

async function runtimeCounts(runtimeHome: string) {
  const paths = patchpawPaths(runtimeHome);
  return {
    runtimeHome: paths.home,
    stateFiles: (await stateFacts(paths.state)).files.length,
    memoryDbs: await countFiles(paths.memory, name => name.endsWith('.db')),
    runDirs: await countDirectories(paths.runs),
    snapshotFiles: await countFiles(paths.snapshots),
    repoDirs: await countDirectories(paths.repos),
    workspaceDirs: await countDirectories(paths.workspaces),
    outboxFiles: await countFiles(paths.outbox),
    communication: await readCommunication(paths.communicationDb),
  };
}

export async function migrateRuntime(options: {
  legacyHome: string;
  runtimeHome: string;
  cleanupTerminalWorkspaces: boolean;
  databaseUrl?: string;
  pool?: Pool;
}): Promise<RuntimeMigrationReport> {
  const legacyHome = resolve(options.legacyHome);
  const runtimeHome = resolve(options.runtimeHome);
  const migrate = () => withCutoverSourceLock(legacyHome, 'exclusive', true, () => withCutoverSourceLock(runtimeHome, 'exclusive', true, async () => {
    const source = legacyRuntimePaths(runtimeHome, legacyHome);
    await recoverOrphanedWorkspaceQuarantines(source.root);
    await recoverInterruptedMigration(runtimeHome, source.root);
    await assertNoLegacyRuntimeProcesses(source.root);
    const before = await inspectLegacyRuntime(legacyHome, runtimeHome);
    if (before.activeWorkers.length) throw new Error(`Active PatchPaw workers found: ${JSON.stringify(before.activeWorkers)}`);
    const paused = before.workspaces.filter(value => value.disposition === 'paused');
    if (paused.length) throw new Error(`Paused workspaces require an explicit relocation decision: ${paused.map(value => value.path).join(', ')}`);
    const unknown = before.workspaces.filter(value => value.disposition === 'unknown');
    if (unknown.length) throw new Error(`Workspace disposition is unknown; refusing migration: ${unknown.map(value => value.path).join(', ')}`);
    for (const workspace of before.workspaces.filter(value => value.disposition === 'terminal')) {
      if (!workspace.repo) throw new Error(`Terminal workspace has no repository in its manifest: ${workspace.path}`);
    }
    if (before.workspaces.some(value => value.disposition === 'terminal') && !options.cleanupTerminalWorkspaces) {
      throw new Error('Terminal workspace residue requires Git-aware cleanup before migration');
    }
    await ensureEmptyDestination(runtimeHome);

    const removedTerminalWorkspaces: string[] = [];
    const cleanupErrors: string[] = [];
    const communication = before.communication;
    if (!communication) throw new Error('Legacy communication.db is missing');
    if (communication.integrity !== 'ok') throw new Error(`Legacy communication.db integrity check failed: ${communication.integrity}`);
    if (!communication.meta.schema_version || !communication.meta.file_queue_import_v1) {
      throw new Error('Legacy communication.db has not completed the file queue import; refusing to omit legacy queue data');
    }
    await checkpointCommunicationDatabase(source.communicationDb);
    for (const entry of await entries(source.memory)) {
      if (entry.isFile() && entry.name.endsWith('.db')) await checkpointSqliteDatabase(join(source.memory, entry.name), `memory database ${entry.name}`);
    }

    const sourceFingerprint = await runtimeSourceFingerprint(legacyHome, [
      source.communicationDb, `${source.communicationDb}-wal`,
      source.memory, source.state, source.outbox, source.repos, source.runs, source.snapshots,
    ]);
    const stagingRoot = `${runtimeHome}.migration-${randomUUID()}`;
    const archivedLegacyRoot = `${source.root}.migrated-${randomUUID()}`;
    const journalPath = `${stagingRoot}.journal.json`;
    const destination = patchpawPaths(stagingRoot);
    let promoted = false;
    try {
      await writeCutoverJournal(journalPath, {
        version: 1, runtimeHome, legacyRoot: source.root, stagingRoot,
        archivedLegacyRoot, state: 'prepared',
      });
      await mkdir(destination.home, { recursive: true, mode: 0o700 });
      for (const path of [destination.data, destination.memory, destination.state, destination.outbox,
        destination.repos, destination.workspaces, destination.runs, destination.snapshots,
        destination.logs, destination.cache, destination.tmp, destination.locks]) {
        await mkdir(path, { recursive: true, mode: 0o700 });
      }
      await copyMemoryDatabases(source.memory, destination.memory);
      await copyDirectoryContents(source.state, destination.state);
      if (await exists(source.outbox)) await copyDirectoryContents(source.outbox, destination.outbox);
      await copyDirectoryContents(source.repos, destination.repos);
      await copyDirectoryContents(source.runs, destination.runs);
      await copyDirectoryContents(source.snapshots, destination.snapshots);
      await copySqliteDatabase(source.communicationDb, destination.communicationDb);
      await checkpointCommunicationDatabase(source.communicationDb);
      for (const entry of await entries(source.memory)) {
        if (entry.isFile() && entry.name.endsWith('.db')) await checkpointSqliteDatabase(join(source.memory, entry.name), `memory database ${entry.name}`);
      }
      await assertNoLegacyRuntimeProcesses(source.root);
      const terminal = before.workspaces.filter(value => value.disposition === 'terminal');
      const quarantine = terminal.length ? await quarantineTerminalWorkspaces(source.root, terminal) : undefined;
      try {
        if (quarantine) await pruneStagedTerminalWorktrees(stagingRoot, terminal);
      } finally {
        if (quarantine) await restoreQuarantinedWorkspaces(quarantine.quarantineRoot, quarantine.moved);
      }
      const afterFingerprint = await runtimeSourceFingerprint(legacyHome, [
        source.communicationDb, `${source.communicationDb}-wal`,
        source.memory, source.state, source.outbox, source.repos, source.runs, source.snapshots,
      ]);
      if (afterFingerprint !== sourceFingerprint) {
        throw new Error(`Legacy runtime changed during migration; refusing to publish partial evidence: ${JSON.stringify(fingerprintDiff(sourceFingerprint, afterFingerprint))}`);
      }
      await assertNoLegacyRuntimeProcesses(source.root);
      if (await exists(archivedLegacyRoot)) throw new Error(`Legacy migration archive already exists: ${archivedLegacyRoot}`);
      await rename(source.root, archivedLegacyRoot);
      await assertNoLegacyRuntimeProcesses(source.root);
      await assertNoLegacyRuntimeProcesses(archivedLegacyRoot);
      if (await exists(source.root)) throw new Error(`Legacy runtime path was recreated during cutover: ${source.root}`);
      await writeCutoverJournal(journalPath, {
        version: 1, runtimeHome, legacyRoot: source.root, stagingRoot,
        archivedLegacyRoot, state: 'source_archived',
      });
      await rename(destination.home, runtimeHome);
      promoted = true;
      await writeCutoverJournal(journalPath, {
        version: 1, runtimeHome, legacyRoot: source.root, stagingRoot,
        archivedLegacyRoot, state: 'published',
      }).catch(error => cleanupErrors.push(`cutover journal: ${(error as Error).message}`));
      for (const workspace of before.workspaces.filter(value => value.disposition === 'terminal')) {
        const archivedWorkspace = join(archivedLegacyRoot, relative(source.root, workspace.path));
        try {
          await disposeWorkspacePath(archivedLegacyRoot, workspace.repo!, archivedWorkspace);
          removedTerminalWorkspaces.push(workspace.path);
        } catch (error) {
          cleanupErrors.push(`${workspace.path}: ${(error as Error).message}`);
        }
      }
      await unlink(journalPath).catch(error => cleanupErrors.push(`cutover journal cleanup: ${(error as Error).message}`));

      let pgMigration: SqliteToPgMigrationReport | undefined;
      if (options.pool || options.databaseUrl || process.env.DATABASE_URL?.trim()) {
        pgMigration = await migrateSqliteToPg({
          runtimeHome,
          databaseUrl: options.databaseUrl,
          pool: options.pool,
          archiveLegacyDbs: true,
        });
      }

      return {
        before,
        legacyArchivedRoot: archivedLegacyRoot,
        removedTerminalWorkspaces,
        cleanupErrors,
        after: await runtimeCounts(runtimeHome),
        ...(pgMigration ? { pgMigration } : {}),
      };
    } finally {
      if (!promoted) {
        await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
        if (await exists(archivedLegacyRoot)) {
          if (await exists(source.root)) throw new Error(`Cannot restore legacy runtime path after failed migration: ${source.root}`);
          await rename(archivedLegacyRoot, source.root);
        }
        await unlink(journalPath).catch(() => undefined);
      }
    }
  }));
  return migrate();
}
