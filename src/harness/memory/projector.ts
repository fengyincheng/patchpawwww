import { createHash } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';

export const DEFAULT_MAX_TOOL_RESULT_BYTES = 4096;
export const DEFAULT_PROJECTOR_EXCERPT_CHARS = 512;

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
    if (!Array.isArray(parts)) return { message, collapsedCount: 0 };

    let collapsedCount = 0;
    let changed = false;
    const nextParts = parts.map(part => {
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
        const collapsed = this.collapseOutput(
          inv.result,
          {
            toolName: String(inv.toolName ?? 'unknown'),
            toolCallId: String(inv.toolCallId ?? ''),
            runId: options.runId,
          },
          options,
        );
        if (collapsed.collapsed) {
          changed = true;
          collapsedCount += 1;
          return {
            ...part,
            toolInvocation: {
              ...inv,
              result: typeof inv.result === 'string' ? JSON.stringify(collapsed.value) : collapsed.value,
            },
          };
        }
      }
      return part;
    });

    if (!changed) return { message, collapsedCount: 0 };
    return {
      message: {
        ...message,
        content: {
          ...message.content,
          parts: nextParts,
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
}
