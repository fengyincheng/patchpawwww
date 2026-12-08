import { randomUUID } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { contextPolicy } from '../context/policy.ts';
import { ToolResultProjector } from './projector.ts';
import type { PrMemorySnapshot, PrMessageRecord, RecalledMemoryItem } from './types.ts';

export interface ContextEnvelopeStats {
  summaryIncluded: boolean;
  recalledCount: number;
  persistedMessageCount: number;
  sessionMessageCount: number;
  collapsedToolResults: number;
}

export interface ContextSystemMessage {
  role: 'system';
  content: string;
}

export interface ContextEnvelope {
  systemMessages: ContextSystemMessage[];
  messages: MastraDBMessage[];
  stats: ContextEnvelopeStats;
}

export function hydrateStoredMessage(record: PrMessageRecord): MastraDBMessage {
  const raw = record.contentJson;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const candidate = raw as Record<string, unknown>;
    if (candidate.content && typeof candidate.content === 'object' && (candidate.content as { format?: unknown }).format === 2) {
      const role = candidate.role === 'user' || candidate.role === 'assistant' ? candidate.role : 'assistant';
      return {
        ...(candidate as unknown as MastraDBMessage),
        id: typeof candidate.id === 'string' ? candidate.id : record.id,
        role,
        createdAt: candidate.createdAt instanceof Date
          ? candidate.createdAt
          : new Date(typeof candidate.createdAt === 'string' || typeof candidate.createdAt === 'number' ? candidate.createdAt : record.createdAt),
      };
    }
    const text = typeof candidate.text === 'string' ? candidate.text : JSON.stringify(candidate);
    return {
      id: record.id,
      threadId: record.threadId,
      resourceId: record.threadId,
      role: record.role === 'user' ? 'user' : 'assistant',
      createdAt: new Date(record.createdAt),
      content: { format: 2, parts: [{ type: 'text', text }] },
    };
  }
  return {
    id: record.id,
    threadId: record.threadId,
    resourceId: record.threadId,
    role: record.role === 'user' ? 'user' : 'assistant',
    createdAt: new Date(record.createdAt),
    content: { format: 2, parts: [{ type: 'text', text: String(raw ?? '') }] },
  };
}

export function createUserDBMessage(prompt: string, threadId?: string, id: string = randomUUID()): MastraDBMessage {
  return {
    id,
    ...(threadId ? { threadId, resourceId: threadId } : {}),
    role: 'user',
    createdAt: new Date(),
    content: {
      format: 2,
      parts: [{ type: 'text', text: prompt }],
    },
  };
}

export function formatRecalledMemories(memories: readonly RecalledMemoryItem[]): string {
  const lines = memories.map(
    mem => `- [${mem.scopeType}/${mem.authorityTier} key=${mem.factKey}] ${mem.content}`,
  );
  return `<recalled_long_term_memory>\n${lines.join('\n')}\n</recalled_long_term_memory>`;
}

export function buildContextEnvelope(input: {
  threadId?: string;
  snapshot?: PrMemorySnapshot;
  sessionMessages: readonly MastraDBMessage[];
  recalledMemories?: readonly RecalledMemoryItem[];
  currentPrompt: string;
  currentPromptId?: string;
  projector: ToolResultProjector;
  lastMessages?: number;
  runId?: string;
}): ContextEnvelope {
  const maxMessages = input.lastMessages ?? contextPolicy.lastMessages;
  const persistedRecords = input.snapshot
    ? (input.snapshot.thread.summaryThroughSeq === null
        ? input.snapshot.messages
        : input.snapshot.messages.filter(m => m.commitSeq > input.snapshot!.thread.summaryThroughSeq!))
    : [];
  const boundedPersisted = persistedRecords.length > maxMessages
    ? persistedRecords.slice(-maxMessages)
    : persistedRecords;
  const hydratedPersisted = boundedPersisted.filter(r => r.role !== 'system').map(hydrateStoredMessage);

  // Always fold oversized tool outputs in cross-run persisted history, including legacy rows
  // stored prior to pre-persistence projection, without exempting the last persisted message.
  const projectedPersisted = input.projector.projectMessages(
    hydratedPersisted as unknown as Array<Record<string, unknown>>,
    {
      preserveTrailingMessages: 0,
      runId: input.runId,
    },
  );

  // Project prior turns inside the active run while preserving the most recent trailing message.
  const projectedSession = input.projector.projectMessages(
    input.sessionMessages as unknown as Array<Record<string, unknown>>,
    {
      preserveTrailingMessages: 1,
      runId: input.runId,
    },
  );

  const systemMessages: ContextSystemMessage[] = [];
  let summaryIncluded = false;
  if (input.snapshot?.thread.summaryText?.trim()) {
    summaryIncluded = true;
    systemMessages.push({
      role: 'system',
      content: `<pr_conversation_summary through_seq="${input.snapshot.thread.summaryThroughSeq ?? 0}">\n${input.snapshot.thread.summaryText.trim()}\n</pr_conversation_summary>`,
    });
  }

  const recalled = input.recalledMemories ?? [];
  if (recalled.length > 0) {
    systemMessages.push({
      role: 'system',
      content: formatRecalledMemories(recalled),
    });
  }

  const envelopeMessages: MastraDBMessage[] = [
    ...(projectedPersisted.messages as unknown as MastraDBMessage[]),
    ...(projectedSession.messages as unknown as MastraDBMessage[]),
    createUserDBMessage(input.currentPrompt, input.threadId, input.currentPromptId),
  ];

  return {
    systemMessages,
    messages: envelopeMessages,
    stats: {
      summaryIncluded,
      recalledCount: recalled.length,
      persistedMessageCount: hydratedPersisted.length,
      sessionMessageCount: input.sessionMessages.length,
      collapsedToolResults: projectedPersisted.collapsedCount + projectedSession.collapsedCount,
    },
  };
}
