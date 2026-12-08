import { randomUUID } from 'node:crypto';
import { patchpawPaths } from '../config/paths.ts';
import { openControlPlaneDb, openPreparedControlPlaneDb, type ControlPlaneDb } from '../control-plane/db.ts';
import { getCommand } from '../control-plane/commands.ts';
import { getRepositoryByName } from '../control-plane/repositories.ts';
import { getWorkflowRule, listEnabledWorkflowRules } from '../control-plane/workflows.ts';
import { resolveGithubActorTier } from '../db/auth-store.ts';
import { hasConfiguredDatabaseUrl } from '../db/pool.ts';
import type { Command, WorkflowRule, WorkflowTriggerType } from '../control-plane/types.ts';
import type { GitHubPullRequestDetails, GitHubReader } from '../github/client.ts';
import type {
  NormalizedAutomationEvent,
  NormalizedBranchUpdatedEvent,
  NormalizedCheckSuiteFailedEvent,
  NormalizedPrLifecycleEvent,
} from '../github/automation-webhook.ts';
import { closeCommunicationStore, openCommunicationStore, type CommunicationStore } from './communication-store.ts';
import type { AutomationEventRecord, AutomationTriggerContext, AutomationTriggerRecord } from './communication-types.ts';
import { wakeCommunicationScheduler } from './communication-wake.ts';
import { maxConcurrentReadsPerPr } from '../config/env.ts';
import { inspectPrLock } from './pr-lock.ts';
import { safeError } from './outbound.ts';
import { readState, statePath } from './state.ts';

const DEFAULT_MERGEABLE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
const MAX_TRANSIENT_ATTEMPTS = 5;
const MAX_OPEN_PRS_ON_BRANCH_PUSH = 25;

export interface AutomationEvaluatorOptions {
  root: string;
  botLogin?: string;
  controlPlaneDb?: ControlPlaneDb;
  now?: () => Date;
  mergeableRetryDelaysMs?: number[];
  maxOpenPrsOnBranchPush?: number;
}

function isBotAuthor(author: { login: string; type?: string }, botLogin?: string) {
  const login = author.login.trim().toLowerCase();
  if (!login) return false;
  if ((author.type ?? '').toLowerCase() === 'bot') return true;
  if (login.endsWith('[bot]')) return true;
  if (botLogin && login === botLogin.trim().toLowerCase()) return true;
  return false;
}

function isPermanentGitHubError(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return status === 401 || status === 403 || status === 404 || status === 422;
}

function branchMatches(baseBranches: string[], branchRef: string) {
  if (baseBranches.length === 0) return true;
  return baseBranches.some(candidate => candidate.trim() === branchRef.trim());
}

function labelsIntersect(prLabels: string[], targetLabels: string[]) {
  if (targetLabels.length === 0) return false;
  const set = new Set(prLabels.map(label => label.trim().toLowerCase()));
  return targetLabels.some(label => set.has(label.trim().toLowerCase()));
}

function buildTriggerSummary(
  rule: WorkflowRule,
  prNumber: number,
  headSha: string,
  baseSha: string,
  baseRef: string,
  context: AutomationTriggerContext,
) {
  const shortHead = headSha.slice(0, 8);
  const shortBase = baseSha.slice(0, 8);
  switch (rule.triggerType) {
    case 'pr_opened':
      return `Automated workflow "${rule.displayName}" (${rule.slug}) triggered on PR #${prNumber} ${context.source_action ?? 'opened'} (head ${shortHead}).`;
    case 'pr_synchronized':
      return `Automated workflow "${rule.displayName}" (${rule.slug}) triggered on PR #${prNumber} push synchronize (head ${shortHead}).`;
    case 'pr_labeled':
      return `Automated workflow "${rule.displayName}" (${rule.slug}) triggered on PR #${prNumber} label "${context.added_label ?? ''}" (head ${shortHead}).`;
    case 'ci_failed':
      return `Automated workflow "${rule.displayName}" (${rule.slug}) triggered because GitHub Actions / CI failed (${context.check_conclusion ?? 'failure'}) on PR #${prNumber} head ${shortHead}.`;
    case 'pr_conflicted':
      return context.source_reason === 'target_branch_updated'
        ? `Automated workflow "${rule.displayName}" (${rule.slug}) detected merge conflict on PR #${prNumber} after target branch "${baseRef}" updated to ${shortBase} (PR head ${shortHead}).`
        : `Automated workflow "${rule.displayName}" (${rule.slug}) detected merge conflict between PR #${prNumber} (head ${shortHead}) and target branch "${baseRef}" (${shortBase}).`;
    default:
      return `Automated workflow "${rule.displayName}" (${rule.slug}) triggered on PR #${prNumber} (head ${shortHead}).`;
  }
}

async function openControlPlaneForEvaluation(root: string, provided?: ControlPlaneDb): Promise<{ db?: ControlPlaneDb; owns: boolean }> {
  if (provided) return { db: provided, owns: false };
  try {
    if (hasConfiguredDatabaseUrl()) return { db: await openControlPlaneDb(root), owns: true };
    return { db: await openPreparedControlPlaneDb(root), owns: true };
  } catch {
    return { db: undefined, owns: false };
  }
}

export async function hasEnabledWorkflowRulesForRepo(
  root: string,
  repoFullName: string,
  triggerTypes?: WorkflowTriggerType[],
): Promise<boolean> {
  const opened = await openControlPlaneForEvaluation(root);
  if (!opened.db) return false;
  try {
    const repository = await getRepositoryByName(opened.db, repoFullName).catch(() => undefined);
    if (!repository || repository.scmKind !== 'github') return false;
    const enabledRules = await listEnabledWorkflowRules(opened.db, repository.id);
    if (!triggerTypes || triggerTypes.length === 0) return enabledRules.length > 0;
    const allowed = new Set<WorkflowTriggerType>(triggerTypes);
    return enabledRules.some(rule => allowed.has(rule.triggerType));
  } finally {
    if (opened.owns) opened.db.close();
  }
}

export async function persistAutomationEvent(root: string, event: NormalizedAutomationEvent) {
  const store = await openCommunicationStore(root);
  try {
    const inserted = await store.insertAutomationEvent({
      deliveryId: event.delivery_id,
      repo: event.repo,
      eventKind: event.event_kind,
      prNumber: event.event_kind === 'pr_lifecycle' ? event.pr_number : null,
      branchRef: event.event_kind === 'branch_updated' ? event.branch_ref : event.event_kind === 'pr_lifecycle' ? event.base_ref : event.head_branch,
      headSha: event.event_kind === 'branch_updated' ? event.after_sha : event.head_sha,
      payload: event as unknown as Record<string, unknown>,
      now: event.received_at,
    });
    void wakeCommunicationScheduler(root);
    return inserted;
  } finally {
    await closeCommunicationStore(store);
  }
}

function matchesPrLifecycleRule(rule: WorkflowRule, event: NormalizedPrLifecycleEvent): boolean {
  switch (rule.triggerType) {
    case 'pr_opened':
      if (event.action === 'opened' || event.action === 'reopened') return true;
      if (event.action === 'ready_for_review' && rule.filters.ignoreDraft) return true;
      return false;
    case 'pr_synchronized':
      return event.action === 'synchronize';
    case 'pr_labeled':
      if (event.action !== 'labeled' || !event.added_label) return false;
      return rule.filters.requireLabels.some(label => label.toLowerCase() === event.added_label!.toLowerCase());
    case 'pr_conflicted':
      return event.action === 'opened' || event.action === 'reopened' || event.action === 'synchronize' || event.action === 'ready_for_review';
    default:
      return false;
  }
}

async function resolvePrDetails(
  github: GitHubReader,
  installationId: number,
  repo: string,
  prNumber: number,
  fallbackContext?: {
    draft?: boolean;
    authorLogin?: string;
    authorType?: string;
    labels?: string[];
    baseRef?: string;
    headRef?: string;
    headRepo?: string | null;
    mergeable?: boolean | null;
    mergeableState?: string | null;
    title?: string;
    htmlUrl?: string;
  },
): Promise<GitHubPullRequestDetails> {
  if (github.readPullRequestDetails) {
    return github.readPullRequestDetails(installationId, repo, prNumber);
  }
  const basic = await github.readPullRequest(installationId, repo, prNumber);
  return {
    repository: basic.repository,
    pullRequest: {
      number: basic.pullRequest.number,
      state: 'open',
      draft: fallbackContext?.draft ?? false,
      title: fallbackContext?.title ?? '',
      html_url: fallbackContext?.htmlUrl ?? '',
      mergeable: fallbackContext?.mergeable ?? null,
      mergeable_state: fallbackContext?.mergeableState ?? 'unknown',
      labels: fallbackContext?.labels ?? [],
      author: {
        login: fallbackContext?.authorLogin ?? '',
        type: fallbackContext?.authorType ?? 'User',
      },
      base: {
        ref: fallbackContext?.baseRef ?? 'main',
        sha: basic.pullRequest.base.sha,
        repo: { id: basic.pullRequest.base.repo.id, full_name: basic.repository.full_name },
      },
      head: {
        ref: fallbackContext?.headRef ?? '',
        sha: basic.pullRequest.head.sha,
        repo: fallbackContext?.headRepo !== undefined
          ? (fallbackContext.headRepo ? { full_name: fallbackContext.headRepo } : null)
          : { full_name: basic.repository.full_name },
      },
    },
  };
}

async function expandAutomationEvent(
  eventRow: AutomationEventRecord,
  db: ControlPlaneDb,
  store: CommunicationStore,
  github: GitHubReader,
  options: AutomationEvaluatorOptions,
  now: string,
) {
  const repository = await getRepositoryByName(db, eventRow.repo).catch(() => undefined);
  if (!repository || repository.scmKind !== 'github') {
    await store.markAutomationEventCompleted(eventRow.delivery_id, now);
    return;
  }
  const enabledRules = await listEnabledWorkflowRules(db, repository.id);
  if (enabledRules.length === 0) {
    await store.markAutomationEventCompleted(eventRow.delivery_id, now);
    return;
  }

  const commandById = new Map<string, Command>();
  const getCachedCommand = async (commandId: string) => {
    if (!commandById.has(commandId)) {
      const command = await getCommand(db, commandId);
      if (command) commandById.set(commandId, command);
    }
    return commandById.get(commandId);
  };

  if (eventRow.event_kind === 'pr_lifecycle') {
    const payload = eventRow.payload as unknown as NormalizedPrLifecycleEvent;
    for (const rule of enabledRules) {
      if (!matchesPrLifecycleRule(rule, payload)) continue;
      const command = await getCachedCommand(rule.commandId);
      await store.insertAutomationTrigger({
        triggerId: randomUUID(),
        eventId: eventRow.id,
        repo: repository.fullNameNormalized,
        repositoryId: repository.id,
        prNumber: payload.pr_number,
        ruleId: rule.id,
        ruleSlug: rule.slug,
        ruleDisplayName: rule.displayName,
        triggerType: rule.triggerType,
        commandId: rule.commandId,
        commandSlashName: command?.slashName ?? 'unknown',
        headSha: payload.head_sha,
        baseSha: payload.base_sha,
        status: 'pending_check',
        nextAttemptAt: now,
        context: {
          event_delivery_id: eventRow.delivery_id,
          event_kind: 'pr_lifecycle',
          installation_id: payload.installation_id,
          source_action: payload.action,
          source_reason: 'pr_event',
          added_label: payload.added_label,
          pr_title: payload.title,
          pr_html_url: payload.html_url,
          pr_author: payload.author_login,
          pr_author_id: payload.author_id,
          sender_id: payload.sender_id,
          base_ref: payload.base_ref,
        } as AutomationTriggerContext,
        now,
      });
    }
    await store.markAutomationEventCompleted(eventRow.delivery_id, now);
    return;
  }

  if (eventRow.event_kind === 'check_suite_failed') {
    const payload = eventRow.payload as unknown as NormalizedCheckSuiteFailedEvent;
    const ciRules = enabledRules.filter(rule => rule.triggerType === 'ci_failed');
    if (ciRules.length === 0) {
      await store.markAutomationEventCompleted(eventRow.delivery_id, now);
      return;
    }
    let prNumbers = payload.pull_requests;
    if (prNumbers.length === 0 && github.listOpenPullRequests) {
      const openPrs = await github.listOpenPullRequests(
        payload.installation_id,
        repository.fullNameNormalized,
        undefined,
        options.maxOpenPrsOnBranchPush ?? MAX_OPEN_PRS_ON_BRANCH_PUSH,
      );
      prNumbers = openPrs.filter(pr => pr.head.sha === payload.head_sha).map(pr => pr.number);
    }
    for (const prNumber of prNumbers) {
      for (const rule of ciRules) {
        const command = await getCachedCommand(rule.commandId);
        await store.insertAutomationTrigger({
          triggerId: randomUUID(),
          eventId: eventRow.id,
          repo: repository.fullNameNormalized,
          repositoryId: repository.id,
          prNumber,
          ruleId: rule.id,
          ruleSlug: rule.slug,
          ruleDisplayName: rule.displayName,
          triggerType: rule.triggerType,
          commandId: rule.commandId,
          commandSlashName: command?.slashName ?? 'unknown',
          headSha: payload.head_sha,
          status: 'pending_check',
          nextAttemptAt: now,
          context: {
            event_delivery_id: eventRow.delivery_id,
            event_kind: 'check_suite_failed',
            installation_id: payload.installation_id,
            source_reason: 'check_suite_failed',
            check_suite_id: payload.check_suite_id,
            check_conclusion: payload.conclusion,
            sender_id: payload.sender_id,
          } as AutomationTriggerContext,
          now,
        });
      }
    }
    await store.markAutomationEventCompleted(eventRow.delivery_id, now);
    return;
  }

  if (eventRow.event_kind === 'branch_updated') {
    const payload = eventRow.payload as unknown as NormalizedBranchUpdatedEvent;
    const conflictRules = enabledRules.filter(
      rule => rule.triggerType === 'pr_conflicted' && branchMatches(rule.filters.baseBranches, payload.branch_ref),
    );
    if (conflictRules.length === 0 || !github.listOpenPullRequests) {
      await store.markAutomationEventCompleted(eventRow.delivery_id, now);
      return;
    }
    const openPrs = await github.listOpenPullRequests(
      payload.installation_id,
      repository.fullNameNormalized,
      payload.branch_ref,
      options.maxOpenPrsOnBranchPush ?? MAX_OPEN_PRS_ON_BRANCH_PUSH,
    );
    for (const pr of openPrs) {
      for (const rule of conflictRules) {
        if (rule.filters.ignoreDraft && pr.draft) continue;
        const command = await getCachedCommand(rule.commandId);
        await store.insertAutomationTrigger({
          triggerId: randomUUID(),
          eventId: eventRow.id,
          repo: repository.fullNameNormalized,
          repositoryId: repository.id,
          prNumber: pr.number,
          ruleId: rule.id,
          ruleSlug: rule.slug,
          ruleDisplayName: rule.displayName,
          triggerType: rule.triggerType,
          commandId: rule.commandId,
          commandSlashName: command?.slashName ?? 'unknown',
          headSha: pr.head.sha,
          baseSha: payload.after_sha,
          status: 'pending_check',
          nextAttemptAt: now,
          context: {
            event_delivery_id: eventRow.delivery_id,
            event_kind: 'branch_updated',
            installation_id: payload.installation_id,
            source_reason: 'target_branch_updated',
            branch_ref: payload.branch_ref,
            pr_title: pr.title,
            pr_html_url: pr.html_url,
            pr_author: pr.author.login,
            sender_id: payload.sender_id,
            base_ref: pr.base.ref,
          } as AutomationTriggerContext,
          now,
        });
      }
    }
    await store.markAutomationEventCompleted(eventRow.delivery_id, now);
  }
}

async function evaluatePendingTrigger(
  trigger: AutomationTriggerRecord,
  db: ControlPlaneDb,
  store: CommunicationStore,
  github: GitHubReader,
  options: AutomationEvaluatorOptions,
  onDispatch: (trigger: AutomationTriggerRecord) => Promise<void>,
) {
  const nowDate = (options.now ?? (() => new Date()))();
  const now = nowDate.toISOString();
  const rule = await getWorkflowRule(db, trigger.rule_id);
  if (!rule || !rule.enabled) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'rule_disabled', {}, now);
    return;
  }
  const command = await getCommand(db, rule.commandId);
  if (!command || !command.enabled) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'command_disabled', {}, now);
    return;
  }

  const installationId = trigger.context.installation_id;
  if (!installationId) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'installation_missing', {}, now);
    return;
  }

  const eventRow = await store.getAutomationEventByDeliveryId(trigger.context.event_delivery_id);
  const prFallback = eventRow?.event_kind === 'pr_lifecycle'
    ? (eventRow.payload as unknown as NormalizedPrLifecycleEvent)
    : undefined;

  const details = await resolvePrDetails(github, installationId, trigger.repo, trigger.pr_number, prFallback ? {
    draft: prFallback.draft,
    authorLogin: prFallback.author_login,
    authorType: prFallback.author_type,
    labels: prFallback.labels,
    baseRef: prFallback.base_ref,
    headRef: prFallback.head_ref,
    headRepo: prFallback.head_repo,
    mergeable: prFallback.mergeable,
    mergeableState: prFallback.mergeable_state,
    title: prFallback.title,
    htmlUrl: prFallback.html_url,
  } : undefined);
  const pr = details.pullRequest;

  if (pr.state.toLowerCase() !== 'open') {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'pr_closed', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }

  if (rule.triggerType === 'ci_failed' && trigger.head_sha && pr.head.sha !== trigger.head_sha) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'stale_head_sha', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }

  if (rule.triggerType === 'ci_failed') {
    if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'pr_conflicted', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
      return;
    }
    const prState = await readState(statePath(patchpawPaths(options.root).state, trigger.repo, trigger.pr_number));
    if (
      prState?.phase === 'awaiting_approval'
      || prState?.approval_plan?.status === 'published'
      || prState?.conflict_proposal?.status === 'published'
    ) {
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'awaiting_approval', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
      return;
    }
  }

  if (rule.triggerType === 'pr_conflicted') {
    const mergeableUnknown = pr.mergeable === null && pr.mergeable_state !== 'dirty';
    if (mergeableUnknown) {
      const delays = options.mergeableRetryDelaysMs ?? DEFAULT_MERGEABLE_RETRY_DELAYS_MS;
      if (trigger.attempt_count < delays.length) {
        const delayMs = delays[trigger.attempt_count];
        await store.markAutomationTriggerRetryCheck(
          trigger.trigger_id,
          null,
          new Date(nowDate.getTime() + delayMs).toISOString(),
          now,
        );
        return;
      }
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'mergeable_unknown', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
      return;
    }
    const conflicted = pr.mergeable === false || pr.mergeable_state === 'dirty';
    if (!conflicted) {
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'not_conflicted', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
      return;
    }
  }

  if (rule.filters.ignoreDraft && pr.draft) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'draft_pr', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }

  if (rule.filters.ignoreBotAuthors && isBotAuthor(pr.author, options.botLogin)) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'bot_author', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }

  if (rule.filters.excludeAuthors.includes(pr.author.login.trim().toLowerCase())) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'author_excluded', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }

  if (!branchMatches(rule.filters.baseBranches, pr.base.ref)) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'base_branch_filtered', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }

  if (labelsIntersect(pr.labels, rule.filters.excludeLabels)) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'label_excluded', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }

  if (rule.filters.requireLabels.length > 0 && !labelsIntersect(pr.labels, rule.filters.requireLabels)) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'label_not_matched', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }

  const triggerContextMeta = trigger.context as AutomationTriggerContext & { pr_author_id?: string | null; sender_id?: string | null };
  const prAuthorWithId = pr.author as { login: string; type: string; id?: string | number | null };
  const actorId = prAuthorWithId.id !== undefined && prAuthorWithId.id !== null
    ? String(prAuthorWithId.id)
    : (prFallback?.author_id ?? triggerContextMeta.pr_author_id ?? triggerContextMeta.sender_id ?? null);
  const resolvedActor = actorId ? await resolveGithubActorTier(db, rule.repositoryId, actorId) : undefined;
  if (resolvedActor?.record?.tier === 'blocked') {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'actor_blocked', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
    return;
  }
  if (command.permission !== 'read_only') {
    const isWhitelistedWriter = resolvedActor?.record?.tier === 'lv1' || resolvedActor?.record?.tier === 'lv2';
    if (!actorId || !isWhitelistedWriter) {
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'actor_not_authorized', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
      return;
    }
  }

  const headRepoName = pr.head.repo?.full_name?.toLowerCase() ?? null;
  const baseRepoName = pr.base.repo.full_name.toLowerCase();
  const isForkPr = !headRepoName || headRepoName !== baseRepoName;
  if (isForkPr) {
    if (command.permission !== 'read_only') {
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'fork_pr_write_blocked', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
      return;
    }
    if (!rule.filters.allowForkPr) {
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'fork_pr_blocked', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
      return;
    }
  }

  if (!rule.guardrails.triggerOnBotPush) {
    const prState = await readState(statePath(patchpawPaths(options.root).state, trigger.repo, trigger.pr_number));
    if (prState?.last_patchpaw_commit && prState.last_patchpaw_commit === pr.head.sha) {
      // Allow cross-task handoff when /conflict resolved a merge conflict and pushed a
      // merge commit whose CI subsequently failed; same-task loops (e.g. /ci -> /ci) stay blocked.
      const allowConflictToCiHandoff = rule.triggerType === 'ci_failed' && prState.last_patchpaw_task === 'conflict';
      if (!allowConflictToCiHandoff) {
        await store.markAutomationTriggerSkipped(trigger.trigger_id, 'bot_push_ignored', { headSha: pr.head.sha, baseSha: pr.base.sha }, now);
        return;
      }
    }
  }

  const effectiveBaseSha = rule.triggerType === 'pr_conflicted' && trigger.context.source_reason === 'target_branch_updated' && trigger.base_sha
    ? trigger.base_sha
    : pr.base.sha;
  const dedupeKey = rule.triggerType === 'pr_conflicted'
    ? `conflict:${pr.head.sha}:${effectiveBaseSha}`
    : rule.triggerType === 'ci_failed'
      ? `ci:${pr.head.sha}`
      : rule.triggerType === 'pr_labeled'
        ? `pr_labeled:${(trigger.context.added_label ?? '').toLowerCase()}:${pr.head.sha}`
        : `${rule.triggerType}:${pr.head.sha}`;

  if (await store.hasActiveOrDispatchedDedupe(trigger.repo, trigger.pr_number, rule.id, dedupeKey, trigger.trigger_id)) {
    await store.markAutomationTriggerSkipped(trigger.trigger_id, 'deduped', { headSha: pr.head.sha, baseSha: effectiveBaseSha, dedupeKey }, now);
    return;
  }

  if (rule.guardrails.maxRunsPerPr !== null) {
    const count = await store.countRuleRunsForPr(trigger.repo, trigger.pr_number, rule.id, trigger.trigger_id);
    if (count >= rule.guardrails.maxRunsPerPr) {
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'max_runs_reached', { headSha: pr.head.sha, baseSha: effectiveBaseSha, dedupeKey }, now);
      return;
    }
  }

  if (rule.guardrails.cooldownSeconds > 0) {
    const latestAt = await store.latestRuleRunAtForPr(trigger.repo, trigger.pr_number, rule.id, trigger.trigger_id);
    if (latestAt && (nowDate.getTime() - Date.parse(latestAt)) < rule.guardrails.cooldownSeconds * 1000) {
      await store.markAutomationTriggerSkipped(trigger.trigger_id, 'cooldown_active', { headSha: pr.head.sha, baseSha: effectiveBaseSha, dedupeKey }, now);
      return;
    }
  }

  const enrichedContext: AutomationTriggerContext = {
    ...trigger.context,
    pr_title: pr.title || trigger.context.pr_title,
    pr_html_url: pr.html_url || trigger.context.pr_html_url,
    pr_author: pr.author.login || trigger.context.pr_author,
    base_ref: pr.base.ref,
    summary: buildTriggerSummary(rule, trigger.pr_number, pr.head.sha, effectiveBaseSha, pr.base.ref, trigger.context),
  };

  const queued = await store.markAutomationTriggerQueued(
    trigger.trigger_id,
    {
      headSha: pr.head.sha,
      baseSha: effectiveBaseSha,
      dedupeKey,
      context: enrichedContext,
    },
    now,
  );
  if (queued && queued.status === 'queued') {
    await onDispatch(queued);
  }
}

export async function dispatchIdleQueuedAutomationTriggers(
  store: CommunicationStore,
  root: string,
  onDispatch: (trigger: AutomationTriggerRecord) => Promise<void> = async () => {},
) {
  const heads = await store.listQueuedAutomationTriggerHeads(25);
  const maxReads = maxConcurrentReadsPerPr();
  for (const trigger of heads) {
    const lock = await inspectPrLock(statePath(patchpawPaths(root).state, trigger.repo, trigger.pr_number));
    if (lock.exclusiveOwners.length > 0 || lock.exclusiveWaiters.length > 0) continue;
    if (lock.sharedOwners.length >= maxReads) continue;
    await onDispatch(trigger);
  }
}

export async function processAutomationQueue(
  store: CommunicationStore,
  github: GitHubReader | undefined,
  options: AutomationEvaluatorOptions,
  onDispatch: (trigger: AutomationTriggerRecord) => Promise<void> = async () => {},
) {
  if (!github) return;
  const nowDate = (options.now ?? (() => new Date()))();
  const now = nowDate.toISOString();
  const dueEvents = await store.listDueAutomationEvents(now, 25);
  const dueChecks = await store.listDueAutomationTriggerChecks(now, 25);
  if (dueEvents.length === 0 && dueChecks.length === 0) return;

  const opened = await openControlPlaneForEvaluation(options.root, options.controlPlaneDb);
  if (!opened.db) return;
  try {
    for (const eventRow of dueEvents) {
      try {
        await expandAutomationEvent(eventRow, opened.db, store, github, options, now);
      } catch (error) {
        const safe = safeError(error);
        if (isPermanentGitHubError(error) || eventRow.attempt_count + 1 >= MAX_TRANSIENT_ATTEMPTS) {
          await store.markAutomationEventFailed(eventRow.delivery_id, safe, now);
        } else {
          const delayMs = Math.min(300_000, 10_000 * 2 ** eventRow.attempt_count);
          await store.markAutomationEventRetry(eventRow.delivery_id, safe, new Date(nowDate.getTime() + delayMs).toISOString(), now);
        }
      }
    }

    const checkNow = (options.now ?? (() => new Date()))().toISOString();
    const checksAfterExpand = await store.listDueAutomationTriggerChecks(checkNow, 25);
    const dispatchedPrKeys = new Set<string>();
    const coalescedDispatch = async (trigger: AutomationTriggerRecord) => {
      const prKey = `${trigger.repo}#${trigger.pr_number}`;
      if (dispatchedPrKeys.has(prKey)) return;
      dispatchedPrKeys.add(prKey);
      await onDispatch(trigger);
    };
    for (const trigger of checksAfterExpand) {
      try {
        await evaluatePendingTrigger(trigger, opened.db, store, github, options, coalescedDispatch);
      } catch (error) {
        const safe = safeError(error);
        if (isPermanentGitHubError(error) || trigger.attempt_count + 1 >= MAX_TRANSIENT_ATTEMPTS) {
          await store.markAutomationTriggerFailed(trigger.trigger_id, safe, now);
        } else {
          const delayMs = Math.min(300_000, 10_000 * 2 ** trigger.attempt_count);
          await store.markAutomationTriggerRetryCheck(trigger.trigger_id, safe, new Date(nowDate.getTime() + delayMs).toISOString(), now);
        }
      }
    }
  } finally {
    if (opened.owns) opened.db.close();
  }
}
