import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resumePendingClose } from './close.ts';
import { patchpawPaths } from '../config/paths.ts';
import type { FinalizationContext } from './communication-finalization.ts';
import { readState, statePath, updatePrState } from './state.ts';

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function json(path: string): Promise<JsonObject | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isJsonObject(value)) throw new Error(`Expected JSON object at ${path}`);
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function finalizeCloseRefusal(context: FinalizationContext) {
  const { config, stored, done } = context;
  const item = stored.item;
  if (item.source.comment_id !== undefined) {
    const path = statePath(patchpawPaths(config.root).state, item.repo, item.pr_number);
    const commentId = Number(item.source.comment_id);
    await updatePrState(path, current => {
      if (current?.pending_close_refusal?.comment_id !== commentId) return { next: null, result: undefined };
      return { next: { ...current, pending_close_refusal: undefined }, result: undefined };
    });
  }
  return done();
}

export async function finalizeCloseCompletion(context: FinalizationContext) {
  const { config, stored, done } = context;
  const item = stored.item;
  const path = statePath(patchpawPaths(config.root).state, item.repo, item.pr_number);
  const closeCommentId = Number(item.source.close_comment_id);
  await updatePrState(path, current => {
    const ownsClose = current?.close_comment_id !== undefined
      ? current.close_comment_id === closeCommentId
      : current?.closed_through_comment_id === closeCommentId;
    if (current?.completion_notice_status === 'pending' && ownsClose) {
      return {
        next: { ...current, completion_notice_status: 'published', completion_notice_id: item.receipt?.id },
        result: undefined,
      };
    }
    return { next: null, result: undefined };
  });
  return done();
}

export async function finalizeCloseStart(context: FinalizationContext) {
  const { config, stored, resolveConnection, done } = context;
  const item = stored.item;
  const path = statePath(patchpawPaths(config.root).state, item.repo, item.pr_number);
  const journal = await json(`${path}.close.json`);
  if (journal?.status === 'closing') {
    const resolved = await resolveConnection();
    if (!resolved) throw new Error('SCM connection required for close finalization');
    await resumePendingClose(config, item.repo, item.pr_number, path, resolved, resolved.botLogin);
  }
  return done();
}
