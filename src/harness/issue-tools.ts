import { createTool } from '@mastra/core/tools';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR } from '../control-plane/types.ts';
import { computeIssueFingerprint, formatPatchPawIssueBody } from '../github/issues.ts';
import { isScmIssueError, type ScmIssueAdapter, type ScmIssueErrorCode } from '../scm/types.ts';
import type { Trace } from './trace.ts';

export const issueSkill = readFileSync(new URL('../../skills/patchpaw-issues/SKILL.md', import.meta.url), 'utf8').trim();

export const ISSUE_ACTIVATION_TOOL_NAME = 'activate_issue_tools';

export const ISSUE_TOOL_NAMES = [
  'list_issues',
  'get_issue',
  'list_labels',
  'create_issue',
  'comment_issue',
  'update_issue',
  'close_issue',
] as const;

export const ALL_ISSUE_TOOL_NAMES = [ISSUE_ACTIVATION_TOOL_NAME, ...ISSUE_TOOL_NAMES] as const;

export interface IssueToolContext {
  adapter?: ScmIssueAdapter;
  projectId: string;
  repo: string;
  prNumber: number;
  prUrl?: string;
  commitSha?: string;
  issuesEnabled?: boolean;
  issuesMaxPerPr?: number;
}

export type IssueToolErrorResult = {
  ok: false;
  error_code: ScmIssueErrorCode | 'issue_limit_reached' | 'duplicate_issue' | 'issues_unavailable';
  message: string;
  status?: number;
  missing_permission?: string;
  limit?: number;
  current_count?: number;
  existing_issue_number?: number;
  existing_issue_url?: string;
};

export function issueToolsHint(maxIssuesPerPr: number, task?: string): string {
  if (task === 'review') {
    return `【Issue 自动建单与追踪】当前仓库已启用 Issue 管理（单 PR 上限 ${maxIssuesPerPr} 个）。在代码审查中，一旦发现明确、可操作的缺陷、安全/稳定性风险或值得追踪的存量问题，请主动调用 \`${ISSUE_ACTIVATION_TOOL_NAME}\` 读取 Issue 协作指南并解锁 Issue 工具集，为这些问题创建或关联 Issue 并打好标签（与本 PR 强相关的问题设 \`link_to_pr: "closes"\` 以在 PR 关闭时自动收口，存量问题设 \`"related"\`），并在最终评审结论中附上已创建或关联的 Issue 链接。Issue 工具属于软能力，任何权限不足、达上限或远端失败都不应阻塞评审，直接在结论中说明即可。`;
  }
  return `当前仓库已启用 Issue 管理（单 PR 上限 ${maxIssuesPerPr} 个）。当用户要求或任务中需要查看、评论、更新、关闭或创建仓库 Issue 时，请先调用 \`${ISSUE_ACTIVATION_TOOL_NAME}\` 读取 Issue 协作指南并解锁 Issue 工具集；Issue 工具属于软能力，任何权限不足或失败都不应阻塞当前主任务。`;
}

function classifyUnexpectedIssueError(error: unknown): IssueToolErrorResult {
  if (isScmIssueError(error)) {
    return {
      ok: false,
      error_code: error.code,
      message: error.message,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.missingPermission ? { missing_permission: error.missingPermission } : {}),
    };
  }
  const status = typeof error === 'object' && error !== null && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const errorCode: ScmIssueErrorCode = status === 403 ? 'permission_denied'
    : status === 404 ? 'not_found'
      : status === 422 ? 'validation_failed'
        : status === 429 ? 'rate_limited'
          : 'remote_error';
  return {
    ok: false,
    error_code: errorCode,
    message,
    ...(status !== undefined ? { status } : {}),
    ...(status === 403 ? { missing_permission: 'Issues: Read and write' } : {}),
  };
}

function normalizeLabels(labels: string[] | undefined): string[] | undefined {
  if (!labels) return undefined;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return normalized.length ? normalized : undefined;
}

export function createProgressiveIssueTools(
  context: IssueToolContext,
  trace: Trace,
  options?: { maxIssuesPerPr?: number },
) {
  let activated = false;
  const maxIssuesPerPr = Math.max(1, options?.maxIssuesPerPr ?? context.issuesMaxPerPr ?? DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR);
  const createdIssueNumbers = new Set<number>();
  const createdFingerprints = new Set<string>();
  let createQueue: Promise<unknown> = Promise.resolve();

  const runIssueAction = async <T extends Record<string, unknown>>(
    action: string,
    fn: (adapter: ScmIssueAdapter) => Promise<T | IssueToolErrorResult>,
  ): Promise<T | IssueToolErrorResult> => {
    if (!context.adapter) {
      return {
        ok: false,
        error_code: 'issues_unavailable',
        message: 'Issue tools are unavailable for this SCM adapter.',
      };
    }
    try {
      return await fn(context.adapter);
    } catch (error) {
      const classified = classifyUnexpectedIssueError(error);
      trace.emit('issue_tool_error', {
        action,
        repo: context.repo,
        pr_number: context.prNumber,
        error_code: classified.error_code,
        status: classified.status ?? null,
        missing_permission: classified.missing_permission ?? null,
      });
      return classified;
    }
  };

  const enqueueCreate = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = createQueue.then(fn, fn);
    createQueue = next.then(() => undefined, () => undefined);
    return next;
  };

  const tools = {
    [ISSUE_ACTIVATION_TOOL_NAME]: createTool({
      id: ISSUE_ACTIVATION_TOOL_NAME,
      description: 'Read the PatchPaw Issue skill guidance and unlock the Issue management tools (list_issues, get_issue, list_labels, create_issue, comment_issue, update_issue, close_issue) for subsequent steps.',
      inputSchema: z.object({}),
      execute: async () => {
        activated = true;
        trace.emit('issue_tools_activated', {
          repo: context.repo,
          pr_number: context.prNumber,
          max_issues_per_pr: maxIssuesPerPr,
        });
        return {
          ok: true,
          activated: true,
          max_issues_per_pr: maxIssuesPerPr,
          unlocked_tools: [...ISSUE_TOOL_NAMES],
          skill: issueSkill,
        };
      },
    }),

    list_issues: createTool({
      id: 'list_issues',
      description: 'Inspect existing repository issues to avoid creating duplicates before creating a new issue.',
      inputSchema: z.object({
        state: z.enum(['open', 'closed', 'all']).default('open'),
        labels: z.array(z.string().trim().min(1)).optional(),
        limit: z.number().int().min(1).max(100).default(30),
      }),
      execute: ({ state, labels, limit }) => runIssueAction('list_issues', async adapter => {
        const issues = await adapter.listIssues(context.projectId, {
          state,
          ...(labels?.length ? { labels: normalizeLabels(labels) } : {}),
          limit,
        });
        return { ok: true, count: issues.length, issues };
      }),
    }),

    get_issue: createTool({
      id: 'get_issue',
      description: 'Read one repository issue in detail, optionally including its comments.',
      inputSchema: z.object({
        issue_number: z.number().int().positive(),
        include_comments: z.boolean().default(true),
      }),
      execute: ({ issue_number, include_comments }) => runIssueAction('get_issue', async adapter => {
        const issue = await adapter.getIssue(context.projectId, issue_number, { includeComments: include_comments });
        return { ok: true, issue };
      }),
    }),

    list_labels: createTool({
      id: 'list_labels',
      description: 'List existing repository labels so you can reuse existing labels when appropriate.',
      inputSchema: z.object({}),
      execute: () => runIssueAction('list_labels', async adapter => {
        const labels = await adapter.listLabels(context.projectId);
        return { ok: true, count: labels.length, labels };
      }),
    }),

    create_issue: createTool({
      id: 'create_issue',
      description: 'Create a repository issue linked to the current PR. Always inspect existing issues and labels first, and respect the per-PR limit.',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(256),
        body: z.string().trim().min(1),
        labels: z.array(z.string().trim().min(1)).optional(),
        link_to_pr: z.enum(['closes', 'related']).default('related'),
        path: z.string().trim().min(1).optional(),
        line: z.number().int().positive().optional(),
        fingerprint_key: z.string().trim().min(1).optional(),
      }),
      execute: input => enqueueCreate(() => runIssueAction('create_issue', async adapter => {
        const fingerprint = computeIssueFingerprint({
          title: input.title,
          path: input.path,
          line: input.line,
          key: input.fingerprint_key,
        });
        const existingLinked = await adapter.listLinkedIssues(context.projectId, context.prNumber, { state: 'all' });
        const duplicate = existingLinked.find(
          issue => issue.state === 'open' && issue.marker.fingerprint === fingerprint,
        );
        if (duplicate || createdFingerprints.has(fingerprint)) {
          return {
            ok: false,
            error_code: 'duplicate_issue',
            message: duplicate
              ? `An open PatchPaw issue with the same fingerprint already exists for PR #${context.prNumber} (#${duplicate.number}). Prefer comment_issue instead.`
              : `A PatchPaw issue with the same fingerprint was already created in this run for PR #${context.prNumber}.`,
            ...(duplicate ? { existing_issue_number: duplicate.number, existing_issue_url: duplicate.url } : {}),
          };
        }

        const knownIssueNumbers = new Set<number>(existingLinked.map(issue => issue.number));
        for (const num of createdIssueNumbers) knownIssueNumbers.add(num);
        if (knownIssueNumbers.size >= maxIssuesPerPr) {
          return {
            ok: false,
            error_code: 'issue_limit_reached',
            message: `Per-PR PatchPaw issue limit (${maxIssuesPerPr}) reached (${knownIssueNumbers.size}/${maxIssuesPerPr}). Summarize remaining findings in your final response instead.`,
            limit: maxIssuesPerPr,
            current_count: knownIssueNumbers.size,
          };
        }

        const normalizedLabels = normalizeLabels(input.labels);
        const formattedBody = formatPatchPawIssueBody({
          body: input.body,
          prNumber: context.prNumber,
          repo: context.repo,
          linkMode: input.link_to_pr,
          fingerprint,
          title: input.title,
          commitSha: context.commitSha,
          prUrl: context.prUrl,
        });

        const created = await adapter.createIssue(context.projectId, {
          title: input.title,
          body: formattedBody,
          ...(normalizedLabels ? { labels: normalizedLabels } : {}),
        });
        createdIssueNumbers.add(created.number);
        createdFingerprints.add(fingerprint);
        trace.emit('issue_created', {
          repo: context.repo,
          pr_number: context.prNumber,
          issue_number: created.number,
          link_to_pr: input.link_to_pr,
          fingerprint,
        });

        if (input.link_to_pr === 'closes') {
          try {
            const linkResult = await adapter.linkIssuesToChangeRequest(context.projectId, context.prNumber, [created.number]);
            return {
              ok: true,
              issue: created,
              link_to_pr: input.link_to_pr,
              pr_body_linked: linkResult.updated,
              linked_issue_numbers: linkResult.linkedIssueNumbers,
            };
          } catch (linkError) {
            const classifiedLinkError = classifyUnexpectedIssueError(linkError);
            trace.emit('issue_pr_link_failed', {
              repo: context.repo,
              pr_number: context.prNumber,
              issue_number: created.number,
              error_code: classifiedLinkError.error_code,
              status: classifiedLinkError.status ?? null,
            });
            return {
              ok: true,
              issue: created,
              link_to_pr: input.link_to_pr,
              pr_body_linked: false,
              link_warning: classifiedLinkError.message,
            };
          }
        }

        return {
          ok: true,
          issue: created,
          link_to_pr: input.link_to_pr,
          pr_body_linked: false,
        };
      })),
    }),

    comment_issue: createTool({
      id: 'comment_issue',
      description: 'Add a comment to an existing repository issue (preferred over creating duplicate issues).',
      inputSchema: z.object({
        issue_number: z.number().int().positive(),
        body: z.string().trim().min(1),
      }),
      execute: ({ issue_number, body }) => runIssueAction('comment_issue', async adapter => {
        const comment = await adapter.commentIssue(context.projectId, issue_number, body);
        return { ok: true, comment };
      }),
    }),

    update_issue: createTool({
      id: 'update_issue',
      description: 'Update an existing repository issue title, body, labels, or state.',
      inputSchema: z.object({
        issue_number: z.number().int().positive(),
        title: z.string().trim().min(1).max(256).optional(),
        body: z.string().trim().min(1).optional(),
        labels: z.array(z.string().trim().min(1)).optional(),
        add_labels: z.array(z.string().trim().min(1)).optional(),
        state: z.enum(['open', 'closed']).optional(),
        state_reason: z.enum(['completed', 'not_planned', 'duplicate', 'reopened']).optional(),
      }),
      execute: input => runIssueAction('update_issue', async adapter => {
        const issue = await adapter.updateIssue(context.projectId, input.issue_number, {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.labels !== undefined ? { labels: normalizeLabels(input.labels) ?? [] } : {}),
          ...(input.add_labels !== undefined ? { addLabels: normalizeLabels(input.add_labels) ?? [] } : {}),
          ...(input.state !== undefined ? { state: input.state } : {}),
          ...(input.state_reason !== undefined ? { stateReason: input.state_reason } : {}),
        });
        return { ok: true, issue };
      }),
    }),

    close_issue: createTool({
      id: 'close_issue',
      description: 'Close an existing repository issue with an optional explanatory comment.',
      inputSchema: z.object({
        issue_number: z.number().int().positive(),
        comment: z.string().trim().min(1).optional(),
        reason: z.enum(['completed', 'not_planned', 'duplicate']).default('completed'),
      }),
      execute: ({ issue_number, comment, reason }) => runIssueAction('close_issue', async adapter => {
        const issue = await adapter.closeIssue(context.projectId, issue_number, {
          ...(comment !== undefined ? { comment } : {}),
          reason,
        });
        return { ok: true, issue };
      }),
    }),
  };

  return {
    tools,
    maxIssuesPerPr,
    isActivated: () => activated,
  };
}
