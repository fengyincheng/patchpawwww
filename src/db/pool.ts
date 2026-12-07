import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { requireDatabaseUrl } from '../config/env.ts';
import { schema } from './schema.ts';

export type PatchPawDatabase = NodePgDatabase<typeof schema>;

export interface PgRow {
  [key: string]: unknown;
}

export interface PgQueryResult {
  rows: PgRow[];
  rowsAffected: number;
}

export type PgQueryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

const sharedPools = new Map<string, Pool>();

export function isTestRuntime(): boolean {
  if (process.env.NODE_ENV === 'production') {
    return false;
  }
  return process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test');
}

export function hasConfiguredDatabaseUrl(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function resolveDatabaseUrl(override?: string): string {
  return requireDatabaseUrl(override ?? process.env.DATABASE_URL);
}

export function createPgPool(connectionString?: string, options: Omit<PoolConfig, 'connectionString'> = {}): Pool {
  const url = resolveDatabaseUrl(connectionString);
  return new Pool({
    connectionString: url,
    max: options.max ?? 20,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    allowExitOnIdle: options.allowExitOnIdle ?? true,
    ...options,
  });
}

export function getSharedPgPool(connectionString?: string): Pool {
  const url = resolveDatabaseUrl(connectionString);
  let pool = sharedPools.get(url);
  if (!pool) {
    pool = createPgPool(url);
    sharedPools.set(url, pool);
  }
  return pool;
}

export function createDrizzle(poolOrUrl?: Pool | string): PatchPawDatabase {
  const pool = typeof poolOrUrl === 'string' || poolOrUrl === undefined
    ? getSharedPgPool(poolOrUrl)
    : poolOrUrl;
  return drizzle(pool, { schema });
}

export function isSharedPgPool(pool: Pool): boolean {
  for (const candidate of sharedPools.values()) {
    if (candidate === pool) return true;
  }
  return false;
}

export async function closeAllPgPools(): Promise<void> {
  const pools = [...sharedPools.values()];
  sharedPools.clear();
  await Promise.all(pools.map(pool => pool.end().catch(() => undefined)));
}

/**
 * Compile SQL containing `:named` placeholders into PostgreSQL `$1, $2, ...`
 * positional parameters while preserving `::type` casts and `'quoted'` strings.
 */
export function compileNamedSql(sqlText: string, args: Record<string, unknown> = {}): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const paramIndex = new Map<string, number>();
  let out = '';
  let i = 0;

  while (i < sqlText.length) {
    const ch = sqlText[i]!;

    // Single-quoted SQL string literal (handles escaped '')
    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < sqlText.length) {
        const cur = sqlText[i]!;
        out += cur;
        i += 1;
        if (cur === "'") {
          if (sqlText[i] === "'") {
            out += sqlText[i]!;
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < sqlText.length) {
        const cur = sqlText[i]!;
        out += cur;
        i += 1;
        if (cur === '"') {
          if (sqlText[i] === '"') {
            out += sqlText[i]!;
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // PostgreSQL type cast `::type`
    if (ch === ':' && sqlText[i + 1] === ':') {
      out += '::';
      i += 2;
      continue;
    }

    // Named placeholder `:name`
    if (ch === ':' && i + 1 < sqlText.length && /[A-Za-z_]/.test(sqlText[i + 1]!)) {
      let end = i + 2;
      while (end < sqlText.length && /[A-Za-z0-9_]/.test(sqlText[end]!)) {
        end += 1;
      }
      const name = sqlText.slice(i + 1, end);
      let index = paramIndex.get(name);
      if (index === undefined) {
        values.push(args[name] ?? null);
        index = values.length;
        paramIndex.set(name, index);
      }
      out += `$${index}`;
      i = end;
      continue;
    }

    out += ch;
    i += 1;
  }

  return { text: out, values };
}

export async function executeNamedQuery(
  queryable: PgQueryable,
  sqlText: string,
  args: Record<string, unknown> = {},
): Promise<PgQueryResult> {
  const { text, values } = compileNamedSql(sqlText, args);
  const result = await queryable.query(text, values);
  return {
    rows: result.rows as PgRow[],
    rowsAffected: result.rowCount ?? 0,
  };
}
