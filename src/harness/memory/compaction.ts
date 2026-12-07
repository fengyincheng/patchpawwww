import { createHash } from 'node:crypto';
import type { EmbeddingClient } from './embedding.ts';
import {
  extractKeywords,
  type MemoryAuthorityTier,
  type MemoryOutboxJob,
  type PrMemoryStore,
  type PrMessageRecord,
} from './types.ts';

export interface CompactionThresholds {
  triggerMessages: number;
  triggerTokens: number;
  keepRecentMessages: number;
}

export const DEFAULT_COMPACTION_THRESHOLDS: CompactionThresholds = {
  triggerMessages: 40,
  triggerTokens: 32_000,
  keepRecentMessages: 12,
};

export interface ExtractedExplicitMemory {
  factKey: string;
  kind: string;
  content: string;
  keywords: string[];
}

export type ActorMemoryEligibility = 'blocked' | 'lv0' | 'lv1' | 'lv2' | 'stranger' | string | null | undefined;

const EXPLICIT_MEMORY_PATTERNS: RegExp[] = [
  /(?:请记住|请长期记住|记住这条规范|记住这个规范|记住规范|记住规则|记住约定)[：:\s]+([^\n]{3,1000})/gi,
  /(?:please\s+remember(?:\s+that)?|remember\s+this\s+(?:rule|convention|fact)?)[：:\s]+([^\n]{3,1000})/gi,
];

export function normalizeFactKey(raw: string): string {
  const hash = createHash('sha256').update(raw.trim().toLowerCase(), 'utf8').digest('hex').slice(0, 12);
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return slug ? `fact_${slug}_${hash}` : `fact_${hash}`;
}

export function extractExplicitMemoryDeclarations(text: string): ExtractedExplicitMemory[] {
  const results: ExtractedExplicitMemory[] = [];
  const seen = new Set<string>();
  for (const pattern of EXPLICIT_MEMORY_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const content = (match[1] ?? '').trim();
      if (!content || content.length < 3) continue;
      const factKey = normalizeFactKey(content);
      if (seen.has(factKey)) continue;
      seen.add(factKey);
      results.push({
        factKey,
        kind: 'repo_rule',
        content,
        keywords: extractKeywords(content),
      });
    }
  }
  return results;
}

export function isActorEligibleForRepoMemoryWrite(tier: ActorMemoryEligibility): boolean {
  return tier === 'lv2';
}

export function shouldScheduleCompaction(
  messages: readonly PrMessageRecord[],
  summaryThroughSeq: number | null,
  thresholds: CompactionThresholds = DEFAULT_COMPACTION_THRESHOLDS,
): boolean {
  const uncompacted = summaryThroughSeq === null
    ? messages
    : messages.filter(msg => msg.commitSeq > summaryThroughSeq);
  if (uncompacted.length >= thresholds.triggerMessages) return true;
  const totalTokens = uncompacted.reduce((sum, msg) => sum + msg.tokenEstimate, 0);
  return totalTokens >= thresholds.triggerTokens;
}

function summarizeMessageText(msg: PrMessageRecord): string {
  const content = msg.contentJson as Record<string, unknown> | null;
  if (content && typeof content === 'object' && 'parts' in content && Array.isArray(content.parts)) {
    const pieces: string[] = [];
    for (const part of content.parts) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
        pieces.push(rec.text.trim().slice(0, 300));
      } else if (rec.type === 'tool-invocation' && rec.toolInvocation && typeof rec.toolInvocation === 'object') {
        const inv = rec.toolInvocation as Record<string, unknown>;
        pieces.push(`[tool:${String(inv.toolName ?? 'unknown')}]`);
      }
    }
    return pieces.join(' ').trim();
  }
  const serialized = JSON.stringify(content) ?? '';
  return serialized.slice(0, 300);
}

export function deterministicThreadSummary(
  previousSummary: string | null,
  messages: readonly PrMessageRecord[],
): string {
  const lines: string[] = [];
  if (previousSummary?.trim()) {
    lines.push(previousSummary.trim());
  }
  for (const msg of messages) {
    const snippet = summarizeMessageText(msg);
    if (!snippet) continue;
    lines.push(`[seq=${msg.commitSeq} ${msg.role}] ${snippet}`);
  }
  const joined = lines.join('\n');
  // Keep summary bounded to avoid unbounded growth across many compaction rounds.
  return joined.length > 12_000 ? joined.slice(-12_000) : joined;
}

export function deterministicPostMergeFacts(
  summaryText: string | null,
  messages: readonly PrMessageRecord[],
  prNumber: number,
): Array<{ factKey: string; kind: string; content: string; keywords: string[] }> {
  const facts: Array<{ factKey: string; kind: string; content: string; keywords: string[] }> = [];
  const combinedTexts: string[] = [];
  if (summaryText) combinedTexts.push(summaryText);
  for (const msg of messages) {
    if (msg.role === 'assistant' || msg.role === 'user') {
      const text = summarizeMessageText(msg);
      if (text) combinedTexts.push(text);
    }
  }
  const joined = combinedTexts.join('\n').trim();
  if (!joined) return facts;

  // Also capture any explicit declarations missed earlier, or a concise PR merge takeaway.
  for (const explicit of extractExplicitMemoryDeclarations(joined)) {
    facts.push(explicit);
  }
  const finalAssistant = [...messages].reverse().find(m => m.role === 'assistant');
  const takeaway = finalAssistant ? summarizeMessageText(finalAssistant) : summaryText?.slice(-500);
  if (takeaway && takeaway.trim().length > 0) {
    const content = `PR #${prNumber} outcome: ${takeaway.trim().slice(0, 600)}`;
    facts.push({
      factKey: `pr_${prNumber}_outcome`,
      kind: 'post_merge_summary',
      content,
      keywords: extractKeywords(content),
    });
  }
  return facts;
}

export interface MemoryOutboxWorkerOptions {
  store: PrMemoryStore;
  embeddingClient?: EmbeddingClient;
  thresholds?: CompactionThresholds;
  summarizeMessages?: (input: {
    threadId: string;
    previousSummary: string | null;
    messages: PrMessageRecord[];
  }) => Promise<string>;
  extractPostMergeFacts?: (input: {
    threadId: string;
    repoNormalized: string;
    prNumber: number;
    summaryText: string | null;
    messages: PrMessageRecord[];
  }) => Promise<Array<{ factKey: string; kind: string; content: string; keywords?: string[] }>>;
  onError?: (error: unknown, job: MemoryOutboxJob) => void;
}

export class MemoryOutboxWorker {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly options: MemoryOutboxWorkerOptions) {}

  async processJob(job: MemoryOutboxJob): Promise<void> {
    const { store, embeddingClient } = this.options;
    if (job.jobType === 'compact_pr_thread') {
      const threadId = job.threadId ?? String(job.payload.thread_id ?? '');
      const repoNormalized = String(job.payload.repo_normalized ?? '');
      const prNumber = Number(job.payload.pr_number ?? 0);
      const targetGeneration = job.generation ?? Number(job.payload.generation ?? 1);
      if (!threadId) return;

      const snapshot = await store.loadSnapshot({ threadId, repoNormalized, prNumber });
      if (snapshot.thread.generation !== targetGeneration) return;

      const keepRecent = this.options.thresholds?.keepRecentMessages ?? DEFAULT_COMPACTION_THRESHOLDS.keepRecentMessages;
      const uncompacted = snapshot.thread.summaryThroughSeq === null
        ? snapshot.messages
        : snapshot.messages.filter(m => m.commitSeq > snapshot.thread.summaryThroughSeq!);
      if (uncompacted.length <= keepRecent) return;

      const toCompact = uncompacted.slice(0, uncompacted.length - keepRecent);
      const summaryThroughSeq = toCompact[toCompact.length - 1]!.commitSeq;
      const compactBatch = uncompacted.filter(m => m.commitSeq <= summaryThroughSeq);
      if (compactBatch.length === 0) return;

      const summaryText = this.options.summarizeMessages
        ? await this.options.summarizeMessages({
            threadId,
            previousSummary: snapshot.thread.summaryText,
            messages: compactBatch,
          })
        : deterministicThreadSummary(snapshot.thread.summaryText, compactBatch);

      await store.updateCompactionSummary({
        threadId,
        generation: targetGeneration,
        summaryText,
        summaryThroughSeq,
      });
      return;
    }

    if (job.jobType === 'consolidate_explicit_memory') {
      const repoNormalized = String(job.scopeKey ?? job.payload.repo_normalized ?? '').toLowerCase();
      const actorId = job.payload.actor_id ? String(job.payload.actor_id) : null;
      const actorTier = job.payload.actor_tier ? String(job.payload.actor_tier) : null;
      const runId = job.payload.run_id ? String(job.payload.run_id) : null;
      const text = String(job.payload.text ?? '');
      if (!repoNormalized || !text.trim()) return;
      if (!isActorEligibleForRepoMemoryWrite(actorTier)) return;

      const authorityTier: MemoryAuthorityTier = 'explicit_declaration';
      const extracted = extractExplicitMemoryDeclarations(text);
      for (const item of extracted) {
        const embedding = embeddingClient ? await embeddingClient.embed(item.content) : null;
        await store.upsertMemoryItem({
          scopeType: 'repo',
          scopeKey: repoNormalized,
          generation: 1,
          factKey: item.factKey,
          kind: item.kind,
          authorityTier,
          sourceActorId: actorId,
          sourceRunId: runId,
          content: item.content,
          keywords: item.keywords,
          embedding,
        });
      }
      return;
    }

    if (job.jobType === 'consolidate_post_merge') {
      const threadId = job.threadId ?? String(job.payload.thread_id ?? '');
      const repoNormalized = String(job.scopeKey ?? job.payload.repo_normalized ?? '').toLowerCase();
      const prNumber = Number(job.payload.pr_number ?? 0);
      const runId = job.payload.run_id ? String(job.payload.run_id) : null;
      if (!threadId || !repoNormalized) return;

      const snapshot = await store.loadSnapshot({ threadId, repoNormalized, prNumber });
      const facts = this.options.extractPostMergeFacts
        ? await this.options.extractPostMergeFacts({
            threadId,
            repoNormalized,
            prNumber,
            summaryText: snapshot.thread.summaryText,
            messages: snapshot.messages,
          })
        : deterministicPostMergeFacts(snapshot.thread.summaryText, snapshot.messages, prNumber);

      for (const fact of facts) {
        const embedding = embeddingClient ? await embeddingClient.embed(fact.content) : null;
        await store.upsertMemoryItem({
          scopeType: 'repo',
          scopeKey: repoNormalized,
          generation: 1,
          factKey: fact.factKey,
          kind: fact.kind,
          authorityTier: 'auto_extracted',
          sourceActorId: null,
          sourceRunId: runId,
          content: fact.content,
          keywords: fact.keywords ?? extractKeywords(fact.content),
          embedding,
        });
      }
    }
  }

  async processOnce(): Promise<boolean> {
    const job = await this.options.store.claimNextOutboxJob();
    if (!job) return false;
    try {
      await this.processJob(job);
      await this.options.store.completeOutboxJob(job.id);
      return true;
    } catch (error) {
      this.options.onError?.(error, job);
      await this.options.store.failOutboxJob(
        job.id,
        error instanceof Error ? error.message : String(error),
      ).catch(() => {});
      return false;
    }
  }

  async drain(maxJobs = 100): Promise<number> {
    let processed = 0;
    while (processed < maxJobs) {
      const ran = await this.processOnce();
      if (!ran) break;
      processed++;
    }
    return processed;
  }

  start(pollIntervalMs = 2_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.drain(10).finally(() => {
        this.running = false;
      });
    }, pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
