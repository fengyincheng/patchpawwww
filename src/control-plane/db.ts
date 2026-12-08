import { resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { patchpawPaths } from '../config/paths.ts';
import {
  executeNamedQuery,
  getSharedPgPool,
  hasConfiguredDatabaseUrl,
  isSharedPgPool,
  isTestRuntime,
  type PatchPawDatabase,
  type PgQueryResult,
  type PgRow,
} from '../db/pool.ts';
import {
  ensurePgSchema,
  PG_CONTROL_PLANE_MIGRATION_VERSION,
  PG_CONTROL_PLANE_SCHEMA_VERSION,
} from '../db/bootstrap.ts';
import { schema } from '../db/schema.ts';
import type { ControlPlaneDataPort } from './data-port.ts';
import { PgControlPlaneDataPort } from './pg-data.ts';
import {
  cloneInMemoryControlPlaneState,
  createInMemoryControlPlaneState,
  InMemoryControlPlaneDataPort,
  type InMemoryControlPlaneState,
} from './in-memory.ts';

export type DbArgs = Record<string, string | number | boolean | null>;

export interface ControlPlaneExecutor {
  execute(sql: string, args?: DbArgs): Promise<PgQueryResult>;
}

export function rowValue(row: PgRow, key: string) {
  return row[key] as string | number | bigint | boolean | Date | null | undefined;
}

export function textValue(row: PgRow, key: string, fallback = '') {
  const value = rowValue(row, key);
  if (value === null || value === undefined) return fallback;
  return value instanceof Date ? value.toISOString() : String(value);
}

export function numberValue(row: PgRow, key: string, fallback = 0) {
  const value = rowValue(row, key);
  return value === null || value === undefined ? fallback : Number(value);
}

export function booleanValue(row: PgRow, key: string) {
  const value = rowValue(row, key);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value) === 1;
  if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true' || value === 't';
  return false;
}

export function jsonValue<T>(row: PgRow, key: string, fallback: T): T {
  const value = rowValue(row, key);
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'string') return JSON.parse(value) as T;
  return value as T;
}

export function optionalNumberValue(row: PgRow, key: string) {
  const value = rowValue(row, key);
  return value === null || value === undefined ? null : Number(value);
}

export function isoNow() {
  return new Date().toISOString();
}

interface InMemoryRegistryEntry {
  state: InMemoryControlPlaneState;
  txChain: Promise<void>;
}

const inMemoryRegistry = new Map<string, InMemoryRegistryEntry>();

function getOrCreateInMemoryEntry(root: string): InMemoryRegistryEntry {
  const key = resolve(root);
  let entry = inMemoryRegistry.get(key);
  if (!entry) {
    entry = { state: createInMemoryControlPlaneState(), txChain: Promise.resolve() };
    entry.state.meta.set('schema_version', PG_CONTROL_PLANE_SCHEMA_VERSION);
    entry.state.meta.set('migration_version', String(PG_CONTROL_PLANE_MIGRATION_VERSION));
    inMemoryRegistry.set(key, entry);
  }
  return entry;
}

export function clearInMemoryControlPlaneRegistry(root?: string) {
  if (root) inMemoryRegistry.delete(resolve(root));
  else inMemoryRegistry.clear();
}

export class ControlPlaneTransaction implements ControlPlaneExecutor {
  readonly data: ControlPlaneDataPort;
  readonly drizzle?: PatchPawDatabase;

  constructor(
    private readonly backend:
      | { kind: 'pg'; client: PoolClient; drizzle: PatchPawDatabase; data: PgControlPlaneDataPort }
      | { kind: 'memory'; port: InMemoryControlPlaneDataPort },
  ) {
    if (backend.kind === 'pg') {
      this.data = backend.data;
      this.drizzle = backend.drizzle;
    } else {
      this.data = backend.port;
    }
  }

  async execute(sql: string, args: DbArgs = {}): Promise<PgQueryResult> {
    if (this.backend.kind === 'pg') {
      return executeNamedQuery(this.backend.client, sql, args);
    }
    return this.backend.port.executeTestSql(sql, args);
  }
}

export class ControlPlaneDb implements ControlPlaneExecutor {
  readonly path: string;
  readonly isPg: boolean;
  readonly pool?: Pool;
  readonly drizzle?: PatchPawDatabase;
  readonly data: ControlPlaneDataPort;
  private readonly memoryEntry?: InMemoryRegistryEntry;

  constructor(
    readonly root: string,
    backend:
      | { kind: 'pg'; pool: Pool; ownsPool?: boolean }
      | { kind: 'memory'; entry: InMemoryRegistryEntry },
  ) {
    this.path = patchpawPaths(root).controlPlaneDb;
    if (backend.kind === 'pg') {
      this.isPg = true;
      this.pool = backend.pool;
      this.ownsPool = backend.ownsPool ?? false;
      this.drizzle = drizzle(backend.pool, { schema });
      this.data = new PgControlPlaneDataPort(this.drizzle);
    } else {
      this.isPg = false;
      this.memoryEntry = backend.entry;
      const port = new InMemoryControlPlaneDataPort(backend.entry.state);
      // Keep data getter reading latest entry.state when transactions commit
      this.data = new Proxy(port, {
        get(target, prop, receiver) {
          target.state = backend.entry.state;
          return Reflect.get(target, prop, receiver);
        },
      });
    }
  }

  private readonly ownsPool: boolean = false;

  async execute(sql: string, args: DbArgs = {}): Promise<PgQueryResult> {
    if (this.isPg && this.pool) {
      return executeNamedQuery(this.pool, sql, args);
    }
    const port = new InMemoryControlPlaneDataPort(this.memoryEntry!.state);
    return port.executeTestSql(sql, args);
  }

  async getMeta(key: string) {
    return this.data.getMeta(key);
  }

  async setMeta(key: string, value: string, executor?: ControlPlaneExecutor | ControlPlaneTransaction) {
    if (executor && 'data' in executor) {
      await executor.data.setMeta(key, value);
      return;
    }
    await this.data.setMeta(key, value);
  }

  async transaction<T>(work: (transaction: ControlPlaneTransaction) => Promise<T>, mode: 'read' | 'write' = 'write'): Promise<T> {
    if (this.isPg && this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query(mode === 'read' ? 'BEGIN READ ONLY' : 'BEGIN');
        const txDrizzle = drizzle(client, { schema });
        const tx = new ControlPlaneTransaction({
          kind: 'pg',
          client,
          drizzle: txDrizzle,
          data: new PgControlPlaneDataPort(txDrizzle),
        });
        try {
          const result = await work(tx);
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      } finally {
        client.release();
      }
    }

    const entry = this.memoryEntry!;
    let releaseLock!: () => void;
    const prev = entry.txChain;
    entry.txChain = new Promise<void>(resolve => { releaseLock = resolve; });
    await prev;
    try {
      const snapshot = cloneInMemoryControlPlaneState(entry.state);
      const port = new InMemoryControlPlaneDataPort(snapshot);
      const tx = new ControlPlaneTransaction({ kind: 'memory', port });
      const result = await work(tx);
      entry.state = port.state;
      return result;
    } finally {
      releaseLock();
    }
  }

  async readTransaction<T>(work: (transaction: ControlPlaneTransaction) => Promise<T>) {
    return this.transaction(work, 'read');
  }

  close() {
    if (this.isPg && this.pool && this.ownsPool && !isSharedPgPool(this.pool)) {
      void this.pool.end().catch(() => undefined);
    }
  }
}

function shouldUseInMemoryPort(): boolean {
  return isTestRuntime() && !hasConfiguredDatabaseUrl();
}

export function openInMemoryControlPlaneDb(root = '/in-memory'): ControlPlaneDb {
  return new ControlPlaneDb(root, { kind: 'memory', entry: getOrCreateInMemoryEntry(root) });
}

/** Converge schema/migrations before a worker acquires the runtime shared lock. */
export async function prepareControlPlaneDb(root: string, connectionString?: string) {
  if (!connectionString && shouldUseInMemoryPort()) {
    getOrCreateInMemoryEntry(root);
    return;
  }
  const pool = getSharedPgPool(connectionString);
  await ensurePgSchema(pool);
}

/**
 * Open a schema that was already prepared.
 */
export async function openPreparedControlPlaneDb(root: string, connectionString?: string): Promise<ControlPlaneDb> {
  if (!connectionString && shouldUseInMemoryPort()) {
    const entry = inMemoryRegistry.get(resolve(root));
    if (!entry) {
      throw new Error(`Control-plane schema is not prepared for in-memory root: ${root}`);
    }
    return new ControlPlaneDb(root, { kind: 'memory', entry });
  }
  const pool = getSharedPgPool(connectionString);
  const res = await pool.query(
    `SELECT key, value FROM control_plane_meta WHERE key IN ('schema_version', 'migration_version')`,
  );
  const versions = new Map((res.rows as Array<{ key: string; value: string }>).map(row => [String(row.key), String(row.value)]));
  if (
    versions.get('schema_version') !== PG_CONTROL_PLANE_SCHEMA_VERSION ||
    versions.get('migration_version') !== String(PG_CONTROL_PLANE_MIGRATION_VERSION)
  ) {
    throw new Error(
      `Control-plane schema is not prepared; expected schema ${PG_CONTROL_PLANE_SCHEMA_VERSION}, migration ${PG_CONTROL_PLANE_MIGRATION_VERSION}`,
    );
  }
  return new ControlPlaneDb(root, { kind: 'pg', pool });
}

/** Open the PostgreSQL control plane and converge schema idempotently. */
export async function openControlPlaneDb(root: string, connectionString?: string): Promise<ControlPlaneDb> {
  if (!connectionString && shouldUseInMemoryPort()) {
    return openInMemoryControlPlaneDb(root);
  }
  const pool = getSharedPgPool(connectionString);
  await ensurePgSchema(pool);
  return new ControlPlaneDb(root, { kind: 'pg', pool });
}

export const openControlPlaneStore = openControlPlaneDb;

export function closeControlPlaneDb(db: ControlPlaneDb) {
  db.close();
}
