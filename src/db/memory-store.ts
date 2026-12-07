import { randomUUID } from 'node:crypto';
import type { ControlPlaneDb } from '../control-plane/db.ts';
import { ControlPlaneError, isDbConstraint, notFound } from '../control-plane/errors.ts';
import { changeRequestThreadId } from '../scm/identity.ts';

export const MEMORY_SCOPE_TYPES = ['repo', 'pr', 'user'] as const;
export type MemoryScopeType = typeof MEMORY_SCOPE_TYPES[number];

export const MEMORY_AUTHORITY_TIERS = ['manual', 'explicit_declaration', 'auto_extracted'] as const;
export type MemoryAuthorityTier = typeof MEMORY_AUTHORITY_TIERS[number];

export const MEMORY_ITEM_STATUSES = ['active', 'deleted'] as const;
export type MemoryItemStatus = typeof MEMORY_ITEM_STATUSES[number];

export const MEMORY_JOB_STATUSES = ['pending', 'running', 'completed', 'failed', 'cancelled'] as const;
export type MemoryJobStatus = typeof MEMORY_JOB_STATUSES[number];

export const AUTHORITY_TIER_RANK: Record<MemoryAuthorityTier, number> = {
  manual: 3,
  explicit_declaration: 2,
  auto_extracted: 1,
};

export interface PrThreadRecord {
  threadId: string;
  repoNormalized: string;
  prNumber: number;
  generation: number;
  historyVersion: number;
  summaryText: string | null;
  summaryThroughSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface PrRunRecord {
  runId: string;
  threadId: string;
  repoNormalized: string;
  prNumber: number;
  generation: number;
  baseHistoryVersion: number;
  taskType: string;
  isolationMode: 'shared_direct' | 'isolated_snapshot';
  actorId: string | null;
  status: string;
  hasCompletedTurn: boolean;
  startedAt: string;
  completedAt: string | null;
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
  role: string;
  contentJson: unknown;
  contentChars: number;
  tokenEstimate: number;
  createdAt: string;
}

export interface MemoryItemRecord {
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

export interface MemoryJobRecord {
  id: string;
  jobType: string;
  dedupeKey: string | null;
  threadId: string | null;
  repoNormalized: string | null;
  prNumber: number | null;
  generation: number | null;
  runId: string | null;
  payloadJson: Record<string, unknown>;
  status: MemoryJobStatus;
  attemptCount: number;
  nextAttemptAt: string;
  lockedUntilAt: string | null;
  lastErrorJson: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export function repoMemoryScopeKey(repoFullNameOrStorageKey: string): string {
  return repoFullNameOrStorageKey.trim().toLowerCase();
}

export function prThreadIdFor(repo: string, prNumber: number): string {
  return repo.startsWith('gitlab:')
    ? changeRequestThreadId('gitlab', repo.toLowerCase(), prNumber)
    : `github:${repo.toLowerCase()}:pr:${prNumber}`;
}

function normalizeKeywords(keywords: string[] | undefined): string[] {
  if (!keywords) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const kw of keywords) {
    const trimmed = String(kw).trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function normalizeFactKey(raw?: string): string {
  const trimmed = raw?.trim();
  if (trimmed) return trimmed;
  return `manual:${randomUUID().slice(0, 12)}`;
}

export async function listMemoryItems(
  db: ControlPlaneDb,
  filter: { scopeType: MemoryScopeType; scopeKey: string; status?: 'active' | 'deleted' | 'all'; generation?: number },
): Promise<MemoryItemRecord[]> {
  return db.data.listMemoryItems({
    scopeType: filter.scopeType,
    scopeKey: filter.scopeKey.trim().toLowerCase(),
    status: filter.status ?? 'active',
    generation: filter.generation,
  });
}

export async function getMemoryItem(db: ControlPlaneDb, id: string): Promise<MemoryItemRecord | undefined> {
  return db.data.getMemoryItem(id);
}

export async function upsertMemoryItem(
  db: ControlPlaneDb,
  input: {
    scopeType: MemoryScopeType;
    scopeKey: string;
    generation?: number;
    factKey?: string;
    kind?: string;
    authorityTier: MemoryAuthorityTier;
    sourceActorId?: string | null;
    sourceRunId?: string | null;
    content: string;
    keywords?: string[];
    embedding?: number[] | null;
  },
): Promise<{ item: MemoryItemRecord; applied: boolean; reason?: 'lower_authority' }> {
  const content = input.content.trim();
  if (!content) {
    throw new ControlPlaneError('invalid_configuration', 'Memory content must not be empty.', 'content');
  }
  const scopeKey = input.scopeKey.trim().toLowerCase();
  const generation = input.generation ?? 1;
  const factKey = normalizeFactKey(input.factKey);
  const kind = input.kind?.trim() || 'fact';
  const keywords = normalizeKeywords(input.keywords);
  const now = new Date().toISOString();

  return db.transaction(async tx => {
    const existing = await tx.data.findActiveMemoryByFactKey(input.scopeType, scopeKey, generation, factKey);
    if (existing) {
      if (AUTHORITY_TIER_RANK[input.authorityTier] < AUTHORITY_TIER_RANK[existing.authorityTier]) {
        return { item: existing, applied: false, reason: 'lower_authority' as const };
      }
      const updated = await tx.data.updateMemoryItem(
        existing.id,
        {
          kind,
          authorityTier: input.authorityTier,
          sourceActorId: input.sourceActorId === undefined ? existing.sourceActorId : input.sourceActorId,
          sourceRunId: input.sourceRunId === undefined ? existing.sourceRunId : input.sourceRunId,
          content,
          keywords,
          ...(input.embedding !== undefined ? { embedding: input.embedding } : {}),
        },
        now,
      );
      return { item: updated!, applied: true };
    }
    const created: MemoryItemRecord = {
      id: randomUUID(),
      scopeType: input.scopeType,
      scopeKey,
      generation,
      factKey,
      kind,
      authorityTier: input.authorityTier,
      sourceActorId: input.sourceActorId ?? null,
      sourceRunId: input.sourceRunId ?? null,
      content,
      keywords,
      embedding: input.embedding ?? null,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    await tx.data.insertMemoryItem(created);
    return { item: created, applied: true };
  });
}

export async function createManualMemoryItem(
  db: ControlPlaneDb,
  input: {
    scopeType: MemoryScopeType;
    scopeKey: string;
    generation?: number;
    factKey?: string;
    kind?: string;
    content: string;
    keywords?: string[];
    sourceActorId?: string | null;
    sourceRunId?: string | null;
  },
): Promise<MemoryItemRecord> {
  const res = await upsertMemoryItem(db, {
    ...input,
    authorityTier: 'manual',
  });
  return res.item;
}

export async function updateMemoryItem(
  db: ControlPlaneDb,
  id: string,
  patch: {
    factKey?: string;
    kind?: string;
    content?: string;
    keywords?: string[];
    status?: MemoryItemStatus;
    embedding?: number[] | null;
  },
  expectedScope?: { scopeType: MemoryScopeType; scopeKey: string },
): Promise<MemoryItemRecord> {
  const existing = await db.data.getMemoryItem(id);
  if (
    !existing ||
    (expectedScope &&
      (existing.scopeType !== expectedScope.scopeType ||
        existing.scopeKey !== expectedScope.scopeKey.trim().toLowerCase()))
  ) {
    notFound('Memory item', id);
  }
  const nextPatch: {
    factKey?: string;
    kind?: string;
    content?: string;
    keywords?: string[];
    status?: MemoryItemStatus;
    embedding?: number[] | null;
  } = {};
  if (patch.factKey !== undefined) {
    const factKey = patch.factKey.trim();
    if (!factKey) throw new ControlPlaneError('invalid_configuration', 'fact_key cannot be empty.', 'fact_key');
    nextPatch.factKey = factKey;
  }
  if (patch.kind !== undefined) {
    nextPatch.kind = patch.kind.trim() || 'fact';
  }
  if (patch.content !== undefined) {
    const content = patch.content.trim();
    if (!content) throw new ControlPlaneError('invalid_configuration', 'content cannot be empty.', 'content');
    nextPatch.content = content;
  }
  if (patch.keywords !== undefined) {
    nextPatch.keywords = normalizeKeywords(patch.keywords);
  }
  if (patch.status !== undefined) {
    if (!MEMORY_ITEM_STATUSES.includes(patch.status)) {
      throw new ControlPlaneError('invalid_configuration', `Unsupported memory status: ${patch.status}`, 'status');
    }
    nextPatch.status = patch.status;
  }
  if (patch.embedding !== undefined) {
    nextPatch.embedding = patch.embedding;
  }
  try {
    const updated = await db.data.updateMemoryItem(id, nextPatch, new Date().toISOString());
    if (!updated) notFound('Memory item', id);
    return updated;
  } catch (error) {
    if (isDbConstraint(error)) {
      throw new ControlPlaneError('slug_conflict', 'An active memory item with this fact_key already exists.', 'fact_key');
    }
    throw error;
  }
}

export async function deleteMemoryItem(
  db: ControlPlaneDb,
  id: string,
  options: { hard?: boolean; expectedScope?: { scopeType: MemoryScopeType; scopeKey: string } } = {},
): Promise<boolean> {
  const existing = await db.data.getMemoryItem(id);
  if (
    !existing ||
    (options.expectedScope &&
      (existing.scopeType !== options.expectedScope.scopeType ||
        existing.scopeKey !== options.expectedScope.scopeKey.trim().toLowerCase()))
  ) {
    notFound('Memory item', id);
  }
  if (options.hard) {
    return db.data.deleteMemoryItem(id);
  }
  await db.data.updateMemoryItem(id, { status: 'deleted' }, new Date().toISOString());
  return true;
}
