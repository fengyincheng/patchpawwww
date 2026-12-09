import type { Octokit } from '@octokit/rest';
import { closeUnmergedPrLinkedIssues } from '../github/issues.ts';
import type { GitHubReader } from '../github/client.ts';
import type { NormalizedPrClosedEvent } from '../github/automation-webhook.ts';
import type { ScmCloseLinkedIssuesResult } from '../scm/types.ts';

export type GitHubInstallationProvider = GitHubReader & {
  installation?: (installationId: number) => Octokit;
};

export function defaultUnmergedPrClosedComment(prNumber: number) {
  return `关联的 PR #${prNumber} 已在未合并状态下关闭，PatchPaw 自动关闭此强关联 Issue。`;
}

export async function closeUnmergedPrIssuesFromWebhook(
  event: NormalizedPrClosedEvent,
  github: GitHubInstallationProvider | undefined,
): Promise<ScmCloseLinkedIssuesResult> {
  if (event.merged || !github || typeof github.installation !== 'function') {
    return { ok: true, closed: [], errors: [] };
  }
  try {
    const client = github.installation(event.installation_id);
    return await closeUnmergedPrLinkedIssues(client, event.repo, event.pr_number, {
      comment: defaultUnmergedPrClosedComment(event.pr_number),
      reason: 'not_planned',
    });
  } catch (error) {
    const status = typeof error === 'object' && error !== null && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : undefined;
    return {
      ok: false,
      closed: [],
      errors: [{
        code: status === 403 ? 'permission_denied' : 'remote_error',
        message: error instanceof Error ? error.message : String(error),
        ...(status !== undefined ? { status } : {}),
        ...(status === 403 ? { missingPermission: 'Issues: Read and write' } : {}),
      }],
    };
  }
}
