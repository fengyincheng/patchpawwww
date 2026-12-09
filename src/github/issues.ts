import { createHash } from 'node:crypto';
import type { Octokit } from '@octokit/rest';
import {
  ScmIssueError,
  type PatchPawIssueMarker,
  type ScmCloseIssueInput,
  type ScmCloseLinkedIssuesResult,
  type ScmCloseUnmergedIssuesOptions,
  type ScmCreateIssueInput,
  type ScmIssue,
  type ScmIssueAdapter,
  type ScmIssueComment,
  type ScmIssueDetail,
  type ScmIssueLabel,
  type ScmIssueLinkMode,
  type ScmIssueState,
  type ScmIssueStateReason,
  type ScmLinkIssuesResult,
  type ScmLinkedIssue,
  type ScmListIssuesOptions,
  type ScmListLinkedIssuesOptions,
  type ScmUpdateIssueInput,
} from '../scm/types.ts';

export const PR_LINKED_ISSUES_START = '<!-- patchpaw:linked-issues:start -->';
export const PR_LINKED_ISSUES_END = '<!-- patchpaw:linked-issues:end -->';

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_PAGES = 10;
const PAGE_SIZE = 100;

export interface IssueFingerprintInput {
  title: string;
  path?: string;
  line?: number;
  key?: string;
}

export interface FormatPatchPawIssueBodyInput {
  body: string;
  prNumber: number;
  repo: string;
  linkMode: ScmIssueLinkMode;
  fingerprint?: string;
  title?: string;
  commitSha?: string;
  prUrl?: string;
}

function repositoryParts(projectId: string) {
  const parts = projectId.split('/');
  if (parts.length !== 2 || parts.some(part => !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part))) {
    throw new ScmIssueError('validation_failed', 'GitHub repository must be owner/name');
  }
  const [owner, repo] = parts;
  if (!owner || !repo) {
    throw new ScmIssueError('validation_failed', 'GitHub repository must be owner/name');
  }
  return { owner, repo, fullName: projectId };
}

function normalizeLabels(labels?: readonly string[]): string[] {
  if (!labels?.length) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of labels) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function normalizeIssueNumbers(numbers: readonly number[]): number[] {
  const seen = new Set<number>();
  const result: number[] = [];
  for (const num of numbers) {
    if (!Number.isSafeInteger(num) || num < 1 || seen.has(num)) continue;
    seen.add(num);
    result.push(num);
  }
  return result;
}

function mergeUniqueNumbers(existing: readonly number[], incoming: readonly number[]): number[] {
  return normalizeIssueNumbers([...existing, ...incoming]);
}

function sanitizeFingerprint(raw: string): string {
  const trimmed = raw.trim();
  if (/^[A-Za-z0-9_.-]{1,128}$/.test(trimmed)) return trimmed;
  return createHash('sha256').update(trimmed || 'issue', 'utf8').digest('hex').slice(0, 16);
}

/**
 * Computes a deterministic 16-character hex fingerprint for deduplicating
 * PatchPaw-created issues across retries and follow-up runs.
 */
export function computeIssueFingerprint(input: IssueFingerprintInput): string {
  const base = input.key?.trim()
    ? input.key.trim().toLowerCase().replace(/\s+/g, ' ')
    : [
        input.title.trim().toLowerCase().replace(/\s+/g, ' '),
        input.path?.trim() ?? '',
        input.line !== undefined ? String(input.line) : '',
      ].filter(Boolean).join('|');
  return createHash('sha256').update(base || 'issue', 'utf8').digest('hex').slice(0, 16);
}

/**
 * Builds the hidden HTML marker embedded in PatchPaw-created issue bodies.
 */
export function buildIssueMarker(marker: PatchPawIssueMarker): string {
  if (!Number.isSafeInteger(marker.prNumber) || marker.prNumber < 1) {
    throw new ScmIssueError('validation_failed', 'Source PR number must be a positive integer');
  }
  const repo = marker.repo.trim();
  if (!repo || /[\s>]/.test(repo)) {
    throw new ScmIssueError('validation_failed', 'Repository name for issue marker must not be empty or contain spaces');
  }
  if (marker.linkMode !== 'closes' && marker.linkMode !== 'related') {
    throw new ScmIssueError('validation_failed', `Invalid issue link mode: ${String(marker.linkMode)}`);
  }
  const fp = sanitizeFingerprint(marker.fingerprint);
  return `<!-- patchpaw:issue pr=${marker.prNumber} repo=${repo} mode=${marker.linkMode} fp=${fp} -->`;
}

/**
 * Extracts the PatchPaw metadata marker from an issue body, or returns null
 * if no valid marker is present.
 */
export function parseIssueMarker(body: string | null | undefined): PatchPawIssueMarker | null {
  if (!body) return null;
  const match = /<!--\s*patchpaw:issue\s+([^\n]*?)\s*-->/.exec(body);
  if (!match?.[1]) return null;
  const attrs = match[1];
  const prMatch = /(?:^|\s)pr=(\d+)(?=$|\s)/.exec(attrs);
  const repoMatch = /(?:^|\s)repo=([^\s>]+)(?=$|\s)/.exec(attrs);
  const modeMatch = /(?:^|\s)mode=(closes|related)(?=$|\s)/.exec(attrs);
  const fpMatch = /(?:^|\s)fp=([A-Za-z0-9_.-]+)(?=$|\s)/.exec(attrs);
  if (!prMatch?.[1] || !repoMatch?.[1] || !modeMatch?.[1] || !fpMatch?.[1]) return null;
  const prNumber = Number(prMatch[1]);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  return {
    prNumber,
    repo: repoMatch[1],
    linkMode: modeMatch[1] as ScmIssueLinkMode,
    fingerprint: fpMatch[1],
  };
}

/**
 * Formats an issue body with a human-readable reference to the source PR and
 * commit SHA, plus the hidden PatchPaw HTML marker for linking and dedup.
 */
export function formatPatchPawIssueBody(input: FormatPatchPawIssueBodyInput): string {
  const fingerprint = input.fingerprint?.trim() || computeIssueFingerprint({ title: input.title ?? input.body });
  const marker = buildIssueMarker({
    prNumber: input.prNumber,
    repo: input.repo,
    linkMode: input.linkMode,
    fingerprint,
  });
  const prRef = input.prUrl ? `[#${input.prNumber}](${input.prUrl})` : `#${input.prNumber}`;
  const commitPart = input.commitSha?.trim() ? ` at commit \`${input.commitSha.trim()}\`` : '';
  const referenceLine = `_Tracked by PatchPaw from PR ${prRef} in \`${input.repo}\`${commitPart} (link mode: \`${input.linkMode}\`)._`;
  const cleanedBody = input.body
    .replace(/\n*(?:---\n_Tracked by PatchPaw from PR [^\n]*\n)?<!--\s*patchpaw:issue\s+[^\n]*?-->\s*/g, '')
    .trimEnd();
  const footer = `---\n${referenceLine}\n${marker}`;
  return cleanedBody ? `${cleanedBody}\n\n${footer}` : footer;
}

/**
 * Parses issue numbers listed inside the PR body's managed linked-issues block.
 */
export function parsePrLinkedIssuesBlock(body: string | null | undefined): number[] {
  if (!body) return [];
  const startIdx = body.indexOf(PR_LINKED_ISSUES_START);
  if (startIdx === -1) return [];
  const contentStart = startIdx + PR_LINKED_ISSUES_START.length;
  const endIdx = body.indexOf(PR_LINKED_ISSUES_END, contentStart);
  if (endIdx === -1) return [];
  const blockContent = body.slice(contentStart, endIdx);
  const numbers: number[] = [];
  for (const line of blockContent.split(/\r?\n/)) {
    const match = /^\s*(?:closes|fixes|resolves)\s+#(\d+)\s*$/i.exec(line);
    if (!match?.[1]) continue;
    numbers.push(Number(match[1]));
  }
  return normalizeIssueNumbers(numbers);
}

/**
 * Safely upserts the fenced linked-issues block at the end of a PR body
 * without modifying the PR author's original description.
 */
export function upsertPrLinkedIssuesBlock(
  currentBody: string | null | undefined,
  issueNumbers: readonly number[],
  options: { replace?: boolean } = {},
): string {
  const raw = currentBody ?? '';
  const incoming = normalizeIssueNumbers(issueNumbers);
  const startIdx = raw.indexOf(PR_LINKED_ISSUES_START);
  const endIdx = startIdx !== -1
    ? raw.indexOf(PR_LINKED_ISSUES_END, startIdx + PR_LINKED_ISSUES_START.length)
    : -1;
  const hasExistingBlock = startIdx !== -1 && endIdx !== -1;
  const existing = hasExistingBlock ? parsePrLinkedIssuesBlock(raw) : [];
  const finalNumbers = options.replace ? incoming : mergeUniqueNumbers(existing, incoming);

  if (!finalNumbers.length) {
    if (!hasExistingBlock || !options.replace) return raw;
    const before = raw.slice(0, startIdx).replace(/\s+$/, '');
    const after = raw.slice(endIdx + PR_LINKED_ISSUES_END.length).replace(/^\s+/, '');
    if (before && after) return `${before}\n\n${after}`;
    return before || after;
  }

  const block = [
    PR_LINKED_ISSUES_START,
    ...finalNumbers.map(num => `Closes #${num}`),
    PR_LINKED_ISSUES_END,
  ].join('\n');

  if (hasExistingBlock) {
    const before = raw.slice(0, startIdx);
    const after = raw.slice(endIdx + PR_LINKED_ISSUES_END.length);
    return `${before}${block}${after}`;
  }

  if (!raw.trim()) return block;
  return `${raw.replace(/\s+$/, '')}\n\n${block}`;
}

/**
 * Classifies Octokit / HTTP errors into a structured ScmIssueError so callers
 * can distinguish missing GitHub App permissions (403) from rate limits, 404s,
 * validation failures, or transient errors without crashing runs.
 */
export function classifyGitHubIssueError(error: unknown, requiredPermission = 'Issues: Read and write'): ScmIssueError {
  if (error instanceof ScmIssueError) return error;
  const record = (typeof error === 'object' && error !== null ? error : {}) as {
    status?: unknown;
    message?: unknown;
    response?: { status?: unknown; headers?: Record<string, unknown>; data?: { message?: unknown } };
  };
  const status = typeof record.status === 'number'
    ? record.status
    : typeof record.response?.status === 'number'
      ? record.response.status
      : undefined;
  const rawMessage = error instanceof Error
    ? error.message
    : typeof record.message === 'string'
      ? record.message
      : typeof record.response?.data?.message === 'string'
        ? record.response.data.message
        : String(error);
  const headers = record.response?.headers;
  const rateLimitRemaining = headers?.['x-ratelimit-remaining'];
  if (
    status === 429
    || (status === 403 && (/rate limit/i.test(rawMessage) || rateLimitRemaining === '0' || rateLimitRemaining === 0))
  ) {
    return new ScmIssueError('rate_limited', rawMessage, status);
  }
  if (status === 403 || status === 401) {
    return new ScmIssueError(
      'permission_denied',
      `${rawMessage} (requires GitHub App permission: ${requiredPermission})`,
      status,
      requiredPermission,
    );
  }
  if (status === 404 || status === 410) {
    return new ScmIssueError('not_found', rawMessage, status);
  }
  if (status === 422) {
    return new ScmIssueError('validation_failed', rawMessage, status);
  }
  return new ScmIssueError('remote_error', rawMessage, status);
}

type RawGitHubLabel = string | { name?: string | null };

interface RawGitHubIssue {
  number: number;
  title?: string | null;
  body?: string | null;
  state: string;
  state_reason?: string | null;
  labels?: RawGitHubLabel[];
  html_url?: string | null;
  user?: { id?: number | string | null; login?: string | null } | null;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  comments?: number;
  pull_request?: unknown;
}

interface RawGitHubComment {
  id: number;
  body?: string | null;
  html_url?: string | null;
  created_at?: string;
  user?: { id?: number | string | null; login?: string | null } | null;
}

function mapStateReason(value: string | null | undefined): ScmIssueStateReason | null {
  if (value === 'completed' || value === 'not_planned' || value === 'duplicate' || value === 'reopened') {
    return value;
  }
  return null;
}

function mapGitHubIssue(raw: RawGitHubIssue): ScmIssue {
  const labels = (raw.labels ?? [])
    .map(label => (typeof label === 'string' ? label : label?.name ?? ''))
    .filter(Boolean);
  const state: ScmIssueState = raw.state === 'closed' ? 'closed' : 'open';
  return {
    number: raw.number,
    title: raw.title ?? '',
    body: raw.body ?? '',
    state,
    stateReason: mapStateReason(raw.state_reason),
    labels,
    url: raw.html_url ?? '',
    author: {
      id: raw.user?.id !== undefined && raw.user?.id !== null ? String(raw.user.id) : null,
      login: raw.user?.login ?? '',
    },
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    closedAt: raw.closed_at ?? null,
    commentsCount: raw.comments,
  };
}

function mapGitHubComment(raw: RawGitHubComment): ScmIssueComment {
  return {
    id: raw.id,
    author: raw.user?.login ?? '',
    authorId: raw.user?.id !== undefined && raw.user?.id !== null ? String(raw.user.id) : '',
    body: raw.body ?? '',
    url: raw.html_url ?? '',
    createdAt: raw.created_at,
  };
}

async function fetchRepoIssues(
  client: Octokit,
  owner: string,
  repo: string,
  options: { state?: 'open' | 'closed' | 'all'; labels?: string[]; limit?: number },
): Promise<ScmIssue[]> {
  const state = options.state ?? 'open';
  const labels = normalizeLabels(options.labels);
  const limit = options.limit ?? DEFAULT_LIST_LIMIT;
  const collected: ScmIssue[] = [];

  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const { data } = await client.rest.issues.listForRepo({
      owner,
      repo,
      state,
      ...(labels.length ? { labels: labels.join(',') } : {}),
      sort: 'updated',
      direction: 'desc',
      per_page: PAGE_SIZE,
      page,
    });
    for (const item of data as RawGitHubIssue[]) {
      // GitHub's issues endpoint returns both issues and PRs; exclude PRs.
      if (item.pull_request) continue;
      collected.push(mapGitHubIssue(item));
      if (collected.length >= limit) return collected;
    }
    if (data.length < PAGE_SIZE) break;
  }
  return collected;
}

async function fetchIssueComments(client: Octokit, owner: string, repo: string, issueNumber: number): Promise<ScmIssueComment[]> {
  const comments: ScmIssueComment[] = [];
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const { data } = await client.rest.issues.listComments({
      owner,
      repo,
      issue_number: issueNumber,
      per_page: PAGE_SIZE,
      page,
    });
    for (const item of data as RawGitHubComment[]) {
      comments.push(mapGitHubComment(item));
    }
    if (data.length < PAGE_SIZE) break;
  }
  return comments;
}

export function createGitHubIssueAdapter(client: Octokit): ScmIssueAdapter {
  const adapter: ScmIssueAdapter = {
    async listIssues(projectId: string, options: ScmListIssuesOptions = {}): Promise<ScmIssue[]> {
      const { owner, repo } = repositoryParts(projectId);
      try {
        return await fetchRepoIssues(client, owner, repo, options);
      } catch (error) {
        throw classifyGitHubIssueError(error, 'Issues: Read');
      }
    },

    async getIssue(projectId: string, issueNumber: number, options: { includeComments?: boolean } = {}): Promise<ScmIssueDetail> {
      const { owner, repo } = repositoryParts(projectId);
      try {
        const { data } = await client.rest.issues.get({ owner, repo, issue_number: issueNumber });
        const raw = data as RawGitHubIssue;
        if (raw.pull_request) {
          throw new ScmIssueError('not_found', `Issue #${issueNumber} is a pull request, not an issue`, 404);
        }
        const issue = mapGitHubIssue(raw);
        const comments = options.includeComments === false
          ? []
          : await fetchIssueComments(client, owner, repo, issueNumber);
        return { ...issue, comments };
      } catch (error) {
        throw classifyGitHubIssueError(error, 'Issues: Read');
      }
    },

    async listLabels(projectId: string): Promise<ScmIssueLabel[]> {
      const { owner, repo } = repositoryParts(projectId);
      try {
        const labels: ScmIssueLabel[] = [];
        for (let page = 1; page <= MAX_LIST_PAGES; page++) {
          const { data } = await client.rest.issues.listLabelsForRepo({
            owner,
            repo,
            per_page: PAGE_SIZE,
            page,
          });
          for (const item of data) {
            labels.push({
              name: item.name,
              color: item.color,
              description: item.description ?? null,
            });
          }
          if (data.length < PAGE_SIZE) break;
        }
        return labels;
      } catch (error) {
        throw classifyGitHubIssueError(error, 'Issues: Read');
      }
    },

    async createIssue(projectId: string, input: ScmCreateIssueInput): Promise<ScmIssue> {
      const { owner, repo } = repositoryParts(projectId);
      const title = input.title.trim();
      if (!title) {
        throw new ScmIssueError('validation_failed', 'Issue title must not be empty', 422);
      }
      const labels = normalizeLabels(input.labels);
      try {
        const { data } = await client.rest.issues.create({
          owner,
          repo,
          title,
          body: input.body,
          ...(labels.length ? { labels } : {}),
        });
        return mapGitHubIssue(data as RawGitHubIssue);
      } catch (error) {
        throw classifyGitHubIssueError(error, 'Issues: Read and write');
      }
    },

    async commentIssue(projectId: string, issueNumber: number, body: string): Promise<ScmIssueComment> {
      const { owner, repo } = repositoryParts(projectId);
      const trimmed = body.trim();
      if (!trimmed) {
        throw new ScmIssueError('validation_failed', 'Issue comment body must not be empty', 422);
      }
      try {
        const { data } = await client.rest.issues.createComment({
          owner,
          repo,
          issue_number: issueNumber,
          body,
        });
        return mapGitHubComment(data as RawGitHubComment);
      } catch (error) {
        throw classifyGitHubIssueError(error, 'Issues: Read and write');
      }
    },

    async updateIssue(projectId: string, issueNumber: number, input: ScmUpdateIssueInput): Promise<ScmIssue> {
      const { owner, repo } = repositoryParts(projectId);
      const normalizedAddLabels = normalizeLabels(input.addLabels);
      const hasPatchFields =
        input.title !== undefined
        || input.body !== undefined
        || input.labels !== undefined
        || input.state !== undefined
        || input.stateReason !== undefined;

      if (!hasPatchFields && !normalizedAddLabels.length) {
        return adapter.getIssue(projectId, issueNumber, { includeComments: false });
      }

      try {
        let updatedIssue: ScmIssue | null = null;
        if (hasPatchFields) {
          let nextBody = input.body;
          if (nextBody !== undefined && !parseIssueMarker(nextBody)) {
            try {
              const { data: existing } = await client.rest.issues.get({
                owner,
                repo,
                issue_number: issueNumber,
              });
              const existingMarker = parseIssueMarker((existing as RawGitHubIssue).body);
              if (existingMarker) {
                const trimmed = nextBody.trimEnd();
                const markerLine = buildIssueMarker(existingMarker);
                nextBody = trimmed ? `${trimmed}\n\n${markerLine}` : markerLine;
              }
            } catch {
              // Best-effort marker preservation; proceed with update if pre-read fails.
            }
          }
          const { data } = await client.rest.issues.update({
            owner,
            repo,
            issue_number: issueNumber,
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(nextBody !== undefined ? { body: nextBody } : {}),
            ...(input.state !== undefined ? { state: input.state } : {}),
            ...(input.stateReason !== undefined ? { state_reason: input.stateReason } : {}),
            ...(input.labels !== undefined ? { labels: normalizeLabels(input.labels) } : {}),
          });
          updatedIssue = mapGitHubIssue(data as RawGitHubIssue);
        }

        if (normalizedAddLabels.length) {
          // Never pass an empty array to addLabels: GitHub removes all labels when labels=[].
          const { data: addedLabels } = await client.rest.issues.addLabels({
            owner,
            repo,
            issue_number: issueNumber,
            labels: normalizedAddLabels,
          });
          if (updatedIssue && Array.isArray(addedLabels)) {
            const labelNames = addedLabels
              .map(label => (typeof label === 'string' ? label : label?.name ?? ''))
              .filter(Boolean);
            if (labelNames.length) {
              updatedIssue = { ...updatedIssue, labels: labelNames };
            }
          }
          if (!updatedIssue) {
            return await adapter.getIssue(projectId, issueNumber, { includeComments: false });
          }
        }

        return updatedIssue!;
      } catch (error) {
        throw classifyGitHubIssueError(error, 'Issues: Read and write');
      }
    },

    async closeIssue(projectId: string, issueNumber: number, input: ScmCloseIssueInput = {}): Promise<ScmIssue> {
      if (input.comment?.trim()) {
        await adapter.commentIssue(projectId, issueNumber, input.comment);
      }
      return adapter.updateIssue(projectId, issueNumber, {
        state: 'closed',
        stateReason: input.reason ?? 'completed',
      });
    },

    async linkIssuesToChangeRequest(projectId: string, changeRequestNumber: number, issueNumbers: number[]): Promise<ScmLinkIssuesResult> {
      const { owner, repo } = repositoryParts(projectId);
      const normalized = normalizeIssueNumbers(issueNumbers);
      if (!normalized.length) {
        return { updated: false, linkedIssueNumbers: [] };
      }
      try {
        const { data: pr } = await client.rest.pulls.get({
          owner,
          repo,
          pull_number: changeRequestNumber,
        });
        const currentBody = pr.body ?? '';
        const nextBody = upsertPrLinkedIssuesBlock(currentBody, normalized);
        const linkedIssueNumbers = parsePrLinkedIssuesBlock(nextBody);
        if (nextBody === currentBody) {
          return { updated: false, linkedIssueNumbers };
        }
        await client.rest.pulls.update({
          owner,
          repo,
          pull_number: changeRequestNumber,
          body: nextBody,
        });
        return { updated: true, linkedIssueNumbers };
      } catch (error) {
        throw classifyGitHubIssueError(error, 'Pull requests: Read and write');
      }
    },

    async listLinkedIssues(projectId: string, changeRequestNumber: number, options: ScmListLinkedIssuesOptions = {}): Promise<ScmLinkedIssue[]> {
      const { owner, repo, fullName } = repositoryParts(projectId);
      let issues: ScmIssue[];
      try {
        issues = await fetchRepoIssues(client, owner, repo, {
          state: options.state ?? 'all',
          limit: MAX_LIST_PAGES * PAGE_SIZE,
        });
      } catch (error) {
        throw classifyGitHubIssueError(error, 'Issues: Read');
      }
      const matched: ScmLinkedIssue[] = [];
      for (const issue of issues) {
        const marker = parseIssueMarker(issue.body);
        if (!marker) continue;
        if (marker.prNumber !== changeRequestNumber) continue;
        if (marker.repo.toLowerCase() !== fullName.toLowerCase()) continue;
        if (options.linkMode && marker.linkMode !== options.linkMode) continue;
        matched.push({ ...issue, marker });
      }
      return matched;
    },

    async closeUnmergedChangeRequestIssues(
      projectId: string,
      changeRequestNumber: number,
      options: ScmCloseUnmergedIssuesOptions = {},
    ): Promise<ScmCloseLinkedIssuesResult> {
      const { owner, repo } = repositoryParts(projectId);
      const closed: number[] = [];
      const errors: ScmCloseLinkedIssuesResult['errors'] = [];
      const targetIssueNumbers: number[] = [];

      // Fast, authoritative path: read the PatchPaw managed `Closes #N` block from the PR body
      // so high-activity repos never miss linked issues due to repository-wide pagination limits.
      let usedManagedBlock = false;
      try {
        const { data: pr } = await client.rest.pulls.get({
          owner,
          repo,
          pull_number: changeRequestNumber,
        });
        const blockIssues = parsePrLinkedIssuesBlock(pr.body);
        if (blockIssues.length > 0) {
          usedManagedBlock = true;
          for (const issueNumber of blockIssues) {
            try {
              const issue = await adapter.getIssue(projectId, issueNumber, { includeComments: false });
              if (issue.state === 'open') {
                targetIssueNumbers.push(issue.number);
              }
            } catch (error) {
              const classified = classifyGitHubIssueError(error, 'Issues: Read');
              if (classified.code !== 'not_found') {
                errors.push({
                  issueNumber,
                  code: classified.code,
                  message: classified.message,
                  status: classified.status,
                  missingPermission: classified.missingPermission,
                });
              }
            }
          }
        }
      } catch {
        // Fall back to marker scan if PR body lookup fails.
      }

      if (!usedManagedBlock) {
        try {
          const linkedOpen = await adapter.listLinkedIssues(projectId, changeRequestNumber, {
            linkMode: 'closes',
            state: 'open',
          });
          for (const issue of linkedOpen) {
            targetIssueNumbers.push(issue.number);
          }
        } catch (error) {
          const classified = classifyGitHubIssueError(error, 'Issues: Read');
          errors.push({
            code: classified.code,
            message: classified.message,
            status: classified.status,
            missingPermission: classified.missingPermission,
          });
          return { ok: false, closed, errors };
        }
      }

      const comment = options.comment?.trim()
        || `Closing this issue automatically because source PR #${changeRequestNumber} was closed without being merged.`;
      const reason = options.reason ?? 'not_planned';

      for (const issueNumber of normalizeIssueNumbers(targetIssueNumbers)) {
        try {
          await adapter.closeIssue(projectId, issueNumber, { comment, reason });
          closed.push(issueNumber);
        } catch (error) {
          const classified = classifyGitHubIssueError(error, 'Issues: Read and write');
          errors.push({
            issueNumber,
            code: classified.code,
            message: classified.message,
            status: classified.status,
            missingPermission: classified.missingPermission,
          });
        }
      }

      return { ok: errors.length === 0, closed, errors };
    },
  };

  return adapter;
}

/**
 * Convenience helper for GitHub webhook handlers to auto-close open
 * `closes`-linked PatchPaw issues when a PR is closed without being merged.
 */
export async function closeUnmergedPrLinkedIssues(
  client: Octokit,
  fullName: string,
  prNumber: number,
  options?: ScmCloseUnmergedIssuesOptions,
): Promise<ScmCloseLinkedIssuesResult> {
  return createGitHubIssueAdapter(client).closeUnmergedChangeRequestIssues(fullName, prNumber, options);
}
