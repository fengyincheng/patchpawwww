import { randomUUID } from 'node:crypto';
import {
  MEMORY_AUTHORITY_RANK,
  estimateTokenCount,
  extractKeywords,
  type CommitPrMessagesInput,
  type CommitPrMessagesResult,
  type HardDeletePrMemoryResult,
  type MemoryAuthorityTier,
  type MemoryItem,
  type MemoryItemStatus,
  type MemoryOutboxJob,
  type MemoryOutboxJobType,
  type MemoryOutboxStatus,
  type MemoryRecallQuery,
  type MemoryScopeType,
  type NewMemoryOutboxJob,
  type PrMemorySnapshot,
  type PrMemoryStore,
  type PrMessageRecord,
  type PrMessageRole,
  type PrThreadState,
  type RecalledMemoryItem,
  type UpsertMemoryItemInput,
  type UpsertMemoryItemResult,
} from './types.ts';

export const PGVECTOR_DIMENSIONS = 1536;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validUuidOrRandom(value?: string): string {
  return value && UUID_RE.test(value) ? value : randomUUID();
}

export interface PgQueryResultLike {
  rows: Record<string, unknown>[];
  rowCount?: number | null;
}

export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<PgQueryResultLike>;
  release(): void;
}

export interface PgPoolLike {
  query(text: string, values?: unknown[]): Promise<PgQueryResultLike>;
  connect(): Promise<PgClientLike>;
  end?: () => Promise<void>;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

function toNum(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseVector(value: unknown): number[] | null {
  if (Array.isArray(value)) {
    const nums = value.map(Number);
    return nums.every(Number.isFinite) ? nums : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const nums = inner.split(',').map(part => Number(part.trim()));
    return nums.every(Number.isFinite) ? nums : null;
  }
  return null;
}

function formatPgVector(embedding: number[] | null | undefined): string | null {
  if (!Array.isArray(embedding) || embedding.length !== PGVECTOR_DIMENSIONS) return null;
  if (!embedding.every(v => typeof v === 'number' && Number.isFinite(v))) return null;
  return `[${embedding.join(',')}]`;
}

function mapThreadRow(row: Record<string, unknown>): PrThreadState {
  const through = toNum(row.summary_through_seq, 0);
  return {
    threadId: String(row.thread_id),
    repoNormalized: String(row.repo_normalized).toLowerCase(),
    prNumber: toNum(row.pr_number, 0),
    generation: toNum(row.generation, 1),
    historyVersion: toNum(row.history_version, 0),
    summaryText: row.summary_text === null || row.summary_text === undefined ? null : String(row.summary_text),
    summaryThroughSeq: through > 0 ? through : null,
    updatedAt: toIso(row.updated_at),
  };
}

function mapMessageRow(row: Record<string, unknown>): PrMessageRecord {
  const rawRole = String(row.role);
  const role: PrMessageRole =
    rawRole === 'system' || rawRole === 'user' || rawRole === 'assistant' || rawRole === 'tool'
      ? rawRole
      : 'assistant';
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    generation: toNum(row.generation, 1),
    runId: String(row.run_id),
    commitSeq: toNum(row.commit_seq, 0),
    turnIndex: toNum(row.turn_index, 0),
    stepIndex: toNum(row.step_index, 0),
    role,
    contentJson: row.content_json,
    contentChars: toNum(row.content_chars, 0),
    tokenEstimate: toNum(row.token_estimate, 1),
    createdAt: toIso(row.created_at),
  };
}

function mapMemoryItemRow(row: Record<string, unknown>): MemoryItem {
  const keywords = Array.isArray(row.keywords) ? row.keywords.map(String) : [];
  return {
    id: String(row.id),
    scopeType: String(row.scope_type) as MemoryScopeType,
    scopeKey: String(row.scope_key),
    generation: toNum(row.generation, 1),
    factKey: String(row.fact_key),
    kind: String(row.kind),
    authorityTier: String(row.authority_tier) as MemoryAuthorityTier,
    sourceActorId: row.source_actor_id == null ? null : String(row.source_actor_id),
    sourceRunId: row.source_run_id == null ? null : String(row.source_run_id),
    content: String(row.content),
    keywords,
    embedding: parseVector(row.embedding),
    status: String(row.status) as MemoryItemStatus,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapJobStatus(raw: string): MemoryOutboxStatus {
  if (raw === 'running') return 'processing';
  if (raw === 'completed' || raw === 'failed') return raw;
  return 'pending';
}

function mapOutboxJobRow(row: Record<string, unknown>): MemoryOutboxJob {
  const payload = row.payload_json && typeof row.payload_json === 'object' && !Array.isArray(row.payload_json)
    ? (row.payload_json as Record<string, unknown>)
    : {};
  const lastErr = row.last_error_json && typeof row.last_error_json === 'object' && !Array.isArray(row.last_error_json)
    ? String((row.last_error_json as { message?: unknown }).message ?? JSON.stringify(row.last_error_json))
    : row.last_error_json == null
      ? null
      : String(row.last_error_json);
  const scopeType = payload.scope_type === 'repo' || payload.scope_type === 'pr' || payload.scope_type === 'user'
    ? payload.scope_type
    : null;
  const scopeKey = typeof payload.scope_key === 'string'
    ? payload.scope_key
    : row.repo_normalized
      ? String(row.repo_normalized)
      : row.thread_id
        ? String(row.thread_id)
        : null;
  return {
    id: String(row.id),
    jobType: String(row.job_type) as MemoryOutboxJobType,
    threadId: row.thread_id == null ? null : String(row.thread_id),
    scopeType,
    scopeKey,
    generation: row.generation == null ? null : toNum(row.generation, 1),
    payload,
    status: mapJobStatus(String(row.status)),
    attempts: toNum(row.attempt_count, 0),
    availableAt: toIso(row.next_attempt_at),
    lockedAt: row.locked_until_at == null ? null : toIso(row.locked_until_at),
    lastError: lastErr,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export class PostgresPrMemoryStore implements PrMemoryStore {
  private poolPromise: Promise<PgPoolLike> | undefined;

  constructor(private readonly poolOrResolver: PgPoolLike | (() => Promise<PgPoolLike>)) {}

  private async getPool(): Promise<PgPoolLike> {
    if (typeof this.poolOrResolver === 'function') {
      this.poolPromise ??= this.poolOrResolver();
      return this.poolPromise;
    }
    return this.poolOrResolver;
  }

  private async withTransaction<T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    const pool = await this.getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async loadSnapshot(input: {
    threadId: string;
    repoNormalized: string;
    prNumber: number;
    limit?: number;
    afterSeq?: number | null;
  }): Promise<PrMemorySnapshot> {
    const pool = await this.getPool();
    const threadRes = await pool.query(
      `SELECT thread_id, repo_normalized, pr_number, generation, history_version, summary_text, summary_through_seq, updated_at
       FROM pr_threads
       WHERE thread_id = $1`,
      [input.threadId],
    );
    const thread: PrThreadState = threadRes.rows[0]
      ? mapThreadRow(threadRes.rows[0])
      : {
          threadId: input.threadId,
          repoNormalized: input.repoNormalized.toLowerCase(),
          prNumber: input.prNumber,
          generation: 1,
          historyVersion: 0,
          summaryText: null,
          summaryThroughSeq: null,
          updatedAt: new Date().toISOString(),
        };

    const afterSeq = input.afterSeq ?? 0;
    const limit = input.limit && input.limit > 0 ? input.limit : null;
    const msgSql = limit
      ? `SELECT * FROM (
           SELECT id, thread_id, generation, run_id, commit_seq, turn_index, step_index, role, content_json, content_chars, token_estimate, created_at
           FROM pr_messages
           WHERE thread_id = $1 AND generation = $2 AND commit_seq <= $3 AND commit_seq > $4
           ORDER BY commit_seq DESC, turn_index DESC, step_index DESC
           LIMIT $5
         ) sub
         ORDER BY commit_seq ASC, turn_index ASC, step_index ASC`
      : `SELECT id, thread_id, generation, run_id, commit_seq, turn_index, step_index, role, content_json, content_chars, token_estimate, created_at
         FROM pr_messages
         WHERE thread_id = $1 AND generation = $2 AND commit_seq <= $3 AND commit_seq > $4
         ORDER BY commit_seq ASC, turn_index ASC, step_index ASC`;
    const msgArgs = limit
      ? [input.threadId, thread.generation, thread.historyVersion, afterSeq, limit]
      : [input.threadId, thread.generation, thread.historyVersion, afterSeq];
    const msgRes = await pool.query(msgSql, msgArgs);

    return {
      thread,
      messages: msgRes.rows.map(mapMessageRow),
    };
  }

  async commitSession(input: CommitPrMessagesInput): Promise<CommitPrMessagesResult> {
    if (input.messages.length === 0) {
      return { committed: false, reason: 'empty' };
    }
    const repoNormalized = input.repoNormalized.toLowerCase();
    const prNumber = Math.max(1, input.prNumber);

    return this.withTransaction(async client => {
      await client.query(
        `INSERT INTO pr_threads (thread_id, repo_normalized, pr_number, generation, history_version, summary_through_seq, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 0, 0, NOW(), NOW())
         ON CONFLICT (thread_id) DO NOTHING`,
        [input.threadId, repoNormalized, prNumber, Math.max(1, input.baseGeneration)],
      );

      const lockRes = await client.query(
        `SELECT thread_id, repo_normalized, pr_number, generation, history_version, summary_text, summary_through_seq, updated_at
         FROM pr_threads
         WHERE thread_id = $1
         FOR UPDATE`,
        [input.threadId],
      );
      const threadRow = lockRes.rows[0];
      if (!threadRow) {
        return { committed: false, reason: 'generation_mismatch' };
      }
      const currentGen = toNum(threadRow.generation, 1);
      if (currentGen !== input.baseGeneration) {
        return { committed: false, reason: 'generation_mismatch' };
      }

      const currentVersion = toNum(threadRow.history_version, 0);
      const firstCommitSeq = currentVersion + 1;
      const newHistoryVersion = currentVersion + input.messages.length;

      for (let i = 0; i < input.messages.length; i++) {
        const msg = input.messages[i]!;
        const serialized = JSON.stringify(msg.contentJson) ?? '';
        const contentChars = msg.contentChars ?? serialized.length;
        const tokenEstimate = msg.tokenEstimate ?? estimateTokenCount(contentChars);
        const commitSeq = firstCommitSeq + i;
        await client.query(
          `INSERT INTO pr_messages (
             id, thread_id, generation, run_id, commit_seq, turn_index, step_index, role, content_json, content_chars, token_estimate, created_at
           ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, COALESCE($12::timestamptz, NOW()))`,
          [
            validUuidOrRandom(msg.id),
            input.threadId,
            currentGen,
            input.runId,
            commitSeq,
            msg.turnIndex,
            msg.stepIndex,
            msg.role,
            serialized,
            contentChars,
            tokenEstimate,
            msg.createdAt ?? null,
          ],
        );
      }

      await client.query(
        `UPDATE pr_threads
         SET history_version = $2, updated_at = NOW()
         WHERE thread_id = $1`,
        [input.threadId, newHistoryVersion],
      );

      for (const job of input.enqueueOutboxJobs ?? []) {
        await this.insertOutboxJobWithClient(client, job, repoNormalized, prNumber);
      }

      return {
        committed: true,
        generation: currentGen,
        commitSeq: firstCommitSeq,
        newHistoryVersion,
        messageCount: input.messages.length,
      };
    });
  }

  async updateCompactionSummary(input: {
    threadId: string;
    generation: number;
    summaryText: string;
    summaryThroughSeq: number;
  }): Promise<boolean> {
    const pool = await this.getPool();
    const res = await pool.query(
      `UPDATE pr_threads
       SET summary_text = $3, summary_through_seq = $4, updated_at = NOW()
       WHERE thread_id = $1 AND generation = $2 AND summary_through_seq < $4`,
      [input.threadId, input.generation, input.summaryText, input.summaryThroughSeq],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async hardDeletePrMemory(threadId: string): Promise<HardDeletePrMemoryResult> {
    return this.withTransaction(async client => {
      const msgRes = await client.query('DELETE FROM pr_messages WHERE thread_id = $1', [threadId]);
      await client.query('DELETE FROM pr_runs WHERE thread_id = $1', [threadId]);
      const memRes = await client.query(
        `DELETE FROM memory_items WHERE scope_type = 'pr' AND scope_key = $1`,
        [threadId],
      );
      const jobRes = await client.query('DELETE FROM memory_jobs WHERE thread_id = $1', [threadId]);
      const threadRes = await client.query('DELETE FROM pr_threads WHERE thread_id = $1', [threadId]);

      return {
        deletedThreads: threadRes.rowCount ?? 0,
        deletedMessages: msgRes.rowCount ?? 0,
        deletedMemories: memRes.rowCount ?? 0,
        deletedJobs: jobRes.rowCount ?? 0,
      };
    });
  }

  async upsertMemoryItem(input: UpsertMemoryItemInput): Promise<UpsertMemoryItemResult> {
    const generation = input.generation ?? 1;
    const scopeKey = input.scopeType === 'repo' ? input.scopeKey.toLowerCase() : input.scopeKey;
    const keywords = input.keywords?.length
      ? [...new Set(input.keywords.map(k => k.toLowerCase()))]
      : extractKeywords(input.content);
    const vectorLiteral = formatPgVector(input.embedding);

    return this.withTransaction(async client => {
      const existingRes = await client.query(
        `SELECT id, scope_type, scope_key, generation, fact_key, kind, authority_tier, source_actor_id, source_run_id, content, keywords, embedding::text AS embedding, status, created_at, updated_at
         FROM memory_items
         WHERE scope_type = $1 AND scope_key = $2 AND generation = $3 AND fact_key = $4 AND status = 'active'
         FOR UPDATE`,
        [input.scopeType, scopeKey, generation, input.factKey],
      );

      const existingRow = existingRes.rows[0];
      if (existingRow) {
        const existing = mapMemoryItemRow(existingRow);
        if (MEMORY_AUTHORITY_RANK[existing.authorityTier] > MEMORY_AUTHORITY_RANK[input.authorityTier]) {
          return { item: existing, resolution: 'skipped_lower_authority' };
        }
        const updateRes = await client.query(
          `UPDATE memory_items
           SET kind = $2,
               authority_tier = $3,
               source_actor_id = COALESCE($4, source_actor_id),
               source_run_id = COALESCE($5, source_run_id),
               content = $6,
               keywords = $7::text[],
               embedding = CASE WHEN $8::text IS NULL THEN embedding ELSE $8::vector END,
               updated_at = NOW()
           WHERE id = $1::uuid
           RETURNING id, scope_type, scope_key, generation, fact_key, kind, authority_tier, source_actor_id, source_run_id, content, keywords, embedding::text AS embedding, status, created_at, updated_at`,
          [
            existing.id,
            input.kind,
            input.authorityTier,
            input.sourceActorId ?? null,
            input.sourceRunId ?? null,
            input.content,
            keywords,
            vectorLiteral,
          ],
        );
        return { item: mapMemoryItemRow(updateRes.rows[0]!), resolution: 'updated' };
      }

      const insertRes = await client.query(
        `INSERT INTO memory_items (
           id, scope_type, scope_key, generation, fact_key, kind, authority_tier, source_actor_id, source_run_id, content, keywords, embedding, status, created_at, updated_at
         ) VALUES (
           $1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text[], $12::vector, 'active', NOW(), NOW()
         )
         RETURNING id, scope_type, scope_key, generation, fact_key, kind, authority_tier, source_actor_id, source_run_id, content, keywords, embedding::text AS embedding, status, created_at, updated_at`,
        [
          randomUUID(),
          input.scopeType,
          scopeKey,
          generation,
          input.factKey,
          input.kind,
          input.authorityTier,
          input.sourceActorId ?? null,
          input.sourceRunId ?? null,
          input.content,
          keywords,
          vectorLiteral,
        ],
      );
      return { item: mapMemoryItemRow(insertRes.rows[0]!), resolution: 'inserted' };
    });
  }

  async listMemoryItems(filter: {
    scopeType?: MemoryScopeType;
    scopeKey?: string;
    status?: MemoryItemStatus | 'all';
    limit?: number;
  }): Promise<MemoryItem[]> {
    const pool = await this.getPool();
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (filter.scopeType) {
      values.push(filter.scopeType);
      conditions.push(`scope_type = $${values.length}`);
    }
    if (filter.scopeKey !== undefined) {
      values.push(filter.scopeType === 'repo' ? filter.scopeKey.toLowerCase() : filter.scopeKey);
      conditions.push(`scope_key = $${values.length}`);
    }
    const status = filter.status ?? 'active';
    if (status !== 'all') {
      values.push(status);
      conditions.push(`status = $${values.length}`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limitClause = filter.limit && filter.limit > 0 ? `LIMIT $${values.push(filter.limit)}` : '';
    const res = await pool.query(
      `SELECT id, scope_type, scope_key, generation, fact_key, kind, authority_tier, source_actor_id, source_run_id, content, keywords, embedding::text AS embedding, status, created_at, updated_at
       FROM memory_items
       ${whereClause}
       ORDER BY updated_at DESC
       ${limitClause}`,
      values,
    );
    return res.rows.map(mapMemoryItemRow);
  }

  async softDeleteMemoryItem(id: string): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    const pool = await this.getPool();
    const res = await pool.query(
      `UPDATE memory_items SET status = 'deleted', updated_at = NOW() WHERE id = $1::uuid AND status = 'active'`,
      [id],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async recallMemories(query: MemoryRecallQuery): Promise<RecalledMemoryItem[]> {
    const pool = await this.getPool();
    const repoKey = query.repoNormalized.toLowerCase();
    const limit = query.limit ?? 8;
    const queryKeywords = extractKeywords(query.queryText, 24);
    const vectorLiteral = formatPgVector(query.queryEmbedding);
    const userScopeComposite = query.actorId ? `${repoKey}:${query.actorId}` : null;

    if (vectorLiteral) {
      const res = await pool.query(
        `WITH scoped AS (
           SELECT id, scope_type, scope_key, generation, fact_key, kind, authority_tier, source_actor_id, source_run_id, content, keywords, embedding::text AS embedding_text, embedding, status, created_at, updated_at
           FROM memory_items
           WHERE status = 'active'
             AND (
               (scope_type = 'repo' AND scope_key = $1)
               OR (scope_type = 'pr' AND scope_key = $2)
               OR (scope_type = 'user' AND ($3::text IS NOT NULL AND (scope_key = $3 OR scope_key = $4)))
             )
         )
         SELECT id, scope_type, scope_key, generation, fact_key, kind, authority_tier, source_actor_id, source_run_id, content, keywords, embedding_text AS embedding, status, created_at, updated_at,
                (
                  CASE WHEN embedding IS NOT NULL THEN 0.55 * GREATEST(0, 1 - (embedding <=> $5::vector)) ELSE 0 END
                  + 0.30 * LEAST(1.0, COALESCE(CARDINALITY(ARRAY(SELECT UNNEST(keywords) INTERSECT SELECT UNNEST($6::text[]))), 0)::float / GREATEST(1, LEAST(6, CARDINALITY($6::text[]))))
                  + 0.15 * (1.0 / (1.0 + GREATEST(0, EXTRACT(EPOCH FROM (NOW() - updated_at)) / 3600.0) / 168.0))
                  + CASE authority_tier WHEN 'manual' THEN 0.15 WHEN 'explicit_declaration' THEN 0.10 ELSE 0.05 END
                ) AS recall_score,
                CASE WHEN embedding IS NOT NULL THEN 'hybrid'
                     WHEN CARDINALITY(ARRAY(SELECT UNNEST(keywords) INTERSECT SELECT UNNEST($6::text[]))) > 0 THEN 'keyword'
                     ELSE 'recent' END AS match_source
         FROM scoped
         ORDER BY recall_score DESC, updated_at DESC
         LIMIT $7`,
        [repoKey, query.threadId, query.actorId ?? null, userScopeComposite, vectorLiteral, queryKeywords, limit],
      );
      return res.rows.map(row => ({
        ...mapMemoryItemRow(row),
        score: toNum(row.recall_score, 0),
        matchSource: String(row.match_source) as RecalledMemoryItem['matchSource'],
      }));
    }

    // Automatic fallback to pure keyword + recency when Embedding provider is unconfigured.
    const res = await pool.query(
      `WITH scoped AS (
         SELECT id, scope_type, scope_key, generation, fact_key, kind, authority_tier, source_actor_id, source_run_id, content, keywords, embedding::text AS embedding, status, created_at, updated_at
         FROM memory_items
         WHERE status = 'active'
           AND (
             (scope_type = 'repo' AND scope_key = $1)
             OR (scope_type = 'pr' AND scope_key = $2)
             OR (scope_type = 'user' AND ($3::text IS NOT NULL AND (scope_key = $3 OR scope_key = $4)))
           )
       )
       SELECT *,
              (
                0.65 * LEAST(1.0, COALESCE(CARDINALITY(ARRAY(SELECT UNNEST(keywords) INTERSECT SELECT UNNEST($5::text[]))), 0)::float / GREATEST(1, LEAST(6, CARDINALITY($5::text[]))))
                + 0.35 * (1.0 / (1.0 + GREATEST(0, EXTRACT(EPOCH FROM (NOW() - updated_at)) / 3600.0) / 168.0))
                + CASE authority_tier WHEN 'manual' THEN 0.15 WHEN 'explicit_declaration' THEN 0.10 ELSE 0.05 END
              ) AS recall_score,
              CASE WHEN CARDINALITY(ARRAY(SELECT UNNEST(keywords) INTERSECT SELECT UNNEST($5::text[]))) > 0 THEN 'keyword'
                   ELSE 'recent' END AS match_source
       FROM scoped
       ORDER BY recall_score DESC, updated_at DESC
       LIMIT $6`,
      [repoKey, query.threadId, query.actorId ?? null, userScopeComposite, queryKeywords, limit],
    );
    return res.rows.map(row => ({
      ...mapMemoryItemRow(row),
      score: toNum(row.recall_score, 0),
      matchSource: String(row.match_source) as RecalledMemoryItem['matchSource'],
    }));
  }

  private async insertOutboxJobWithClient(
    client: Pick<PgPoolLike, 'query'>,
    job: NewMemoryOutboxJob,
    repoFallback?: string | null,
    prNumberFallback?: number | null,
  ): Promise<MemoryOutboxJob> {
    const repoNormalized = typeof job.payload.repo_normalized === 'string'
      ? job.payload.repo_normalized.toLowerCase()
      : repoFallback ?? null;
    const prNumber = typeof job.payload.pr_number === 'number'
      ? job.payload.pr_number
      : prNumberFallback ?? null;
    const runId = typeof job.payload.run_id === 'string' ? job.payload.run_id : null;
    const enrichedPayload = {
      ...job.payload,
      ...(job.scopeType ? { scope_type: job.scopeType } : {}),
      ...(job.scopeKey ? { scope_key: job.scopeKey } : {}),
    };
    const res = await client.query(
      `INSERT INTO memory_jobs (
         id, job_type, thread_id, repo_normalized, pr_number, generation, run_id, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at
       ) VALUES (
         $1::uuid, $2, $3, $4, $5, $6, $7, $8::jsonb, 'pending', 0, NOW(), NOW(), NOW()
       )
       RETURNING *`,
      [
        randomUUID(),
        job.jobType,
        job.threadId ?? null,
        repoNormalized,
        prNumber,
        job.generation ?? null,
        runId,
        JSON.stringify(enrichedPayload),
      ],
    );
    return mapOutboxJobRow(res.rows[0]!);
  }

  async enqueueOutboxJob(job: NewMemoryOutboxJob): Promise<MemoryOutboxJob> {
    const pool = await this.getPool();
    return this.insertOutboxJobWithClient(pool, job);
  }

  async claimNextOutboxJob(now = new Date()): Promise<MemoryOutboxJob | null> {
    const pool = await this.getPool();
    const res = await pool.query(
      `WITH candidate AS (
         SELECT id
         FROM memory_jobs
         WHERE (status = 'pending' AND next_attempt_at <= $1::timestamptz)
            OR (status = 'running' AND locked_until_at IS NOT NULL AND locked_until_at < $1::timestamptz)
         ORDER BY next_attempt_at ASC, created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE memory_jobs j
       SET status = 'running',
           attempt_count = j.attempt_count + 1,
           locked_until_at = $1::timestamptz + interval '60 seconds',
           updated_at = $1::timestamptz
       FROM candidate
       WHERE j.id = candidate.id
       RETURNING j.*`,
      [now.toISOString()],
    );
    return res.rows[0] ? mapOutboxJobRow(res.rows[0]) : null;
  }

  async completeOutboxJob(id: string): Promise<void> {
    if (!UUID_RE.test(id)) return;
    const pool = await this.getPool();
    await pool.query(
      `UPDATE memory_jobs
       SET status = 'completed', locked_until_at = NULL, updated_at = NOW()
       WHERE id = $1::uuid`,
      [id],
    );
  }

  async failOutboxJob(id: string, error: string, retryDelayMs = 5_000): Promise<void> {
    if (!UUID_RE.test(id)) return;
    const pool = await this.getPool();
    await pool.query(
      `UPDATE memory_jobs
       SET status = CASE WHEN attempt_count >= 5 THEN 'failed' ELSE 'pending' END,
           last_error_json = $2::jsonb,
           locked_until_at = NULL,
           next_attempt_at = NOW() + ($3 * interval '1 millisecond'),
           updated_at = NOW()
       WHERE id = $1::uuid`,
      [id, JSON.stringify({ message: error.slice(0, 1000) }), Math.max(0, Math.round(retryDelayMs))],
    );
  }

  async close(): Promise<void> {}
}

export async function resolveDefaultPgPool(): Promise<PgPoolLike> {
  const poolPath = new URL('../../db/pool.ts', import.meta.url).href;
  try {
    const mod = (await import(poolPath)) as { getSharedPgPool?: () => PgPoolLike };
    if (typeof mod.getSharedPgPool === 'function') {
      return mod.getSharedPgPool();
    }
  } catch {
    // Fallback to direct `pg` Pool if src/db/pool.ts is unavailable in isolated harnesses.
  }
  const pgSpec = 'pg';
  const pgMod = (await import(pgSpec)) as {
    Pool: new (config: { connectionString?: string }) => PgPoolLike;
  };
  return new pgMod.Pool({ connectionString: process.env.DATABASE_URL });
}

export function createDefaultPostgresPrMemoryStore(): PostgresPrMemoryStore {
  return new PostgresPrMemoryStore(() => resolveDefaultPgPool());
}
