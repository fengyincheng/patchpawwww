import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Octokit } from '@octokit/rest';
import { GitHubAdapter } from '../src/scm/github/adapter.ts';
import { GitLabAdapter } from '../src/scm/gitlab/adapter.ts';
import { isScmIssueError, type ScmAdapter } from '../src/scm/types.ts';
import {
  PR_LINKED_ISSUES_END,
  PR_LINKED_ISSUES_START,
  buildIssueMarker,
  classifyGitHubIssueError,
  closeUnmergedPrLinkedIssues,
  computeIssueFingerprint,
  formatPatchPawIssueBody,
  parseIssueMarker,
  parsePrLinkedIssuesBlock,
  upsertPrLinkedIssuesBlock,
} from '../src/github/issues.ts';

interface FixtureOptions {
  prBody?: string;
  labels?: Array<{ name: string; color?: string; description?: string | null }>;
  issues?: Array<Record<string, any>>;
  commentsByIssue?: Record<number, Array<Record<string, any>>>;
  failRoute?: (method: string, path: string, body?: any) => { status: number; data: unknown; headers?: Record<string, string> } | null;
}

function createGitHubFixture(options: FixtureOptions = {}) {
  const calls: Array<{ method: string; path: string; query: string; body?: any }> = [];
  const repoLabels = new Map<string, { name: string; color: string; description: string | null }>(
    (options.labels ?? []).map(l => [l.name.toLowerCase(), { name: l.name, color: l.color ?? 'ededed', description: l.description ?? null }]),
  );
  const issues: Array<Record<string, any>> = (options.issues ?? []).map(issue => ({ ...issue }));
  const commentsByIssue = new Map<number, Array<Record<string, any>>>(
    Object.entries(options.commentsByIssue ?? {}).map(([num, list]) => [Number(num), list.map(c => ({ ...c }))]),
  );
  let nextIssueNumber = issues.reduce((max, item) => Math.max(max, Number(item.number ?? 0)), 100) + 1;
  let nextCommentId = 500;
  const pullRequests = new Map<number, { number: number; body: string }>([
    [42, { number: 42, body: options.prBody ?? 'Original PR description.' }],
  ]);

  const jsonResponse = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });

  const client = new Octokit({
    request: {
      fetch: async (url: string | URL | Request, init?: RequestInit) => {
        const parsed = new URL(String(url));
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = parsed.pathname;
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, path, query: parsed.search, body });

        const failure = options.failRoute?.(method, path, body);
        if (failure) {
          return jsonResponse(failure.data, failure.status, failure.headers);
        }

        if (method === 'GET' && path === '/repos/owner/repo/labels') {
          return jsonResponse([...repoLabels.values()]);
        }

        if (method === 'GET' && path === '/repos/owner/repo/issues') {
          const state = parsed.searchParams.get('state') ?? 'open';
          const labelFilter = parsed.searchParams.get('labels')?.split(',').filter(Boolean) ?? [];
          const perPage = Number(parsed.searchParams.get('per_page') ?? 30);
          const page = Number(parsed.searchParams.get('page') ?? 1);
          const filtered = issues.filter(item => {
            if (state !== 'all' && item.state !== state) return false;
            if (labelFilter.length) {
              const names = (item.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name));
              if (!labelFilter.every(req => names.includes(req))) return false;
            }
            return true;
          });
          const start = (page - 1) * perPage;
          return jsonResponse(filtered.slice(start, start + perPage));
        }

        const issueMatch = /^\/repos\/owner\/repo\/issues\/(\d+)$/.exec(path);
        if (issueMatch && method === 'GET') {
          const num = Number(issueMatch[1]);
          const found = issues.find(item => item.number === num);
          if (!found) return jsonResponse({ message: 'Not Found' }, 404);
          return jsonResponse(found);
        }

        if (issueMatch && method === 'PATCH') {
          const num = Number(issueMatch[1]);
          const found = issues.find(item => item.number === num);
          if (!found) return jsonResponse({ message: 'Not Found' }, 404);
          if (body.title !== undefined) found.title = body.title;
          if (body.body !== undefined) found.body = body.body;
          if (body.state !== undefined) found.state = body.state;
          if (body.state_reason !== undefined) found.state_reason = body.state_reason;
          if (body.labels !== undefined) {
            found.labels = body.labels.map((name: string) => {
              if (!repoLabels.has(name.toLowerCase())) {
                repoLabels.set(name.toLowerCase(), { name, color: '0e8a16', description: null });
              }
              return { name };
            });
          }
          return jsonResponse(found);
        }

        if (method === 'POST' && path === '/repos/owner/repo/issues') {
          const num = nextIssueNumber++;
          const labelObjects = (body.labels ?? []).map((name: string) => {
            if (!repoLabels.has(name.toLowerCase())) {
              repoLabels.set(name.toLowerCase(), { name, color: '0e8a16', description: null });
            }
            return { name };
          });
          const created = {
            number: num,
            title: body.title,
            body: body.body ?? '',
            state: 'open',
            state_reason: null,
            labels: labelObjects,
            html_url: `https://github.com/owner/repo/issues/${num}`,
            user: { id: 99, login: 'patchpaw[bot]' },
            created_at: '2026-12-08T17:00:00Z',
            updated_at: '2026-12-08T17:00:00Z',
            closed_at: null,
            comments: 0,
          };
          issues.push(created);
          return jsonResponse(created, 201);
        }

        const labelsMatch = /^\/repos\/owner\/repo\/issues\/(\d+)\/labels$/.exec(path);
        if (labelsMatch && method === 'POST') {
          const num = Number(labelsMatch[1]);
          const found = issues.find(item => item.number === num);
          if (!found) return jsonResponse({ message: 'Not Found' }, 404);
          const existingNames = new Set((found.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name)));
          for (const name of (body.labels ?? []) as string[]) {
            if (!repoLabels.has(name.toLowerCase())) {
              repoLabels.set(name.toLowerCase(), { name, color: '0e8a16', description: null });
            }
            if (!existingNames.has(name)) {
              existingNames.add(name);
              found.labels = [...(found.labels ?? []), { name }];
            }
          }
          return jsonResponse(found.labels);
        }

        const commentsMatch = /^\/repos\/owner\/repo\/issues\/(\d+)\/comments$/.exec(path);
        if (commentsMatch && method === 'GET') {
          const num = Number(commentsMatch[1]);
          return jsonResponse(commentsByIssue.get(num) ?? []);
        }
        if (commentsMatch && method === 'POST') {
          const num = Number(commentsMatch[1]);
          const comment = {
            id: nextCommentId++,
            body: body.body,
            html_url: `https://github.com/owner/repo/issues/${num}#issuecomment-${nextCommentId}`,
            user: { id: 99, login: 'patchpaw[bot]' },
            created_at: '2026-12-08T17:01:00Z',
          };
          const list = commentsByIssue.get(num) ?? [];
          list.push(comment);
          commentsByIssue.set(num, list);
          return jsonResponse(comment, 201);
        }

        const prMatch = /^\/repos\/owner\/repo\/pulls\/(\d+)$/.exec(path);
        if (prMatch && method === 'GET') {
          const num = Number(prMatch[1]);
          const pr = pullRequests.get(num);
          if (!pr) return jsonResponse({ message: 'Not Found' }, 404);
          return jsonResponse(pr);
        }
        if (prMatch && method === 'PATCH') {
          const num = Number(prMatch[1]);
          const pr = pullRequests.get(num);
          if (!pr) return jsonResponse({ message: 'Not Found' }, 404);
          if (body.body !== undefined) pr.body = body.body;
          return jsonResponse(pr);
        }

        return jsonResponse({ message: `Unhandled ${method} ${path}` }, 404);
      },
    },
  });

  return { client, calls, issues, repoLabels, commentsByIssue, pullRequests };
}

test('GitHubAdapter exposes issues capability while GitLabAdapter leaves issues undefined', () => {
  const { client } = createGitHubFixture();
  const gh = new GitHubAdapter(client, 'patchpaw[bot]');
  assert.ok(gh.issues, 'GitHubAdapter must wire issues');

  const gl: ScmAdapter = new GitLabAdapter({
    id: 'gitlab-1',
    kind: 'gitlab',
    instanceUrl: 'https://gitlab.example.com',
    credentialRef: null,
    webhookMode: 'secret',
    webhookSecretRef: null,
    botUserId: '1',
    botLogin: 'patchpaw',
    projectIds: ['1'],
    enabled: true,
    createdAt: '',
    updatedAt: '',
  }, {} as any);
  assert.equal(gl.issues, undefined, 'GitLabAdapter must leave issues undefined');
});

test('listIssues filters out PR items and respects limit across pages', async () => {
  const fixture = createGitHubFixture({
    issues: [
      { number: 1, title: 'PR masquerading as issue', state: 'open', pull_request: { url: 'https://...' }, labels: [] },
      { number: 2, title: 'Real open bug', body: 'details', state: 'open', labels: [{ name: 'bug' }], html_url: 'https://github.com/owner/repo/issues/2', user: { id: 1, login: 'alice' } },
      { number: 3, title: 'Closed issue', state: 'closed', labels: [] },
      { number: 4, title: 'Second open issue', state: 'open', labels: [{ name: 'tech-debt' }] },
    ],
  });
  const adapter = new GitHubAdapter(fixture.client, 'patchpaw[bot]');

  const openIssues = await adapter.issues.listIssues('owner/repo', { state: 'open', limit: 10 });
  assert.deepEqual(openIssues.map(i => i.number), [2, 4]);
  assert.deepEqual(openIssues[0].labels, ['bug']);

  const limited = await adapter.issues.listIssues('owner/repo', { state: 'open', limit: 1 });
  assert.deepEqual(limited.map(i => i.number), [2]);
});

test('getIssue returns comments and rejects PR numbers', async () => {
  const fixture = createGitHubFixture({
    issues: [
      { number: 10, title: 'PR #10', state: 'open', pull_request: {} },
      { number: 11, title: 'Actual issue', body: 'Body', state: 'open', labels: ['bug'], user: { id: 7, login: 'bob' } },
    ],
    commentsByIssue: {
      11: [{ id: 1, body: 'First comment', html_url: 'https://...', user: { id: 8, login: 'carol' }, created_at: '2026-12-08T10:00:00Z' }],
    },
  });
  const adapter = new GitHubAdapter(fixture.client, 'patchpaw[bot]');

  const detail = await adapter.issues.getIssue('owner/repo', 11);
  assert.equal(detail.number, 11);
  assert.equal(detail.comments.length, 1);
  assert.equal(detail.comments[0].author, 'carol');

  const withoutComments = await adapter.issues.getIssue('owner/repo', 11, { includeComments: false });
  assert.deepEqual(withoutComments.comments, []);

  await assert.rejects(
    () => adapter.issues.getIssue('owner/repo', 10),
    err => isScmIssueError(err) && err.code === 'not_found',
  );
});

test('listLabels, createIssue (including new labels), commentIssue, updateIssue, and closeIssue work end-to-end', async () => {
  const fixture = createGitHubFixture({
    labels: [{ name: 'bug', color: 'd73a4a', description: 'Something is broken' }],
  });
  const adapter = new GitHubAdapter(fixture.client, 'patchpaw[bot]');

  const labels = await adapter.issues.listLabels('owner/repo');
  assert.equal(labels.length, 1);
  assert.equal(labels[0].name, 'bug');

  const created = await adapter.issues.createIssue('owner/repo', {
    title: 'Fix null pointer in parser',
    body: 'Repro details',
    labels: ['bug', 'new-custom-label', 'BUG'],
  });
  assert.equal(created.number, 101);
  assert.deepEqual(created.labels, ['bug', 'new-custom-label']);
  assert.ok(fixture.repoLabels.has('new-custom-label'), 'new label should be accepted and created on GitHub');

  const commented = await adapter.issues.commentIssue('owner/repo', 101, 'Investigating now.');
  assert.equal(commented.body, 'Investigating now.');

  const addedLabel = await adapter.issues.updateIssue('owner/repo', 101, { addLabels: ['priority-high'] });
  assert.deepEqual(addedLabel.labels, ['bug', 'new-custom-label', 'priority-high']);

  const updated = await adapter.issues.updateIssue('owner/repo', 101, {
    title: 'Fix null pointer in parser (updated)',
    labels: ['priority-high'],
  });
  assert.equal(updated.title, 'Fix null pointer in parser (updated)');
  assert.deepEqual(updated.labels, ['priority-high']);

  const closed = await adapter.issues.closeIssue('owner/repo', 101, {
    comment: 'Resolved in follow-up.',
    reason: 'completed',
  });
  assert.equal(closed.state, 'closed');
  assert.equal(closed.stateReason, 'completed');
  assert.equal(fixture.commentsByIssue.get(101)?.length, 2);
});

test('issue markers, fingerprints, and formatPatchPawIssueBody round-trip cleanly', () => {
  const fp1 = computeIssueFingerprint({ title: '  Missing   Null Check ', path: 'src/a.ts', line: 12 });
  const fp2 = computeIssueFingerprint({ title: 'missing null check', path: 'src/a.ts', line: 12 });
  assert.equal(fp1, fp2);

  const marker = buildIssueMarker({
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'closes',
    fingerprint: fp1,
  });
  assert.match(marker, /^<!-- patchpaw:issue /);
  assert.deepEqual(parseIssueMarker(marker), {
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'closes',
    fingerprint: fp1,
  });

  const sha = 'a'.repeat(40);
  const formatted = formatPatchPawIssueBody({
    body: 'Found an unhandled edge case in `parse()`.',
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'related',
    fingerprint: 'edge-case-parse',
    commitSha: sha,
    prUrl: 'https://github.com/owner/repo/pull/42',
  });
  assert.ok(formatted.includes('Found an unhandled edge case in `parse()`.'));
  assert.ok(formatted.includes('#42'));
  assert.ok(formatted.includes(sha));
  assert.deepEqual(parseIssueMarker(formatted), {
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'related',
    fingerprint: 'edge-case-parse',
  });
});

test('PR body managed block preserves author description, merges issues, and supports replace/removal', async () => {
  const original = '## Summary\n\nFixes race condition.\n\n## Notes\nKeep this intact.';
  const once = upsertPrLinkedIssuesBlock(original, [101]);
  assert.ok(once.startsWith(original));
  assert.ok(once.includes(PR_LINKED_ISSUES_START));
  assert.ok(once.includes('Closes #101'));
  assert.ok(once.includes(PR_LINKED_ISSUES_END));

  const twice = upsertPrLinkedIssuesBlock(once, [102, 101]);
  assert.deepEqual(parsePrLinkedIssuesBlock(twice), [101, 102]);
  assert.ok(twice.startsWith(original));

  const withTrailing = `${twice}\n\nAuthor postscript.`;
  const merged = upsertPrLinkedIssuesBlock(withTrailing, [103]);
  assert.deepEqual(parsePrLinkedIssuesBlock(merged), [101, 102, 103]);
  assert.ok(merged.endsWith('Author postscript.'));

  const cleared = upsertPrLinkedIssuesBlock(once, [], { replace: true });
  assert.equal(cleared, original);

  assert.equal(
    upsertPrLinkedIssuesBlock('', [55]),
    `${PR_LINKED_ISSUES_START}\nCloses #55\n${PR_LINKED_ISSUES_END}`,
  );

  // Integration with adapter.linkIssuesToChangeRequest (including idempotent no-op)
  const fixture = createGitHubFixture({ prBody: original });
  const adapter = new GitHubAdapter(fixture.client, 'patchpaw[bot]');
  const firstLink = await adapter.issues.linkIssuesToChangeRequest('owner/repo', 42, [101]);
  assert.equal(firstLink.updated, true);
  assert.deepEqual(firstLink.linkedIssueNumbers, [101]);

  const patchCountAfterFirst = fixture.calls.filter(c => c.method === 'PATCH' && c.path === '/repos/owner/repo/pulls/42').length;
  assert.equal(patchCountAfterFirst, 1);

  const idempotent = await adapter.issues.linkIssuesToChangeRequest('owner/repo', 42, [101]);
  assert.equal(idempotent.updated, false);
  const patchCountAfterSecond = fixture.calls.filter(c => c.method === 'PATCH' && c.path === '/repos/owner/repo/pulls/42').length;
  assert.equal(patchCountAfterSecond, 1, 'identical linked issues must not trigger redundant PR update');
});

test('listLinkedIssues and closeUnmergedPrLinkedIssues close only open closes-linked issues for the PR', async () => {
  const pr42ClosesOpen = formatPatchPawIssueBody({
    body: 'Coupled issue 1',
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'closes',
    fingerprint: 'fp-1',
  });
  const pr42RelatedOpen = formatPatchPawIssueBody({
    body: 'Pre-existing out-of-scope issue',
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'related',
    fingerprint: 'fp-2',
  });
  const pr42ClosesAlreadyClosed = formatPatchPawIssueBody({
    body: 'Already closed',
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'closes',
    fingerprint: 'fp-3',
  });
  const pr99ClosesOpen = formatPatchPawIssueBody({
    body: 'Belongs to PR #99',
    prNumber: 99,
    repo: 'owner/repo',
    linkMode: 'closes',
    fingerprint: 'fp-4',
  });

  const fixture = createGitHubFixture({
    issues: [
      { number: 201, title: 'PR42 closes open', body: pr42ClosesOpen, state: 'open' },
      { number: 202, title: 'PR42 related open', body: pr42RelatedOpen, state: 'open' },
      { number: 203, title: 'PR42 closes closed', body: pr42ClosesAlreadyClosed, state: 'closed' },
      { number: 204, title: 'PR99 closes open', body: pr99ClosesOpen, state: 'open' },
      { number: 205, title: 'Unlinked human issue', body: 'Regular issue', state: 'open' },
    ],
  });
  const adapter = new GitHubAdapter(fixture.client, 'patchpaw[bot]');

  const allLinkedTo42 = await adapter.issues.listLinkedIssues('owner/repo', 42);
  assert.deepEqual(allLinkedTo42.map(i => i.number), [201, 202, 203]);

  const result = await closeUnmergedPrLinkedIssues(fixture.client, 'owner/repo', 42);
  assert.equal(result.ok, true);
  assert.deepEqual(result.closed, [201]);
  assert.deepEqual(result.errors, []);

  assert.equal(fixture.issues.find(i => i.number === 201)?.state, 'closed');
  assert.equal(fixture.issues.find(i => i.number === 201)?.state_reason, 'not_planned');
  assert.equal(fixture.commentsByIssue.get(201)?.length, 1);
  assert.match(fixture.commentsByIssue.get(201)?.[0].body ?? '', /#42/);
  assert.equal(fixture.issues.find(i => i.number === 202)?.state, 'open', 'related issue must stay open');
  assert.equal(fixture.issues.find(i => i.number === 204)?.state, 'open', 'other PR issue must stay open');
});

test('403 permission errors and rate limits are classified cleanly and auto-close degrades gracefully', async () => {
  const permissionFixture = createGitHubFixture({
    issues: [
      {
        number: 301,
        title: 'Linked issue',
        body: formatPatchPawIssueBody({
          body: 'Coupled issue',
          prNumber: 42,
          repo: 'owner/repo',
          linkMode: 'closes',
          fingerprint: 'fp-301',
        }),
        state: 'open',
      },
    ],
    failRoute: (method, path) => {
      if (method === 'POST' && path === '/repos/owner/repo/issues') {
        return { status: 403, data: { message: 'Resource not accessible by integration' } };
      }
      if (method === 'PATCH' && path === '/repos/owner/repo/pulls/42') {
        return { status: 403, data: { message: 'Resource not accessible by integration' } };
      }
      if (method === 'POST' && path === '/repos/owner/repo/issues/301/comments') {
        return { status: 403, data: { message: 'Resource not accessible by integration' } };
      }
      return null;
    },
  });
  const adapter = new GitHubAdapter(permissionFixture.client, 'patchpaw[bot]');

  await assert.rejects(
    () => adapter.issues.createIssue('owner/repo', { title: 'Test', body: 'Body' }),
    err => isScmIssueError(err)
      && err.code === 'permission_denied'
      && err.status === 403
      && err.missingPermission === 'Issues: Read and write',
  );

  await assert.rejects(
    () => adapter.issues.linkIssuesToChangeRequest('owner/repo', 42, [301]),
    err => isScmIssueError(err)
      && err.code === 'permission_denied'
      && err.status === 403
      && err.missingPermission === 'Pull requests: Read and write',
  );

  const autoClose = await adapter.issues.closeUnmergedChangeRequestIssues('owner/repo', 42);
  assert.equal(autoClose.ok, false);
  assert.deepEqual(autoClose.closed, []);
  assert.equal(autoClose.errors.length, 1);
  assert.equal(autoClose.errors[0].issueNumber, 301);
  assert.equal(autoClose.errors[0].code, 'permission_denied');
  assert.equal(autoClose.errors[0].status, 403);

  const rateLimited = classifyGitHubIssueError({
    status: 403,
    message: 'API rate limit exceeded for installation',
    response: { status: 403, headers: { 'x-ratelimit-remaining': '0' } },
  });
  assert.equal(rateLimited.code, 'rate_limited');
  assert.equal(rateLimited.status, 403);
});

test('updateIssue preserves existing PatchPaw marker when updating body', async () => {
  const originalBody = formatPatchPawIssueBody({
    body: 'Initial defect details',
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'closes',
    fingerprint: 'fp-preserve',
  });
  const fixture = createGitHubFixture({
    issues: [{ number: 501, title: 'Original title', body: originalBody, state: 'open' }],
  });
  const adapter = new GitHubAdapter(fixture.client, 'patchpaw[bot]');

  const updated = await adapter.issues.updateIssue('owner/repo', 501, {
    body: 'Refined defect details without marker',
  });
  assert.ok(updated.body.includes('Refined defect details without marker'));
  const marker = parseIssueMarker(updated.body);
  assert.deepEqual(marker, {
    prNumber: 42,
    repo: 'owner/repo',
    linkMode: 'closes',
    fingerprint: 'fp-preserve',
  });

  const linked = await adapter.issues.listLinkedIssues('owner/repo', 42, { linkMode: 'closes', state: 'open' });
  assert.deepEqual(linked.map(i => i.number), [501]);
});

test('closeUnmergedPrLinkedIssues uses PR body managed block directly without repo-wide issue scan', async () => {
  const prBody = upsertPrLinkedIssuesBlock('Author PR description', [601, 602]);
  const fixture = createGitHubFixture({
    prBody,
    issues: [
      { number: 601, title: 'Open linked issue', body: 'Body 601', state: 'open' },
      { number: 602, title: 'Already closed linked issue', body: 'Body 602', state: 'closed' },
    ],
  });

  const result = await closeUnmergedPrLinkedIssues(fixture.client, 'owner/repo', 42);
  assert.equal(result.ok, true);
  assert.deepEqual(result.closed, [601]);
  assert.equal(fixture.issues.find(i => i.number === 601)?.state, 'closed');
  assert.equal(
    fixture.calls.filter(c => c.method === 'GET' && c.path === '/repos/owner/repo/issues').length,
    0,
    'should not paginate repo-wide issues when PR managed block is present',
  );
});
