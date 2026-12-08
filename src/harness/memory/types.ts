export type MemoryScopeType = 'repo' | 'pr' | 'user';
export type MemoryAuthorityTier = 'manual' | 'explicit_declaration' | 'auto_extracted';
export type MemoryItemStatus = 'active' | 'deleted';

export const MEMORY_AUTHORITY_RANK: Record<MemoryAuthorityTier, number> = {
  manual: 3,
  explicit_declaration: 2,
  auto_extracted: 1,
};

export type PrMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface PrThreadState {
  threadId: string;
  repoNormalized: string;
  prNumber: number;
  generation: number;
  historyVersion: number;
  summaryText: string | null;
  summaryThroughSeq: number | null;
  updatedAt: string;
}

export interface PrMessageRecord {
  id: string;
  threadId: string;
  generation: number;
  runId: string;
  commitSeq: number;
  turnIndex: number;
  stepIndex: number;
  role: PrMessageRole;
  contentJson: unknown;
  contentChars: number;
  tokenEstimate: number;
  createdAt: string;
}

export interface SessionPendingMessage {
  id?: string;
  turnIndex: number;
  stepIndex: number;
  role: PrMessageRole;
  contentJson: unknown;
  contentChars?: number;
  tokenEstimate?: number;
  createdAt?: string;
}

export interface PrMemorySnapshot {
  thread: PrThreadState;
  messages: PrMessageRecord[];
}

export type MemoryOutboxJobType =
  | 'compact_pr_thread'
  | 'consolidate_explicit_memory'
  | 'consolidate_post_merge';

export type MemoryOutboxStatus = 'pending' | 'processing' | 'completed' | 'failed';

export interface NewMemoryOutboxJob {
  jobType: MemoryOutboxJobType;
  threadId?: string | null;
  scopeType?: MemoryScopeType | null;
  scopeKey?: string | null;
  generation?: number | null;
  payload: Record<string, unknown>;
}

export interface MemoryOutboxJob {
  id: string;
  jobType: MemoryOutboxJobType;
  threadId: string | null;
  scopeType: MemoryScopeType | null;
  scopeKey: string | null;
  generation: number | null;
  payload: Record<string, unknown>;
  status: MemoryOutboxStatus;
  attempts: number;
  availableAt: string;
  lockedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CommitPrMessagesInput {
  threadId: string;
  repoNormalized: string;
  prNumber: number;
  runId: string;
  baseGeneration: number;
  baseHistoryVersion: number;
  messages: SessionPendingMessage[];
  enqueueOutboxJobs?: NewMemoryOutboxJob[];
}

export type CommitPrMessagesResult =
  | {
      committed: true;
      generation: number;
      commitSeq: number;
      newHistoryVersion: number;
      messageCount: number;
    }
  | {
      committed: false;
      reason: 'empty' | 'generation_mismatch';
    };

export interface MemoryItem {
  id: string;
  scopeType: MemoryScopeType;
  scopeKey: string;
  generation: number;
  factKey: string;
  kind: string;
  authorityTier: MemoryAuthorityTier;
  sourceActorId: string | null;
  sourceRunId: string | null;
  content: string;
  keywords: string[];
  embedding: number[] | null;
  status: MemoryItemStatus;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertMemoryItemInput {
  scopeType: MemoryScopeType;
  scopeKey: string;
  generation?: number;
  factKey: string;
  kind: string;
  authorityTier: MemoryAuthorityTier;
  sourceActorId?: string | null;
  sourceRunId?: string | null;
  content: string;
  keywords?: string[];
  embedding?: number[] | null;
}

export interface UpsertMemoryItemResult {
  item: MemoryItem;
  resolution: 'inserted' | 'updated' | 'skipped_lower_authority';
}

export interface MemoryRecallQuery {
  repoNormalized: string;
  threadId: string;
  actorId?: string | null;
  queryText: string;
  queryEmbedding?: number[] | null;
  limit?: number;
}

export interface RecalledMemoryItem extends MemoryItem {
  score: number;
  matchSource: 'hybrid' | 'keyword' | 'recent';
}

export interface HardDeletePrMemoryResult {
  deletedThreads: number;
  deletedMessages: number;
  deletedMemories: number;
  deletedJobs: number;
}

export interface PrMemoryStore {
  loadSnapshot(input: {
    threadId: string;
    repoNormalized: string;
    prNumber: number;
    limit?: number;
    afterSeq?: number | null;
  }): Promise<PrMemorySnapshot>;

  commitSession(input: CommitPrMessagesInput): Promise<CommitPrMessagesResult>;

  updateCompactionSummary(input: {
    threadId: string;
    generation: number;
    summaryText: string;
    summaryThroughSeq: number;
  }): Promise<boolean>;

  hardDeletePrMemory(threadId: string): Promise<HardDeletePrMemoryResult>;

  upsertMemoryItem(input: UpsertMemoryItemInput): Promise<UpsertMemoryItemResult>;

  listMemoryItems(filter: {
    scopeType?: MemoryScopeType;
    scopeKey?: string;
    status?: MemoryItemStatus | 'all';
    limit?: number;
  }): Promise<MemoryItem[]>;

  softDeleteMemoryItem(id: string): Promise<boolean>;

  recallMemories(query: MemoryRecallQuery): Promise<RecalledMemoryItem[]>;

  enqueueOutboxJob(job: NewMemoryOutboxJob): Promise<MemoryOutboxJob>;

  claimNextOutboxJob(now?: Date): Promise<MemoryOutboxJob | null>;

  completeOutboxJob(id: string): Promise<void>;

  failOutboxJob(id: string, error: string, retryDelayMs?: number): Promise<void>;

  close(): Promise<void>;
}

export function estimateTokenCount(chars: number): number {
  return Math.max(1, Math.ceil(chars / 4));
}

export function extractKeywords(text: string, maxKeywords = 16): string[] {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_\u4e00-\u9fff.-]+/i)
    .map(token => token.trim())
    .filter(token => token.length >= 2);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    unique.push(token);
    if (unique.length >= maxKeywords) break;
  }
  return unique;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
