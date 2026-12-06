import { createClient } from '@libsql/client';
import { LibSQLStore } from '@mastra/libsql';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { changeRequestThreadId } from '../scm/identity.ts';
import { acquirePrLock } from '../runner/pr-lock.ts';

export type PrMemoryIsolation = 'shared_direct' | 'isolated_snapshot';

export interface PRMemory {
  root: string;
  repo: string;
  number: number;
  isolation?: PrMemoryIsolation;
}

export function prThreadId(repo: string, number: number) {
  return repo.startsWith('gitlab:') ? changeRequestThreadId('gitlab', repo.toLowerCase(), number) : `github:${repo.toLowerCase()}:pr:${number}`;
}

// Exact storage location of one PR's durable Memory database, so lifecycle code (e.g. /close)
// never duplicates the hashing scheme or touches another PR's storage.
export function prMemoryPath(root: string, repo: string, number: number) {
  return join(root, `${createHash('sha256').update(prThreadId(repo, number)).digest('hex')}.db`);
}

export function isolatedPrMemoryPath(runDirectory: string) {
  return join(runDirectory, 'memory', 'pr-memory.db');
}

async function withPrMemoryLock<T>(canonicalFile: string, work: () => Promise<T>): Promise<T> {
  const release = await acquirePrLock(`${canonicalFile}.memory`, 'exclusive', { nonblock: false, timeoutMs: 30_000 });
  try {
    return await work();
  } finally {
    await release();
  }
}

async function checkpointDatabase(file: string) {
  if (!existsSync(file)) return;
  const client = createClient({ url: pathToFileURL(file).href, timeout: 5000 });
  try {
    await client.execute('PRAGMA busy_timeout = 5000');
    await client.execute('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => {});
  } finally {
    client.close();
  }
}

async function readThreadMessageIds(file: string, threadId: string): Promise<Set<string>> {
  if (!existsSync(file)) return new Set();
  const client = createClient({ url: pathToFileURL(file).href, timeout: 5000 });
  try {
    await client.execute('PRAGMA busy_timeout = 5000');
    const result = await client.execute({
      sql: 'SELECT id FROM mastra_messages WHERE thread_id = :thread_id',
      args: { thread_id: threadId },
    }).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    return new Set(result.rows.map(row => String(row.id)));
  } finally {
    client.close();
  }
}

export interface PreparedIsolatedMemory {
  canonicalFile: string;
  isolatedFile: string;
  threadId: string;
  baselineMessageIds: Set<string>;
}

/**
 * Snapshot canonical PR memory into a run-local SQLite file so concurrent
 * read-only runs never experience SQLITE_BUSY or interleave in-flight turns.
 */
export async function prepareIsolatedPrMemory(pr: PRMemory, runDirectory: string): Promise<PreparedIsolatedMemory> {
  const canonicalFile = prMemoryPath(pr.root, pr.repo, pr.number);
  const isolatedFile = isolatedPrMemoryPath(runDirectory);
  const threadId = prThreadId(pr.repo, pr.number);
  await mkdir(dirname(canonicalFile), { recursive: true });
  await mkdir(dirname(isolatedFile), { recursive: true });
  const baselineMessageIds = await withPrMemoryLock(canonicalFile, async () => {
    if (!existsSync(canonicalFile)) return new Set<string>();
    await checkpointDatabase(canonicalFile);
    await copyFile(canonicalFile, isolatedFile);
    return readThreadMessageIds(isolatedFile, threadId);
  });
  return { canonicalFile, isolatedFile, threadId, baselineMessageIds };
}

/**
 * Atomically merge newly completed messages from a run-local isolated DB back
 * into canonical PR memory as one contiguous chronological block.
 */
export async function mergeIsolatedPrMemory(prepared: PreparedIsolatedMemory): Promise<number> {
  if (!existsSync(prepared.isolatedFile)) return 0;
  await checkpointDatabase(prepared.isolatedFile);
  const isolatedClient = createClient({ url: pathToFileURL(prepared.isolatedFile).href, timeout: 5000 });
  let threadRow: Record<string, unknown> | undefined;
  let newMessages: Array<{
    id: string;
    thread_id: string;
    content: string;
    role: string;
    type: string;
    createdAt: string;
    resourceId: string | null;
  }> = [];
  try {
    await isolatedClient.execute('PRAGMA busy_timeout = 5000');
    const threadRes = await isolatedClient.execute({
      sql: 'SELECT id, resourceId, title, metadata, createdAt, updatedAt FROM mastra_threads WHERE id = :id',
      args: { id: prepared.threadId },
    }).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    threadRow = threadRes.rows[0] as Record<string, unknown> | undefined;

    const msgRes = await isolatedClient.execute({
      sql: 'SELECT id, thread_id, content, role, type, createdAt, resourceId FROM mastra_messages WHERE thread_id = :thread_id ORDER BY createdAt ASC, rowid ASC',
      args: { thread_id: prepared.threadId },
    }).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    newMessages = msgRes.rows
      .filter(row => !prepared.baselineMessageIds.has(String(row.id)))
      .map(row => ({
        id: String(row.id),
        thread_id: String(row.thread_id),
        content: String(row.content),
        role: String(row.role),
        type: String(row.type),
        createdAt: String(row.createdAt),
        resourceId: row.resourceId === null || row.resourceId === undefined ? null : String(row.resourceId),
      }));
  } finally {
    isolatedClient.close();
  }

  if (newMessages.length === 0) return 0;

  return withPrMemoryLock(prepared.canonicalFile, async () => {
    await mkdir(dirname(prepared.canonicalFile), { recursive: true });
    if (!existsSync(prepared.canonicalFile)) {
      await copyFile(prepared.isolatedFile, prepared.canonicalFile);
      return newMessages.length;
    }

    const canonicalClient = createClient({ url: pathToFileURL(prepared.canonicalFile).href, timeout: 5000 });
    try {
      await canonicalClient.execute('PRAGMA busy_timeout = 5000');
      const maxRes = await canonicalClient.execute({
        sql: 'SELECT MAX(createdAt) AS max_created_at FROM mastra_messages WHERE thread_id = :thread_id',
        args: { thread_id: prepared.threadId },
      }).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
      const rawMax = maxRes.rows[0]?.max_created_at;
      let cursorMs = typeof rawMax === 'string' && Number.isFinite(Date.parse(rawMax)) ? Date.parse(rawMax) : 0;

      const shiftedMessages = newMessages.map(msg => {
        const parsedMs = Date.parse(msg.createdAt);
        const targetMs = Number.isFinite(parsedMs) ? Math.max(parsedMs, cursorMs + 1) : cursorMs + 1;
        cursorMs = targetMs;
        return { ...msg, createdAt: new Date(targetMs).toISOString() };
      });
      const lastUpdatedAt = shiftedMessages[shiftedMessages.length - 1]!.createdAt;

      const tx = await canonicalClient.transaction('write');
      try {
        if (threadRow) {
          await tx.execute({
            sql: `INSERT INTO mastra_threads(id, resourceId, title, metadata, createdAt, updatedAt)
                  VALUES (:id, :resource_id, :title, :metadata, :created_at, :updated_at)
                  ON CONFLICT(id) DO UPDATE SET updatedAt = MAX(mastra_threads.updatedAt, excluded.updatedAt)`,
            args: {
              id: String(threadRow.id),
              resource_id: String(threadRow.resourceId ?? prepared.threadId),
              title: String(threadRow.title ?? prepared.threadId),
              metadata: threadRow.metadata === null || threadRow.metadata === undefined ? null : String(threadRow.metadata),
              created_at: String(threadRow.createdAt ?? lastUpdatedAt),
              updated_at: lastUpdatedAt,
            },
          });
        }
        for (const msg of shiftedMessages) {
          await tx.execute({
            sql: `INSERT OR IGNORE INTO mastra_messages(id, thread_id, content, role, type, createdAt, resourceId)
                  VALUES (:id, :thread_id, :content, :role, :type, :created_at, :resource_id)`,
            args: {
              id: msg.id,
              thread_id: msg.thread_id,
              content: msg.content,
              role: msg.role,
              type: msg.type,
              created_at: msg.createdAt,
              resource_id: msg.resourceId,
            },
          });
        }
        await tx.commit();
      } catch (error) {
        await tx.rollback().catch(() => {});
        throw error;
      }
      await canonicalClient.execute('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => {});
      return shiftedMessages.length;
    } finally {
      canonicalClient.close();
    }
  });
}

export function taskMemory(pr: PRMemory | undefined, runId: string, directory: string) {
  const thread = pr ? prThreadId(pr.repo, pr.number) : `run:${runId}`;
  const root = pr?.root ?? join(directory, 'memory');
  mkdirSync(root, { recursive: true });
  const isolated = pr?.isolation === 'isolated_snapshot';
  const file = !pr
    ? join(root, `${createHash('sha256').update(thread).digest('hex')}.db`)
    : isolated
      ? isolatedPrMemoryPath(directory)
      : prMemoryPath(root, pr.repo, pr.number);
  if (isolated) mkdirSync(dirname(file), { recursive: true });
  return {
    state: { thread, resource: thread },
    storage: new LibSQLStore({ id: 'pr-memory', url: pathToFileURL(file).href }),
    isolated,
    file,
  };
}
