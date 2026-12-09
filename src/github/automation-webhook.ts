import { z } from 'zod';

const fullNameSchema = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
const shaSchema = z.string().regex(/^[a-f0-9]{40}$/i);

export const AUTOMATION_PR_ACTIONS = ['opened', 'reopened', 'synchronize', 'ready_for_review', 'labeled'] as const;
export type AutomationPrAction = typeof AUTOMATION_PR_ACTIONS[number];

const actorIdSchema = z.union([z.number().int().positive(), z.string().min(1)]).optional();

const prLifecycleSchema = z.object({
  action: z.enum(AUTOMATION_PR_ACTIONS),
  installation: z.object({ id: z.number().int().positive() }),
  repository: z.object({ id: z.number().int().positive(), full_name: fullNameSchema }),
  label: z.object({ name: z.string().min(1) }).optional(),
  sender: z.object({ id: actorIdSchema, login: z.string(), type: z.string().optional() }).optional(),
  pull_request: z.object({
    number: z.number().int().positive(),
    state: z.string().optional(),
    draft: z.boolean().optional(),
    title: z.string().optional(),
    html_url: z.string().optional(),
    mergeable: z.boolean().nullable().optional(),
    mergeable_state: z.string().nullable().optional(),
    user: z.object({ id: actorIdSchema, login: z.string(), type: z.string().optional() }).nullable().optional(),
    labels: z.array(z.union([z.string(), z.object({ name: z.string() })])).optional(),
    base: z.object({
      ref: z.string().min(1),
      sha: shaSchema,
      repo: z.object({ full_name: fullNameSchema }).optional(),
    }),
    head: z.object({
      ref: z.string().min(1),
      sha: shaSchema,
      repo: z.object({ full_name: fullNameSchema }).nullable().optional(),
    }),
  }),
});

const prClosedSchema = z.object({
  action: z.literal('closed'),
  installation: z.object({ id: z.number().int().positive() }),
  repository: z.object({ id: z.number().int().positive(), full_name: fullNameSchema }),
  pull_request: z.object({
    number: z.number().int().positive(),
    merged: z.boolean(),
  }),
});

export interface NormalizedPrClosedEvent {
  event_kind: 'pr_closed';
  delivery_id: string;
  installation_id: number;
  repo: string;
  pr_number: number;
  merged: boolean;
}

const checkSuiteSchema = z.object({
  action: z.literal('completed'),
  installation: z.object({ id: z.number().int().positive() }),
  repository: z.object({ id: z.number().int().positive(), full_name: fullNameSchema }),
  sender: z.object({ id: actorIdSchema, login: z.string().optional(), type: z.string().optional() }).optional(),
  check_suite: z.object({
    id: z.number().int().positive(),
    head_branch: z.string().nullable().optional(),
    head_sha: shaSchema,
    status: z.string().optional(),
    conclusion: z.enum(['failure', 'timed_out', 'action_required']),
    app: z.object({ slug: z.string().optional(), name: z.string().optional() }).nullable().optional(),
    pull_requests: z.array(z.object({
      number: z.number().int().positive(),
      head: z.object({ sha: shaSchema.optional(), ref: z.string().optional() }).optional(),
      base: z.object({ sha: shaSchema.optional(), ref: z.string().optional() }).optional(),
    })).optional(),
  }),
});

const pushSchema = z.object({
  ref: z.string().startsWith('refs/heads/'),
  before: z.string().optional(),
  after: shaSchema,
  deleted: z.boolean().optional(),
  installation: z.object({ id: z.number().int().positive() }),
  repository: z.object({ id: z.number().int().positive(), full_name: fullNameSchema, default_branch: z.string().optional() }),
  pusher: z.object({ name: z.string().optional() }).optional(),
  sender: z.object({ id: actorIdSchema, login: z.string().optional(), type: z.string().optional() }).optional(),
});

export interface NormalizedPrLifecycleEvent {
  event_kind: 'pr_lifecycle';
  delivery_id: string;
  received_at: string;
  installation_id: number;
  repo: string;
  pr_number: number;
  action: AutomationPrAction;
  draft: boolean;
  title: string;
  html_url: string;
  author_id: string | null;
  author_login: string;
  author_type: string;
  sender_id: string | null;
  sender_login: string;
  labels: string[];
  added_label: string | null;
  base_ref: string;
  base_sha: string;
  head_ref: string;
  head_sha: string;
  head_repo: string | null;
  mergeable: boolean | null;
  mergeable_state: string | null;
}

export interface NormalizedCheckSuiteFailedEvent {
  event_kind: 'check_suite_failed';
  delivery_id: string;
  received_at: string;
  installation_id: number;
  repo: string;
  check_suite_id: number;
  head_branch: string | null;
  head_sha: string;
  conclusion: string;
  app_slug: string | null;
  sender_id: string | null;
  pull_requests: number[];
}

export interface NormalizedBranchUpdatedEvent {
  event_kind: 'branch_updated';
  delivery_id: string;
  received_at: string;
  installation_id: number;
  repo: string;
  branch_ref: string;
  before_sha: string | null;
  after_sha: string;
  pusher_name: string | null;
  sender_id: string | null;
}

export type NormalizedAutomationEvent =
  | NormalizedPrLifecycleEvent
  | NormalizedCheckSuiteFailedEvent
  | NormalizedBranchUpdatedEvent;

export function normalizePullRequestAutomationEvent(
  payload: unknown,
  delivery: string,
  receivedAt = new Date().toISOString(),
): NormalizedPrLifecycleEvent | null {
  const parsed = prLifecycleSchema.safeParse(payload);
  if (!parsed.success) return null;
  const data = parsed.data;
  const pr = data.pull_request;
  const labels = (pr.labels ?? [])
    .map(label => (typeof label === 'string' ? label : label.name))
    .filter(Boolean);
  return {
    event_kind: 'pr_lifecycle',
    delivery_id: delivery,
    received_at: receivedAt,
    installation_id: data.installation.id,
    repo: data.repository.full_name.toLowerCase(),
    pr_number: pr.number,
    action: data.action,
    draft: Boolean(pr.draft),
    title: pr.title ?? '',
    html_url: pr.html_url ?? '',
    author_id: pr.user?.id !== undefined ? String(pr.user.id) : null,
    author_login: pr.user?.login ?? '',
    author_type: pr.user?.type ?? 'User',
    sender_id: data.sender?.id !== undefined ? String(data.sender.id) : null,
    sender_login: data.sender?.login ?? '',
    labels,
    added_label: data.action === 'labeled' ? (data.label?.name ?? null) : null,
    base_ref: pr.base.ref,
    base_sha: pr.base.sha,
    head_ref: pr.head.ref,
    head_sha: pr.head.sha,
    head_repo: pr.head.repo?.full_name?.toLowerCase() ?? null,
    mergeable: pr.mergeable ?? null,
    mergeable_state: pr.mergeable_state ?? null,
  };
}

export function normalizePullRequestClosedEvent(
  payload: unknown,
  delivery: string,
): NormalizedPrClosedEvent | null {
  const parsed = prClosedSchema.safeParse(payload);
  if (!parsed.success) return null;
  return {
    event_kind: 'pr_closed',
    delivery_id: delivery,
    installation_id: parsed.data.installation.id,
    repo: parsed.data.repository.full_name.toLowerCase(),
    pr_number: parsed.data.pull_request.number,
    merged: parsed.data.pull_request.merged,
  };
}

export function normalizeCheckSuiteAutomationEvent(
  payload: unknown,
  delivery: string,
  receivedAt = new Date().toISOString(),
): NormalizedCheckSuiteFailedEvent | null {
  const parsed = checkSuiteSchema.safeParse(payload);
  if (!parsed.success) return null;
  const data = parsed.data;
  const prNumbers = [...new Set((data.check_suite.pull_requests ?? []).map(pr => pr.number))];
  return {
    event_kind: 'check_suite_failed',
    delivery_id: delivery,
    received_at: receivedAt,
    installation_id: data.installation.id,
    repo: data.repository.full_name.toLowerCase(),
    check_suite_id: data.check_suite.id,
    head_branch: data.check_suite.head_branch ?? null,
    head_sha: data.check_suite.head_sha,
    conclusion: data.check_suite.conclusion,
    app_slug: data.check_suite.app?.slug ?? data.check_suite.app?.name ?? null,
    sender_id: data.sender?.id !== undefined ? String(data.sender.id) : null,
    pull_requests: prNumbers,
  };
}

export function normalizePushAutomationEvent(
  payload: unknown,
  delivery: string,
  receivedAt = new Date().toISOString(),
): NormalizedBranchUpdatedEvent | null {
  const parsed = pushSchema.safeParse(payload);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (data.deleted) return null;
  const branchRef = data.ref.slice('refs/heads/'.length);
  if (!branchRef) return null;
  return {
    event_kind: 'branch_updated',
    delivery_id: delivery,
    received_at: receivedAt,
    installation_id: data.installation.id,
    repo: data.repository.full_name.toLowerCase(),
    branch_ref: branchRef,
    before_sha: data.before ?? null,
    after_sha: data.after,
    pusher_name: data.sender?.login ?? data.pusher?.name ?? null,
    sender_id: data.sender?.id !== undefined ? String(data.sender.id) : null,
  };
}
