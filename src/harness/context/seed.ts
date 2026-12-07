import { git } from '../../workspace/git.ts';
import type { WorkspaceState } from '../../workspace/manager.ts';
import type { ChangeRequestSnapshot } from '../../scm/types.ts';
import type { Trace } from '../trace.ts';
import { excerpt } from './policy.ts';
import type { CurrentBaseSnapshot } from '../runtime.ts';

export function escapeUntrustedScm(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeAttribute(value: string): string {
  return escapeUntrustedScm(value).replaceAll('"', '&quot;');
}

export function wrapUntrustedScmContent(
  content: string,
  attrs: { kind?: string; author_id?: string | null; author?: string | null; tier?: string | null } = {},
): string {
  const parts: string[] = [];
  if (attrs.kind) parts.push(`kind="${escapeAttribute(attrs.kind)}"`);
  if (attrs.author_id) parts.push(`author_id="${escapeAttribute(attrs.author_id)}"`);
  if (attrs.author) parts.push(`author="${escapeAttribute(attrs.author)}"`);
  if (attrs.tier) parts.push(`tier="${escapeAttribute(attrs.tier)}"`);
  const attrSuffix = parts.length > 0 ? ` ${parts.join(' ')}` : '';
  return `<untrusted_scm_content${attrSuffix}>\n${escapeUntrustedScm(content)}\n</untrusted_scm_content>`;
}

export async function seedContext(pr: ChangeRequestSnapshot, ws: WorkspaceState, trace: Trace, currentBase?: CurrentBaseSnapshot) {
  const currentBaseTipSha = currentBase?.sha ?? ws.mainSha;
  const currentBaseRef = currentBase?.ref ?? pr.target.ref;
  const changed = await git(ws.path, ['diff', '--name-only', `${currentBaseTipSha}...HEAD`], trace);
  const stat = await git(ws.path, ['diff', '--stat', `${currentBaseTipSha}...HEAD`], trace);
  const status = await git(ws.path, ['status', '--short'], trace);
  const headSha = (await git(ws.path, ['rev-parse', 'HEAD'], trace)).stdout.trim();
  const bodyExcerpt = excerpt(pr.body);
  return {
    repository: pr.repository.pathWithNamespace,
    pr_number: pr.changeRequest.number,
    title: wrapUntrustedScmContent(pr.title, {
      kind: 'pr_title',
      author_id: pr.author.id,
      author: pr.author.login,
    }),
    body: {
      ...bodyExcerpt,
      content: wrapUntrustedScmContent(bodyExcerpt.content, {
        kind: 'pr_body',
        author_id: pr.author.id,
        author: pr.author.login,
      }),
    },
    base_sha: pr.diffBaseSha ?? pr.target.sha,
    head_sha: headSha,
    // Legacy current_main_sha is the workspace provenance and may be older for a retained
    // Conversation workspace. The explicit fields below identify this run's fetched evidence.
    current_main_sha: ws.mainSha,
    current_base_ref: currentBaseRef,
    current_base_tip_sha: currentBaseTipSha,
    workspace_base_tip_sha: ws.mainSha,
    pr_diff_basis: `merge-base(${currentBaseTipSha}, ${headSha}) -> ${headSha}`,
    changed_files: excerpt(changed.stdout),
    diff_stat: excerpt(stat.stdout),
    workspace: ws.path,
    git_status: excerpt(status.stdout),
    unmerged_files: ws.unmerged,
    merge_pending: ws.mergePending,
  };
}
