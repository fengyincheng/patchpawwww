import type { HumanReply } from './human-reply.ts';
import { closeRefusalBody } from './close.ts';
import { deliverImmediately, enqueueCommentDelivery, type OutboundConnection } from './outbound.ts';
import { updatePrState, type RunState } from './state.ts';
import { Trace } from '../harness/trace.ts';

export interface CloseRefusalInput {
  root: string;
  repo: string;
  prNumber: number;
  runId: string;
  statePath: string;
  state: RunState;
  trace: Trace;
  projectId: string;
  connection: () => Promise<OutboundConnection>;
  botLogin: string;
  comment: HumanReply;
}

export async function refuseCloseOnActiveTask(input: CloseRefusalInput): Promise<void> {
  const { root, repo, prNumber, runId, state, trace, botLogin, comment } = input;
  state.handled_comment_ids = [...new Set([...(state.handled_comment_ids ?? []), comment.comment_id])];
  if (!state.pending_close_refusal) state.pending_close_refusal = { comment_id: comment.comment_id, author: comment.author };

  let shouldDeliver = true;
  try {
    shouldDeliver = await updatePrState(input.statePath, current => {
      if (!current) {
        return {
          next: {
            ...state,
            handled_comment_ids: [...new Set([...(state.handled_comment_ids ?? []), comment.comment_id])],
            pending_close_refusal: { comment_id: comment.comment_id, author: comment.author },
          },
          result: true,
        };
      }
      const alreadyRetired = (current.handled_comment_ids ?? []).includes(comment.comment_id)
        || current.pending_close_refusal?.comment_id === comment.comment_id
        || comment.comment_id <= (current.closed_through_comment_id ?? 0);
      if (alreadyRetired) return { next: null, result: false };
      return {
        next: {
          ...current,
          handled_comment_ids: [...new Set([...(current.handled_comment_ids ?? []), comment.comment_id])],
          pending_close_refusal: current.pending_close_refusal ?? { comment_id: comment.comment_id, author: comment.author },
        },
        result: true,
      };
    });
  } catch (error) {
    trace.emit('close_refusal_retire_degraded', { comment_id: comment.comment_id, message: (error as Error).message });
  }
  if (!shouldDeliver) return;

  try {
    const stored = await enqueueCommentDelivery({ root, repo, prNumber, purpose: 'close_refusal',
      semanticKey: `close-refusal:${comment.comment_id}`, body: closeRefusalBody, mentions: [comment.author], botLogin,
      source: { project_id: input.projectId, comment_id: comment.comment_id, run_id: runId } });
    const delivered = await deliverImmediately(root, stored, { ...await input.connection(), botLogin });
    if (delivered.item.status === 'delivered') {
      state.pending_close_refusal = undefined;
      await updatePrState(input.statePath, current => {
        if (!current || current.pending_close_refusal?.comment_id !== comment.comment_id) return { next: null, result: undefined };
        return { next: { ...current, pending_close_refusal: undefined }, result: undefined };
      });
    }
    trace.emit('close_refused_active_task', { comment_id: comment.comment_id });
  } catch (error) {
    trace.emit('close_refusal_notice_pending', { comment_id: comment.comment_id, message: (error as Error).message });
  }
}
