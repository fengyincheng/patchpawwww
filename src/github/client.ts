import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';

export function createGitHub(config: { appId: number; privateKey: string }, baseUrl?: string) {
  const options = {
    authStrategy: createAppAuth,
    auth: { appId: config.appId, privateKey: config.privateKey },
    baseUrl,
    request: { timeout: 3000 },
    // SDK errors can include request credentials; callers log only status/code.
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const app = new Octokit(options);
  const installation = (installationId: number) => new Octokit({
    ...options, auth: { ...options.auth, installationId },
  });

  return {
    app,
    installation,
    async readPullRequest(installationId: number, fullName: string, number: number) {
      const [owner, repo] = fullName.split('/');
      const client = installation(installationId);
      // One token exchange; the SDK retains the token/cache in memory only.
      await client.auth({ type: 'installation' });
      const [repository, pullRequest] = await Promise.all([
        client.rest.repos.get({ owner, repo }),
        client.rest.pulls.get({ owner, repo, pull_number: number }),
      ]);
      return { repository: repository.data, pullRequest: pullRequest.data };
    },
    async readPullRequestDetails(installationId: number, fullName: string, number: number): Promise<GitHubPullRequestDetails> {
      const [owner, repo] = fullName.split('/');
      const client = installation(installationId);
      await client.auth({ type: 'installation' });
      const [repository, pullRequest] = await Promise.all([
        client.rest.repos.get({ owner, repo }),
        client.rest.pulls.get({ owner, repo, pull_number: number }),
      ]);
      const pr = pullRequest.data;
      return {
        repository: {
          id: repository.data.id,
          full_name: repository.data.full_name,
          private: repository.data.private,
          default_branch: repository.data.default_branch,
        },
        pullRequest: {
          number: pr.number,
          state: pr.state,
          draft: Boolean(pr.draft),
          title: pr.title ?? '',
          html_url: pr.html_url ?? '',
          mergeable: pr.mergeable ?? null,
          mergeable_state: pr.mergeable_state ?? 'unknown',
          labels: (pr.labels ?? [])
            .map(label => (typeof label === 'string' ? label : label?.name ?? ''))
            .filter(Boolean),
          author: {
            id: pr.user?.id !== undefined ? String(pr.user.id) : null,
            login: pr.user?.login ?? '',
            type: pr.user?.type ?? 'User',
          },
          base: {
            ref: pr.base.ref,
            sha: pr.base.sha,
            repo: {
              id: pr.base.repo.id,
              full_name: pr.base.repo.full_name,
            },
          },
          head: {
            ref: pr.head.ref,
            sha: pr.head.sha,
            repo: pr.head.repo ? { full_name: pr.head.repo.full_name } : null,
          },
        },
      };
    },
    async listOpenPullRequests(installationId: number, fullName: string, baseRef?: string, limit = 25): Promise<GitHubOpenPullRequestSummary[]> {
      const [owner, repo] = fullName.split('/');
      const client = installation(installationId);
      await client.auth({ type: 'installation' });
      const { data } = await client.rest.pulls.list({
        owner,
        repo,
        state: 'open',
        ...(baseRef ? { base: baseRef } : {}),
        sort: 'updated',
        direction: 'desc',
        per_page: Math.max(1, Math.min(limit, 50)),
      });
      return data.map(pr => ({
        number: pr.number,
        draft: Boolean(pr.draft),
        title: pr.title ?? '',
        html_url: pr.html_url ?? '',
        author: {
          id: pr.user?.id !== undefined ? String(pr.user.id) : null,
          login: pr.user?.login ?? '',
          type: pr.user?.type ?? 'User',
        },
        labels: (pr.labels ?? [])
          .map(label => (typeof label === 'string' ? label : label?.name ?? ''))
          .filter(Boolean),
        base: {
          ref: pr.base.ref,
          sha: pr.base.sha,
          repo: { full_name: pr.base.repo.full_name },
        },
        head: {
          ref: pr.head.ref,
          sha: pr.head.sha,
          repo: pr.head.repo ? { full_name: pr.head.repo.full_name } : null,
        },
      }));
    },
  };
}

export interface GitHubPullRequestDetails {
  repository: { id: number; full_name: string; private: boolean; default_branch?: string };
  pullRequest: {
    number: number;
    state: string;
    draft: boolean;
    title: string;
    html_url: string;
    mergeable: boolean | null;
    mergeable_state: string;
    labels: string[];
    author: { id?: string | null; login: string; type: string };
    base: { ref: string; sha: string; repo: { id: number; full_name: string } };
    head: { ref: string; sha: string; repo: { full_name: string } | null };
  };
}

export interface GitHubOpenPullRequestSummary {
  number: number;
  draft: boolean;
  title: string;
  html_url: string;
  author: { id?: string | null; login: string; type: string };
  labels: string[];
  base: { ref: string; sha: string; repo: { full_name: string } };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

// Only the external API fields consumed by this phase, not entire SDK models.
export interface GitHubReader {
  readPullRequest(installationId: number, fullName: string, number: number): Promise<{
    repository: { id: number; full_name: string; private: boolean };
    pullRequest: { number: number; base: { sha: string; repo: { id: number } }; head: { sha: string } };
  }>;
  readPullRequestDetails?(installationId: number, fullName: string, number: number): Promise<GitHubPullRequestDetails>;
  listOpenPullRequests?(installationId: number, fullName: string, baseRef?: string, limit?: number): Promise<GitHubOpenPullRequestSummary[]>;
}
