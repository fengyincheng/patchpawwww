import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { changeRequestThreadId } from '../scm/identity.ts';
import { contextPolicy } from './context/policy.ts';
import {
  extractExplicitMemoryDeclarations,
  isActorEligibleForRepoMemoryWrite,
  shouldScheduleCompaction,
} from './memory/compaction.ts';
import { createEmbeddingClient, type EmbeddingClient, type EmbeddingProviderConfig } from './memory/embedding.ts';
import { InMemoryPrMemoryStore } from './memory/in-memory-store.ts';
import { createDefaultPostgresPrMemoryStore } from './memory/postgres-store.ts';
import { ToolResultProjector } from './memory/projector.ts';
import {
  estimateTokenCount,
  type CommitPrMessagesResult,
  type NewMemoryOutboxJob,
  type PrMemorySnapshot,
  type PrMemoryStore,
  type PrMessageRole,
  type RecalledMemoryItem,
  type SessionPendingMessage,
} from './memory/types.ts';

export type PrMemoryIsolation = 'shared_direct' | 'isolated_snapshot';

export interface PRMemory {
  root: string;
  repo: string;
  number: number;
  isolation?: PrMemoryIsolation;
  store?: PrMemoryStore;
  actorId?: string | null;
  actorTier?: string | null;
  embeddingConfig?: EmbeddingProviderConfig | null;
}

export function prThreadId(repo: string, number: number): string {
  return repo.startsWith('gitlab:')
    ? changeRequestThreadId('gitlab', repo.toLowerCase(), number)
    : `github:${repo.toLowerCase()}:pr:${number}`;
}

/**
 * Legacy SQLite database path retained solely for /close residue cleanup and
 * one-shot legacy migration parity.
 */
export function prMemoryPath(root: string, repo: string, number: number): string {
  return join(root, `${createHash('sha256').update(prThreadId(repo, number)).digest('hex')}.db`);
}

const inMemoryStoresByRoot = new Map<string, InMemoryPrMemoryStore>();
let postgresStoreResolver: (() => PrMemoryStore) | undefined;
let defaultPostgresStore: PrMemoryStore | undefined;

export function registerPostgresPrMemoryStore(resolver: () => PrMemoryStore): void {
  postgresStoreResolver = resolver;
}

function getDefaultPostgresStore(): PrMemoryStore {
  if (postgresStoreResolver) return postgresStoreResolver();
  defaultPostgresStore ??= createDefaultPostgresPrMemoryStore();
  return defaultPostgresStore;
}

export function isTestRuntime(): boolean {
  return (
    Boolean(process.env.NODE_TEST_CONTEXT)
    || process.env.NODE_ENV === 'test'
    || process.execArgv.includes('--test')
    || process.argv.includes('--test')
    || Boolean((globalThis as { __PATCHPAW_TEST__?: boolean }).__PATCHPAW_TEST__)
  );
}

export function getInMemoryPrMemoryStore(root = 'default'): InMemoryPrMemoryStore {
  const key = resolve(root);
  let store = inMemoryStoresByRoot.get(key);
  if (!store) {
    store = new InMemoryPrMemoryStore();
    inMemoryStoresByRoot.set(key, store);
  }
  return store;
}

export function clearInMemoryPrMemoryStores(): void {
  inMemoryStoresByRoot.clear();
}

export function resolvePrMemoryStore(options?: {
  root?: string;
  store?: PrMemoryStore;
}): PrMemoryStore {
  if (options?.store) return options.store;
  if (process.env.DATABASE_URL?.trim()) {
    return getDefaultPostgresStore();
  }
  if (isTestRuntime()) {
    return getInMemoryPrMemoryStore(options?.root);
  }
  throw new Error('DATABASE_URL is required in non-test runtime for PR memory storage.');
}

export interface PreparedPrMemorySession {
  store: PrMemoryStore;
  threadId: string;
  repoNormalized: string;
  prNumber: number;
  isolation: PrMemoryIsolation;
  snapshot: PrMemorySnapshot;
  recalledMemories: RecalledMemoryItem[];
  embeddingClient: EmbeddingClient;
  actorId: string | null;
  actorTier: string | null;
}

export async function preparePrMemorySession(
  pr: PRMemory,
  queryText: string,
): Promise<PreparedPrMemorySession> {
  const threadId = prThreadId(pr.repo, pr.number);
  const repoNormalized = pr.repo.toLowerCase();
  const store = resolvePrMemoryStore({ root: pr.root, store: pr.store });
  const snapshot = await store.loadSnapshot({
    threadId,
    repoNormalized,
    prNumber: pr.number,
    limit: contextPolicy.lastMessages,
  });

  const embeddingClient = createEmbeddingClient(pr.embeddingConfig);
  const queryEmbedding = queryText.trim() && embeddingClient.isConfigured()
    ? await embeddingClient.embed(queryText)
    : null;

  const recalledMemories = queryText.trim()
    ? await store.recallMemories({
        repoNormalized,
        threadId,
        actorId: pr.actorId ?? null,
        queryText,
        queryEmbedding,
        limit: 8,
      })
    : [];

  return {
    store,
    threadId,
    repoNormalized,
    prNumber: pr.number,
    isolation: pr.isolation ?? 'shared_direct',
    snapshot,
    recalledMemories,
    embeddingClient,
    actorId: pr.actorId ?? null,
    actorTier: pr.actorTier ?? null,
  };
}

export interface SessionMessageEntry {
  turnIndex: number;
  stepIndex: number;
  message: MastraDBMessage;
}

function normalizeMessageRole(role: MastraDBMessage['role']): PrMessageRole {
  if (role === 'user' || role === 'assistant' || role === 'system') return role;
  return 'assistant';
}

function extractUserTexts(entries: readonly SessionMessageEntry[]): string[] {
  const texts: string[] = [];
  for (const entry of entries) {
    if (entry.message.role !== 'user') continue;
    for (const part of entry.message.content?.parts ?? []) {
      if (part && typeof part === 'object' && part.type === 'text' && 'text' in part && typeof part.text === 'string') {
        texts.push(part.text);
      }
    }
  }
  return texts;
}

export async function commitPrMemorySession(input: {
  prepared: PreparedPrMemorySession;
  runId: string;
  entries: readonly SessionMessageEntry[];
  projector?: ToolResultProjector;
}): Promise<CommitPrMessagesResult> {
  const { prepared, runId, entries } = input;
  if (entries.length === 0) {
    return { committed: false, reason: 'empty' };
  }

  const projector = input.projector ?? new ToolResultProjector();
  const pendingMessages: SessionPendingMessage[] = entries.map(entry => {
    // Collapse oversized tool outputs before persistence so pr_messages never stores MB-scale raw tool results.
    const projected = projector.projectGenericMessage(
      entry.message as unknown as Record<string, unknown>,
      { runId },
    );
    const persistedMessage = projected.message as unknown as MastraDBMessage;
    const serialized = JSON.stringify(persistedMessage) ?? '';
    const contentChars = serialized.length;
    return {
      id: persistedMessage.id,
      turnIndex: entry.turnIndex,
      stepIndex: entry.stepIndex,
      role: normalizeMessageRole(persistedMessage.role),
      contentJson: persistedMessage,
      contentChars,
      tokenEstimate: estimateTokenCount(contentChars),
      createdAt: persistedMessage.createdAt instanceof Date
        ? persistedMessage.createdAt.toISOString()
        : new Date(persistedMessage.createdAt ?? Date.now()).toISOString(),
    };
  });

  const enqueueOutboxJobs: NewMemoryOutboxJob[] = [];

  // Schedule async compaction when uncompacted message/token thresholds are exceeded.
  const simulatedAll = [
    ...prepared.snapshot.messages,
    ...pendingMessages.map((m, idx) => ({
      id: m.id ?? `pending-${idx}`,
      threadId: prepared.threadId,
      generation: prepared.snapshot.thread.generation,
      runId,
      commitSeq: prepared.snapshot.thread.historyVersion + 1,
      turnIndex: m.turnIndex,
      stepIndex: m.stepIndex,
      role: m.role,
      contentJson: m.contentJson,
      contentChars: m.contentChars ?? 0,
      tokenEstimate: m.tokenEstimate ?? 1,
      createdAt: m.createdAt ?? new Date().toISOString(),
    })),
  ];
  if (shouldScheduleCompaction(simulatedAll, prepared.snapshot.thread.summaryThroughSeq)) {
    enqueueOutboxJobs.push({
      jobType: 'compact_pr_thread',
      threadId: prepared.threadId,
      scopeType: 'pr',
      scopeKey: prepared.threadId,
      generation: prepared.snapshot.thread.generation,
      payload: {
        thread_id: prepared.threadId,
        repo_normalized: prepared.repoNormalized,
        pr_number: prepared.prNumber,
        generation: prepared.snapshot.thread.generation,
      },
    });
  }

  // Schedule Tier-2 explicit "请记住" REPO consolidation only when actor is lv2-eligible.
  if (isActorEligibleForRepoMemoryWrite(prepared.actorTier)) {
    const userText = extractUserTexts(entries).join('\n');
    const explicit = extractExplicitMemoryDeclarations(userText);
    if (explicit.length > 0) {
      enqueueOutboxJobs.push({
        jobType: 'consolidate_explicit_memory',
        threadId: prepared.threadId,
        scopeType: 'repo',
        scopeKey: prepared.repoNormalized,
        generation: 1,
        payload: {
          thread_id: prepared.threadId,
          repo_normalized: prepared.repoNormalized,
          pr_number: prepared.prNumber,
          actor_id: prepared.actorId,
          actor_tier: prepared.actorTier,
          run_id: runId,
          text: userText,
        },
      });
    }
  }

  return prepared.store.commitSession({
    threadId: prepared.threadId,
    repoNormalized: prepared.repoNormalized,
    prNumber: prepared.prNumber,
    runId,
    baseGeneration: prepared.snapshot.thread.generation,
    baseHistoryVersion: prepared.snapshot.thread.historyVersion,
    messages: pendingMessages,
    enqueueOutboxJobs,
  });
}
