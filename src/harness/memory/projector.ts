import { createHash } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';

export const DEFAULT_MAX_TOOL_RESULT_BYTES = 4096;
export const DEFAULT_PROJECTOR_EXCERPT_CHARS = 512;
export const DEFAULT_PRESERVE_RECENT_STEPS = 2;

export interface ProjectedToolOutput {
  __projected_tool_result: true;
  collapsed: true;
  tool: string;
  tool_call_id: string;
  bytes: number;
  sha256: string;
  excerpt: string;
  read_back_ref: string;
}

export interface ProjectMessagesOptions {
  maxBytes?: number;
  excerptChars?: number;
  /** Number of trailing messages whose tool outputs remain uncollapsed. Default: 2. */
  preserveTrailingMessages?: number;
  runId?: string;
}

export interface ProjectRollingStepsOptions {
  maxBytes?: number;
  excerptChars?: number;
  /** Number of most recent tool-bearing step segments whose outputs remain uncollapsed. Default: 2. */
  preserveRecentSteps?: number;
  runId?: string;
}

export interface ProjectedMessagesResult<T> {
  messages: T[];
  collapsedCount: number;
}

function isProjectedObject(value: unknown): value is ProjectedToolOutput {
  return (
    typeof value === 'object'
    && value !== null
    && (value as Record<string, unknown>).__projected_tool_result === true
  );
}

export function isProjectedToolString(value: string): boolean {
  if (!value.startsWith('{')) return false;
  try {
    return isProjectedObject(JSON.parse(value));
  } catch {
    return false;
  }
}

export function serializeToolPayload(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value) ?? String(value);
}

function stripMastraModelOutput<T>(providerMetadata: T): T {
  if (!providerMetadata || typeof providerMetadata !== 'object' || Array.isArray(providerMetadata)) {
    return providerMetadata;
  }
  const meta = providerMetadata as Record<string, unknown>;
  if (!meta.mastra || typeof meta.mastra !== 'object' || Array.isArray(meta.mastra)) {
    return providerMetadata;
  }
  const mastraMeta = meta.mastra as Record<string, unknown>;
  if (!('modelOutput' in mastraMeta)) {
    return providerMetadata;
  }
  const { modelOutput: _stripped, ...restMastra } = mastraMeta;
  return {
    ...meta,
    mastra: restMastra,
  } as T;
}

function isCompletedToolInvocationPart(part: unknown): part is {
  type: 'tool-invocation';
  toolInvocation: { state: 'result'; result: unknown; toolName?: unknown; toolCallId?: unknown; [key: string]: unknown };
  providerMetadata?: unknown;
  [key: string]: unknown;
} {
  return Boolean(
    part
    && typeof part === 'object'
    && (part as Record<string, unknown>).type === 'tool-invocation'
    && 'toolInvocation' in part
    && (part as Record<string, unknown>).toolInvocation
    && typeof (part as Record<string, unknown>).toolInvocation === 'object'
    && ((part as Record<string, unknown>).toolInvocation as Record<string, unknown>).state === 'result'
    && 'result' in ((part as Record<string, unknown>).toolInvocation as Record<string, unknown>),
  );
}

export class ToolResultProjector {
  private readonly maxBytes: number;
  private readonly excerptChars: number;
  private readonly readBackBuffer = new Map<string, string>();

  constructor(options: { maxBytes?: number; excerptChars?: number } = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_TOOL_RESULT_BYTES;
    this.excerptChars = options.excerptChars ?? DEFAULT_PROJECTOR_EXCERPT_CHARS;
  }

  readBack(refOrSha256: string, offset = 0, limit = 16000): { content: string; total_chars: number; offset: number; truncated: boolean; next_offset: number | null } | null {
    const sha = refOrSha256.includes('/') ? refOrSha256.split('/').pop()! : refOrSha256;
    const raw = this.readBackBuffer.get(sha);
    if (raw === undefined) return null;
    const content = raw.slice(offset, offset + limit);
    const nextOffset = offset + content.length < raw.length ? offset + content.length : null;
    return {
      content,
      total_chars: raw.length,
      offset,
      truncated: nextOffset !== null,
      next_offset: nextOffset,
    };
  }

  collapseOutput(
    rawOutput: unknown,
    meta: { toolName: string; toolCallId: string; runId?: string },
    options?: { maxBytes?: number; excerptChars?: number },
  ): { value: ProjectedToolOutput; collapsed: true } | { value: unknown; collapsed: false } {
    if (isProjectedObject(rawOutput)) return { value: rawOutput, collapsed: false };
    if (typeof rawOutput === 'string' && isProjectedToolString(rawOutput)) {
      return { value: rawOutput, collapsed: false };
    }
    const serialized = serializeToolPayload(rawOutput);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    const maxBytes = options?.maxBytes ?? this.maxBytes;
    if (bytes <= maxBytes) {
      return { value: rawOutput, collapsed: false };
    }
    const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
    this.readBackBuffer.set(sha256, serialized);
    const excerptChars = options?.excerptChars ?? this.excerptChars;
    const excerpt = serialized.slice(0, excerptChars);
    const runScope = meta.runId ? `run/${meta.runId}` : 'session';
    const projected: ProjectedToolOutput = {
      __projected_tool_result: true,
      collapsed: true,
      tool: meta.toolName,
      tool_call_id: meta.toolCallId,
      bytes,
      sha256,
      excerpt: serialized.length > excerptChars ? `${excerpt}...` : excerpt,
      read_back_ref: `trace://${runScope}/tool/${meta.toolCallId || sha256}/${sha256}`,
    };
    return { value: projected, collapsed: true };
  }

  projectMastraDBMessage(
    message: MastraDBMessage,
    options: { maxBytes?: number; excerptChars?: number; runId?: string } = {},
  ): { message: MastraDBMessage; collapsedCount: number } {
    const parts = message.content?.parts;
    const toolInvocations = message.content?.toolInvocations;
    if (!Array.isArray(parts) && !Array.isArray(toolInvocations)) {
      return { message, collapsedCount: 0 };
    }

    let collapsedCount = 0;
    let changed = false;
    const collapsedToolCallIds = new Set<string>();

    const nextParts = Array.isArray(parts)
      ? parts.map(part => {
          if (
            part
            && typeof part === 'object'
            && part.type === 'tool-invocation'
            && 'toolInvocation' in part
            && part.toolInvocation
            && typeof part.toolInvocation === 'object'
            && part.toolInvocation.state === 'result'
            && 'result' in part.toolInvocation
          ) {
            const inv = part.toolInvocation;
            const toolCallId = String(inv.toolCallId ?? '');
            const collapsed = this.collapseOutput(
              inv.result,
              {
                toolName: String(inv.toolName ?? 'unknown'),
                toolCallId,
                runId: options.runId,
              },
              options,
            );
            if (collapsed.collapsed) {
              changed = true;
              collapsedCount += 1;
              if (toolCallId) collapsedToolCallIds.add(toolCallId);
              const nextProviderMetadata = stripMastraModelOutput(part.providerMetadata);
              return {
                ...part,
                ...(nextProviderMetadata !== undefined ? { providerMetadata: nextProviderMetadata } : {}),
                toolInvocation: {
                  ...inv,
                  result: typeof inv.result === 'string' ? JSON.stringify(collapsed.value) : collapsed.value,
                },
              };
            }
          }
          return part;
        })
      : parts;

    const nextToolInvocations = Array.isArray(toolInvocations)
      ? toolInvocations.map(inv => {
          if (
            inv
            && typeof inv === 'object'
            && inv.state === 'result'
            && 'result' in inv
          ) {
            const toolCallId = String(inv.toolCallId ?? '');
            const collapsed = this.collapseOutput(
              inv.result,
              {
                toolName: String(inv.toolName ?? 'unknown'),
                toolCallId,
                runId: options.runId,
              },
              options,
            );
            if (collapsed.collapsed) {
              changed = true;
              if (!toolCallId || !collapsedToolCallIds.has(toolCallId)) {
                collapsedCount += 1;
              }
              return {
                ...inv,
                result: typeof inv.result === 'string' ? JSON.stringify(collapsed.value) : collapsed.value,
              };
            }
          }
          return inv;
        })
      : toolInvocations;

    if (!changed) return { message, collapsedCount: 0 };
    return {
      message: {
        ...message,
        content: {
          ...message.content,
          ...(Array.isArray(nextParts) ? { parts: nextParts } : {}),
          ...(Array.isArray(nextToolInvocations) ? { toolInvocations: nextToolInvocations } : {}),
        },
      },
      collapsedCount,
    };
  }

  projectGenericMessage<T extends Record<string, unknown>>(
    message: T,
    options: { maxBytes?: number; excerptChars?: number; runId?: string } = {},
  ): { message: T; collapsedCount: number } {
    const content = message.content;
    if (content && typeof content === 'object' && !Array.isArray(content) && (content as { format?: unknown }).format === 2) {
      const res = this.projectMastraDBMessage(message as unknown as MastraDBMessage, options);
      return { message: res.message as unknown as T, collapsedCount: res.collapsedCount };
    }

    if (message.role === 'tool' && Array.isArray(content)) {
      let collapsedCount = 0;
      let changed = false;
      const nextContent = content.map(part => {
        if (!part || typeof part !== 'object') return part;
        const rec = part as Record<string, unknown>;
        if (rec.type === 'tool-result') {
          const payloadKey = 'output' in rec ? 'output' : 'result';
          const raw = rec[payloadKey];
          const collapsed = this.collapseOutput(
            raw,
            {
              toolName: String(rec.toolName ?? 'unknown'),
              toolCallId: String(rec.toolCallId ?? ''),
              runId: options.runId,
            },
            options,
          );
          if (collapsed.collapsed) {
            changed = true;
            collapsedCount += 1;
            return {
              ...rec,
              [payloadKey]: typeof raw === 'string' ? JSON.stringify(collapsed.value) : collapsed.value,
            };
          }
        }
        return part;
      });
      if (!changed) return { message, collapsedCount: 0 };
      return { message: { ...message, content: nextContent }, collapsedCount };
    }

    return { message, collapsedCount: 0 };
  }

  projectMessages<T extends Record<string, unknown>>(
    messages: readonly T[],
    options: ProjectMessagesOptions = {},
  ): ProjectedMessagesResult<T> {
    const preserve = options.preserveTrailingMessages ?? 2;
    const cutoff = Math.max(0, messages.length - preserve);
    let collapsedCount = 0;
    const projected = messages.map((msg, idx) => {
      if (idx >= cutoff) return msg;
      const result = this.projectGenericMessage(msg, {
        maxBytes: options.maxBytes ?? this.maxBytes,
        excerptChars: options.excerptChars ?? this.excerptChars,
        runId: options.runId,
      });
      collapsedCount += result.collapsedCount;
      return result.message;
    });
    return { messages: projected, collapsedCount };
  }

  /**
   * Collapse tool outputs older than the most recent `preserveRecentSteps` tool-bearing
   * step segments across `messages` (including intra-message `step-start` boundaries).
   * Unmodified messages retain strict object-reference identity for Mastra MessageList & prefix cache stability.
   */
  projectRollingStepMessages<T extends Record<string, unknown>>(
    messages: readonly T[],
    options: ProjectRollingStepsOptions = {},
  ): ProjectedMessagesResult<T> {
    const preserveSteps = Math.max(0, options.preserveRecentSteps ?? DEFAULT_PRESERVE_RECENT_STEPS);
    const collapseOpts = {
      maxBytes: options.maxBytes ?? this.maxBytes,
      excerptChars: options.excerptChars ?? this.excerptChars,
      runId: options.runId,
    };

    type MsgSegmentMeta =
      | { kind: 'mastra_parts'; partSegments: Array<number | null>; toolInvSegment: number | null }
      | { kind: 'mastra_invocations'; toolInvSegment: number }
      | { kind: 'tool_role'; segment: number }
      | { kind: 'none' };

    let totalSegments = 0;
    const msgMetas: MsgSegmentMeta[] = messages.map(msg => {
      const content = msg.content;
      if (content && typeof content === 'object' && !Array.isArray(content) && (content as { format?: unknown }).format === 2) {
        const dbContent = content as { parts?: unknown[]; toolInvocations?: unknown[] };
        if (Array.isArray(dbContent.parts)) {
          const partSegments: Array<number | null> = new Array(dbContent.parts.length).fill(null);
          let currentSliceHasTool = false;
          let currentSegmentIdx = -1;
          let lastToolSegment: number | null = null;

          for (let i = 0; i < dbContent.parts.length; i++) {
            const part = dbContent.parts[i];
            if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'step-start') {
              currentSliceHasTool = false;
              continue;
            }
            if (isCompletedToolInvocationPart(part)) {
              if (!currentSliceHasTool) {
                currentSegmentIdx = totalSegments++;
                currentSliceHasTool = true;
              }
              partSegments[i] = currentSegmentIdx;
              lastToolSegment = currentSegmentIdx;
            }
          }

          if (lastToolSegment !== null) {
            return { kind: 'mastra_parts', partSegments, toolInvSegment: lastToolSegment };
          }
        }
        if (
          Array.isArray(dbContent.toolInvocations)
          && dbContent.toolInvocations.some(inv => inv && typeof inv === 'object' && (inv as Record<string, unknown>).state === 'result' && 'result' in (inv as Record<string, unknown>))
        ) {
          return { kind: 'mastra_invocations', toolInvSegment: totalSegments++ };
        }
        return { kind: 'none' };
      }

      if (
        msg.role === 'tool'
        && Array.isArray(content)
        && content.some(part => part && typeof part === 'object' && (part as Record<string, unknown>).type === 'tool-result')
      ) {
        return { kind: 'tool_role', segment: totalSegments++ };
      }

      return { kind: 'none' };
    });

    const cutoffSegment = Math.max(0, totalSegments - preserveSteps);
    if (cutoffSegment === 0) {
      return { messages: [...messages], collapsedCount: 0 };
    }

    let totalCollapsedCount = 0;
    const projectedMessages = messages.map((msg, msgIdx) => {
      const meta = msgMetas[msgIdx]!;
      if (meta.kind === 'none') return msg;

      if (meta.kind === 'tool_role') {
        if (meta.segment >= cutoffSegment) return msg;
        const res = this.projectGenericMessage(msg, collapseOpts);
        totalCollapsedCount += res.collapsedCount;
        return res.message;
      }

      const dbMsg = msg as unknown as MastraDBMessage;
      if (meta.kind === 'mastra_invocations') {
        if (meta.toolInvSegment >= cutoffSegment) return msg;
        const res = this.projectMastraDBMessage(dbMsg, collapseOpts);
        totalCollapsedCount += res.collapsedCount;
        return res.message as unknown as T;
      }

      // mastra_parts
      const parts = dbMsg.content.parts;
      const toolInvocations = dbMsg.content.toolInvocations;
      let changed = false;
      let msgCollapsedCount = 0;
      const collapsedToolCallIds = new Set<string>();
      const preservedToolCallIds = new Set<string>();

      const nextParts = parts.map((part, partIdx) => {
        const seg = meta.partSegments[partIdx];
        if (seg === null || seg === undefined || !isCompletedToolInvocationPart(part)) {
          return part;
        }
        const toolCallId = String(part.toolInvocation.toolCallId ?? '');
        if (seg >= cutoffSegment) {
          if (toolCallId) preservedToolCallIds.add(toolCallId);
          return part;
        }
        const inv = part.toolInvocation;
        const collapsed = this.collapseOutput(
          inv.result,
          {
            toolName: String(inv.toolName ?? 'unknown'),
            toolCallId,
            runId: collapseOpts.runId,
          },
          collapseOpts,
        );
        if (!collapsed.collapsed) return part;

        changed = true;
        msgCollapsedCount += 1;
        if (toolCallId) collapsedToolCallIds.add(toolCallId);
        const nextProviderMetadata = stripMastraModelOutput(part.providerMetadata);
        return {
          ...part,
          ...(nextProviderMetadata !== undefined ? { providerMetadata: nextProviderMetadata as typeof part.providerMetadata } : {}),
          toolInvocation: {
            ...inv,
            result: typeof inv.result === 'string' ? JSON.stringify(collapsed.value) : collapsed.value,
          },
        };
      });

      const nextToolInvocations = Array.isArray(toolInvocations)
        ? toolInvocations.map(inv => {
            if (!inv || typeof inv !== 'object' || inv.state !== 'result' || !('result' in inv)) {
              return inv;
            }
            const toolCallId = String(inv.toolCallId ?? '');
            if (preservedToolCallIds.has(toolCallId)) return inv;
            if (!collapsedToolCallIds.has(toolCallId) && meta.toolInvSegment !== null && meta.toolInvSegment >= cutoffSegment) {
              return inv;
            }
            const collapsed = this.collapseOutput(
              inv.result,
              {
                toolName: String(inv.toolName ?? 'unknown'),
                toolCallId,
                runId: collapseOpts.runId,
              },
              collapseOpts,
            );
            if (!collapsed.collapsed) return inv;
            changed = true;
            if (!toolCallId || !collapsedToolCallIds.has(toolCallId)) {
              msgCollapsedCount += 1;
            }
            return {
              ...inv,
              result: typeof inv.result === 'string' ? JSON.stringify(collapsed.value) : collapsed.value,
            };
          })
        : toolInvocations;

      if (!changed) return msg;
      totalCollapsedCount += msgCollapsedCount;
      return {
        ...dbMsg,
        content: {
          ...dbMsg.content,
          parts: nextParts,
          ...(Array.isArray(nextToolInvocations) ? { toolInvocations: nextToolInvocations } : {}),
        },
      } as unknown as T;
    });

    return { messages: projectedMessages, collapsedCount: totalCollapsedCount };
  }
}
