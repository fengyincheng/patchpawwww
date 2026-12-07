import { randomUUID } from 'node:crypto';
import {
  MEMORY_AUTHORITY_RANK,
  cosineSimilarity,
  estimateTokenCount,
  extractKeywords,
  type CommitPrMessagesInput,
  type CommitPrMessagesResult,
  type HardDeletePrMemoryResult,
  type MemoryItem,
  type MemoryItemStatus,
  type MemoryOutboxJob,
  type MemoryRecallQuery,
  type MemoryScopeType,
  type NewMemoryOutboxJob,
  type PrMemorySnapshot,
  type PrMemoryStore,
  type PrMessageRecord,
  type PrThreadState,
  type RecalledMemoryItem,
  type UpsertMemoryItemInput,
  type UpsertMemoryItemResult,
} from './types.ts';

function cloneJson<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

export class InMemoryPrMemoryStore implements PrMemoryStore {
  private threads = new Map<string, PrThreadState>();
  private messages: PrMessageRecord[] = [];
  private memories = new Map<string, MemoryItem>();
  private outbox = new Map<string, MemoryOutboxJob>();
  private threadLocks = new Map<string, Promise<void>>();

  private async withThreadLock<T>(threadId: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.threadLocks.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.threadLocks.set(threadId, previous.then(() => current, () => current));
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.threadLocks.get(threadId) === current) this.threadLocks.delete(threadId);
    }
  }

  async loadSnapshot(input: {
    threadId: string;
    repoNormalized: string;
    prNumber: number;
    limit?: number;
    afterSeq?: number | null;
  }): Promise<PrMemorySnapshot> {
    return this.withThreadLock(input.threadId, () => {
      const existing = this.threads.get(input.threadId);
      const thread: PrThreadState = existing
        ? { ...existing }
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
      const afterSeq = input.afterSeq ?? null;
      let matching = this.messages
        .filter(
          msg =>
            msg.threadId === input.threadId
            && msg.generation === thread.generation
            && msg.commitSeq <= thread.historyVersion
            && (afterSeq === null || msg.commitSeq > afterSeq),
        )
        .sort((a, b) => a.commitSeq - b.commitSeq || a.turnIndex - b.turnIndex || a.stepIndex - b.stepIndex);
      if (input.limit !== undefined && input.limit > 0 && matching.length > input.limit) {
        matching = matching.slice(-input.limit);
      }
      return {
        thread,
        messages: matching.map(msg => ({ ...msg, contentJson: cloneJson(msg.contentJson) })),
      };
    });
  }

  async commitSession(input: CommitPrMessagesInput): Promise<CommitPrMessagesResult> {
    if (input.messages.length === 0) {
      return { committed: false, reason: 'empty' };
    }
    return this.withThreadLock(input.threadId, () => {
      const now = new Date().toISOString();
      let thread = this.threads.get(input.threadId);
      if (!thread) {
        thread = {
          threadId: input.threadId,
          repoNormalized: input.repoNormalized.toLowerCase(),
          prNumber: input.prNumber,
          generation: input.baseGeneration,
          historyVersion: 0,
          summaryText: null,
          summaryThroughSeq: null,
          updatedAt: now,
        };
        this.threads.set(input.threadId, thread);
      }
      if (thread.generation !== input.baseGeneration) {
        return { committed: false, reason: 'generation_mismatch' };
      }

      const firstCommitSeq = thread.historyVersion + 1;
      const committed: PrMessageRecord[] = input.messages.map((msg, idx) => {
        const serialized = JSON.stringify(msg.contentJson) ?? '';
        const contentChars = msg.contentChars ?? serialized.length;
        const tokenEstimate = msg.tokenEstimate ?? estimateTokenCount(contentChars);
        return {
          id: msg.id ?? randomUUID(),
          threadId: input.threadId,
          generation: thread!.generation,
          runId: input.runId,
          commitSeq: firstCommitSeq + idx,
          turnIndex: msg.turnIndex,
          stepIndex: msg.stepIndex,
          role: msg.role,
          contentJson: cloneJson(msg.contentJson),
          contentChars,
          tokenEstimate,
          createdAt: msg.createdAt ?? now,
        };
      });

      this.messages.push(...committed);
      thread.historyVersion = thread.historyVersion + committed.length;
      thread.updatedAt = now;

      for (const job of input.enqueueOutboxJobs ?? []) {
        this.insertOutboxJob(job, now);
      }

      return {
        committed: true,
        generation: thread.generation,
        commitSeq: firstCommitSeq,
        newHistoryVersion: thread.historyVersion,
        messageCount: committed.length,
      };
    });
  }

  async updateCompactionSummary(input: {
    threadId: string;
    generation: number;
    summaryText: string;
    summaryThroughSeq: number;
  }): Promise<boolean> {
    return this.withThreadLock(input.threadId, () => {
      const thread = this.threads.get(input.threadId);
      if (!thread || thread.generation !== input.generation) return false;
      if (thread.summaryThroughSeq !== null && input.summaryThroughSeq <= thread.summaryThroughSeq) {
        return false;
      }
      thread.summaryText = input.summaryText;
      thread.summaryThroughSeq = input.summaryThroughSeq;
      thread.updatedAt = new Date().toISOString();
      return true;
    });
  }

  async hardDeletePrMemory(threadId: string): Promise<HardDeletePrMemoryResult> {
    return this.withThreadLock(threadId, () => {
      const deletedThreads = this.threads.delete(threadId) ? 1 : 0;
      const beforeMessages = this.messages.length;
      this.messages = this.messages.filter(msg => msg.threadId !== threadId);
      const deletedMessages = beforeMessages - this.messages.length;

      let deletedMemories = 0;
      for (const [id, item] of this.memories.entries()) {
        if (item.scopeType === 'pr' && item.scopeKey === threadId) {
          this.memories.delete(id);
          deletedMemories++;
        }
      }

      let deletedJobs = 0;
      for (const [id, job] of this.outbox.entries()) {
        if (job.threadId === threadId || (job.scopeType === 'pr' && job.scopeKey === threadId)) {
          this.outbox.delete(id);
          deletedJobs++;
        }
      }

      return { deletedThreads, deletedMessages, deletedMemories, deletedJobs };
    });
  }

  async upsertMemoryItem(input: UpsertMemoryItemInput): Promise<UpsertMemoryItemResult> {
    const now = new Date().toISOString();
    const generation = input.generation ?? 1;
    const scopeKey = input.scopeType === 'repo' ? input.scopeKey.toLowerCase() : input.scopeKey;
    const keywords = input.keywords?.length ? [...new Set(input.keywords.map(k => k.toLowerCase()))] : extractKeywords(input.content);

    for (const existing of this.memories.values()) {
      if (
        existing.status === 'active'
        && existing.scopeType === input.scopeType
        && existing.scopeKey === scopeKey
        && existing.generation === generation
        && existing.factKey === input.factKey
      ) {
        if (MEMORY_AUTHORITY_RANK[existing.authorityTier] > MEMORY_AUTHORITY_RANK[input.authorityTier]) {
          return { item: { ...existing, keywords: [...existing.keywords] }, resolution: 'skipped_lower_authority' };
        }
        existing.kind = input.kind;
        existing.authorityTier = input.authorityTier;
        existing.sourceActorId = input.sourceActorId ?? existing.sourceActorId;
        existing.sourceRunId = input.sourceRunId ?? existing.sourceRunId;
        existing.content = input.content;
        existing.keywords = keywords;
        existing.embedding = input.embedding === undefined ? existing.embedding : input.embedding ? [...input.embedding] : null;
        existing.updatedAt = now;
        return { item: { ...existing, keywords: [...existing.keywords] }, resolution: 'updated' };
      }
    }

    const item: MemoryItem = {
      id: randomUUID(),
      scopeType: input.scopeType,
      scopeKey,
      generation,
      factKey: input.factKey,
      kind: input.kind,
      authorityTier: input.authorityTier,
      sourceActorId: input.sourceActorId ?? null,
      sourceRunId: input.sourceRunId ?? null,
      content: input.content,
      keywords,
      embedding: input.embedding ? [...input.embedding] : null,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.memories.set(item.id, item);
    return { item: { ...item, keywords: [...item.keywords] }, resolution: 'inserted' };
  }

  async listMemoryItems(filter: {
    scopeType?: MemoryScopeType;
    scopeKey?: string;
    status?: MemoryItemStatus | 'all';
    limit?: number;
  }): Promise<MemoryItem[]> {
    const status = filter.status ?? 'active';
    const normalizedKey = filter.scopeKey && filter.scopeType === 'repo'
      ? filter.scopeKey.toLowerCase()
      : filter.scopeKey;
    const items = [...this.memories.values()]
      .filter(item => {
        if (filter.scopeType && item.scopeType !== filter.scopeType) return false;
        if (normalizedKey !== undefined && item.scopeKey !== normalizedKey) return false;
        if (status !== 'all' && item.status !== status) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const limited = filter.limit ? items.slice(0, filter.limit) : items;
    return limited.map(item => ({ ...item, keywords: [...item.keywords] }));
  }

  async softDeleteMemoryItem(id: string): Promise<boolean> {
    const item = this.memories.get(id);
    if (!item || item.status === 'deleted') return false;
    item.status = 'deleted';
    item.updatedAt = new Date().toISOString();
    return true;
  }

  async recallMemories(query: MemoryRecallQuery): Promise<RecalledMemoryItem[]> {
    const repoKey = query.repoNormalized.toLowerCase();
    const limit = query.limit ?? 8;
    const queryKeywords = new Set(extractKeywords(query.queryText, 24));
    const queryLower = query.queryText.toLowerCase();
    const hasVector = Array.isArray(query.queryEmbedding) && query.queryEmbedding.length > 0;

    const candidates = [...this.memories.values()].filter(item => {
      if (item.status !== 'active') return false;
      if (item.scopeType === 'repo' && item.scopeKey === repoKey) return true;
      if (item.scopeType === 'pr' && item.scopeKey === query.threadId) return true;
      if (item.scopeType === 'user' && query.actorId && (item.scopeKey === query.actorId || item.scopeKey === `${repoKey}:${query.actorId}`)) {
        return true;
      }
      return false;
    });

    const nowMs = Date.now();
    const scored: RecalledMemoryItem[] = candidates.map(item => {
      let keywordHits = 0;
      for (const kw of item.keywords) {
        if (queryKeywords.has(kw) || queryLower.includes(kw)) keywordHits++;
      }
      for (const qk of queryKeywords) {
        if (item.content.toLowerCase().includes(qk) || item.factKey.toLowerCase().includes(qk)) {
          keywordHits += 0.5;
        }
      }
      const keywordScore = Math.min(1, keywordHits / Math.max(1, Math.min(6, queryKeywords.size || 1)));
      const ageHours = Math.max(0, (nowMs - Date.parse(item.updatedAt)) / 3_600_000);
      const recencyScore = 1 / (1 + ageHours / 168); // 1-week half-decay
      const authorityBonus = MEMORY_AUTHORITY_RANK[item.authorityTier] * 0.05;

      let vectorScore = 0;
      let usedVector = false;
      if (hasVector && item.embedding && item.embedding.length === query.queryEmbedding!.length) {
        vectorScore = Math.max(0, cosineSimilarity(query.queryEmbedding!, item.embedding));
        usedVector = true;
      }

      const score = usedVector
        ? 0.55 * vectorScore + 0.30 * keywordScore + 0.15 * recencyScore + authorityBonus
        : 0.65 * keywordScore + 0.35 * recencyScore + authorityBonus;
      const matchSource: RecalledMemoryItem['matchSource'] = usedVector
        ? 'hybrid'
        : keywordHits > 0
          ? 'keyword'
          : 'recent';

      return {
        ...item,
        keywords: [...item.keywords],
        score,
        matchSource,
      };
    });

    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  private insertOutboxJob(job: NewMemoryOutboxJob, now: string): MemoryOutboxJob {
    const record: MemoryOutboxJob = {
      id: randomUUID(),
      jobType: job.jobType,
      threadId: job.threadId ?? null,
      scopeType: job.scopeType ?? null,
      scopeKey: job.scopeKey ?? null,
      generation: job.generation ?? null,
      payload: cloneJson(job.payload),
      status: 'pending',
      attempts: 0,
      availableAt: now,
      lockedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.outbox.set(record.id, record);
    return record;
  }

  async enqueueOutboxJob(job: NewMemoryOutboxJob): Promise<MemoryOutboxJob> {
    const record = this.insertOutboxJob(job, new Date().toISOString());
    return { ...record, payload: cloneJson(record.payload) };
  }

  async claimNextOutboxJob(now = new Date()): Promise<MemoryOutboxJob | null> {
    const nowIso = now.toISOString();
    const candidates = [...this.outbox.values()]
      .filter(job => job.status === 'pending' && job.availableAt <= nowIso)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const next = candidates[0];
    if (!next) return null;
    next.status = 'processing';
    next.attempts += 1;
    next.lockedAt = nowIso;
    next.updatedAt = nowIso;
    return { ...next, payload: cloneJson(next.payload) };
  }

  async completeOutboxJob(id: string): Promise<void> {
    const job = this.outbox.get(id);
    if (!job) return;
    job.status = 'completed';
    job.lockedAt = null;
    job.updatedAt = new Date().toISOString();
  }

  async failOutboxJob(id: string, error: string, retryDelayMs = 5_000): Promise<void> {
    const job = this.outbox.get(id);
    if (!job) return;
    const now = Date.now();
    job.status = job.attempts >= 5 ? 'failed' : 'pending';
    job.lastError = error.slice(0, 1000);
    job.lockedAt = null;
    job.availableAt = new Date(now + retryDelayMs).toISOString();
    job.updatedAt = new Date(now).toISOString();
  }

  async close(): Promise<void> {}
}
