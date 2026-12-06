import { readHumanReplies } from './human-feedback.ts';
import { parsePRTask } from './command.ts';
import type { HumanReply } from '../github/comments.ts';
import { readState, updatePrState } from './state.ts';

export class TaskStopped extends Error {
  constructor(message = '人类请求 /stop：任务已暂停。当前没有可用的 Agent 收尾说明，以下报告由 Harness 可观测证据补充。') { super(message); }
}

export interface WatchStopOptions {
  baselineHandledIds?: number[];
}

// Consume the existing durable comment inbox and PR-level stop broadcast, avoiding signals
// to recycled PIDs.
// An /close arriving during an active task must never destroy the workspace underneath it:
// the optional onClose callback lets the owning worker refuse it deterministically (no model).
export function watchStop(
  path: string,
  bot: string,
  handled: () => number[],
  onClose?: (comment: HumanReply) => Promise<void>,
  options: WatchStopOptions = {},
) {
  const controller = new AbortController();
  const baselineHandled = new Set(options.baselineHandledIds ?? []);
  let request: HumanReply | undefined;
  let pending: Promise<void> | undefined;
  let refusing: Promise<void> | undefined;

  const abortWith = (comment: HumanReply) => {
    request = comment;
    controller.abort(new TaskStopped());
  };

  const check = async () => {
    if (request) return;
    pending ??= (async () => {
      const [replies, state] = await Promise.all([
        readHumanReplies(path),
        readState(path).catch(() => null),
      ]);

      // Check PR-level active_stop broadcast first so sibling concurrent workers
      // cannot miss a /stop even if another worker finished or saw it milliseconds earlier.
      const broadcast = state?.active_stop;
      if (broadcast && !baselineHandled.has(broadcast.comment_id) && broadcast.comment_id > (state?.closed_through_comment_id ?? 0)) {
        const matched = replies.find(c => c.comment_id === broadcast.comment_id) ?? {
          repo: state.repo,
          pr_number: state.pr_number,
          comment_id: broadcast.comment_id,
          author: broadcast.author ?? '',
          body: `@${bot} /stop`,
          url: '',
        };
        abortWith(matched);
        return;
      }

      const handledIds = handled();
      const retired = state?.closed_through_comment_id ?? 0;
      const unhandled = () => replies.filter(c => c.comment_id > retired && !handledIds.includes(c.comment_id));
      const stopComment = unhandled().find(c => parsePRTask(c.body, bot) === 'stop');
      if (stopComment) {
        if (state && (state.active_runs?.length ?? 0) > 0) {
          await updatePrState(path, current => {
            if (!current) return { next: null, result: undefined };
            if (current.active_stop) return { next: null, result: undefined };
            return {
              next: {
                ...current,
                active_stop: {
                  comment_id: stopComment.comment_id,
                  author: stopComment.author,
                  requested_at: new Date().toISOString(),
                },
              },
              result: undefined,
            };
          }).catch(() => {});
        }
        abortWith(stopComment);
        return;
      }

      const close = onClose ? unhandled().find(c => parsePRTask(c.body, bot) === 'close') : undefined;
      if (close && onClose && !refusing) refusing = onClose(close).finally(() => { refusing = undefined; });
    })().finally(() => { pending = undefined; });
    await pending;
  };
  const timer = setInterval(() => { void check().catch(() => {}); }, 250);
  timer.unref();
  return {
    signal: controller.signal,
    request: () => request,
    check,
    async guard() { await check(); if (controller.signal.aborted) throw controller.signal.reason; },
    async close() { clearInterval(timer); await pending; await refusing?.catch(() => {}); },
  };
}
