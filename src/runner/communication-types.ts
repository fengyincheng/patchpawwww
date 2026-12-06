import type { ReviewPayload as ReviewOutput } from '../tasks/review/result.ts';
import type { HumanReply } from '../github/comments.ts';

export type OutboundKind = 'comment' | 'review';
export type OutboundStatus = 'pending' | 'sending' | 'pending_retry' | 'blocked' | 'delivered' | 'cancelled_stale';
export type OutboundLifecycleStatus = 'pending' | 'finalized';
export const LIFECYCLE_PURPOSES = ['pr_review', 'run_notice', 'approval_plan', 'conflict_proposal', 'conflict_repair', 'close_start', 'close_completion', 'close_refusal'] as const;
export type LifecyclePurpose = typeof LIFECYCLE_PURPOSES[number];

export interface DeliveryReceipt {
  id: number;
  html_url: string;
  commit_id?: string;
  published_at?: string;
  reused?: boolean;
  remote_adopted?: boolean;
}

export interface CommentPayload {
  body: string;
  mentions: string[];
  bot_login?: string;
  legacy_markers?: string[];
}

export interface ReviewPayload {
  head_sha: string;
  review: ReviewOutput;
  mentions: string[];
  bot_login?: string;
  run_id: string;
  allow_legacy?: boolean;
}

export interface SafeCommunicationError {
  status: number | null;
  code: string | null;
  name: string | null;
  category: string;
  /** Optional for legacy rows; new producers always persist the retry decision. */
  classification?: 'retryable' | 'permanent';
  message?: string | null;
  documentation_url?: string | null;
  request_id?: string | null;
  retry_after_ms?: number | null;
}

export interface OutboundItem {
  version: 1;
  delivery_id: string;
  semantic_key: string;
  repo: string;
  pr_number: number;
  /** SQLite row id exposed at the domain boundary for compatibility with old callers. */
  sequence: number;
  kind: OutboundKind;
  purpose: string;
  created_at: string;
  updated_at?: string;
  status: OutboundStatus;
  payload: CommentPayload | ReviewPayload;
  marker: string;
  source: Record<string, string | number | null | undefined>;
  attempt_count: number;
  last_attempt_at: string | null;
  next_attempt_at: string;
  sending_until_at?: string | null;
  last_error: SafeCommunicationError | null;
  receipt: DeliveryReceipt | null;
  lifecycle_status: OutboundLifecycleStatus;
  finalized_at: string | null;
  finalization_attempt_count: number;
  finalization_last_error: SafeCommunicationError | null;
  next_finalization_at: string | null;
}

export interface InboundRecord {
  version: 1;
  delivery_id: string;
  repo: string;
  pr_number: number;
  comment_id: number;
  reply: HumanReply;
  status: InboundStatus;
  attempt_count: number;
  next_attempt_at: string;
  last_error: SafeCommunicationError | null;
  rejected_reason?: string;
  created_at?: string;
  updated_at?: string;
}

export type InboundStatus = 'pending_verification' | 'verified' | 'rejected' | 'dispatched' | 'retired';

export type AutomationEventKind = 'pr_lifecycle' | 'check_suite_failed' | 'branch_updated';
export type AutomationEventStatus = 'pending' | 'completed' | 'failed';
export type AutomationTriggerStatus = 'pending_check' | 'queued' | 'running' | 'dispatched' | 'skipped' | 'failed';

export interface AutomationEventRecord {
  id: number;
  delivery_id: string;
  repo: string;
  event_kind: AutomationEventKind;
  pr_number: number | null;
  branch_ref: string | null;
  head_sha: string | null;
  payload: Record<string, unknown>;
  status: AutomationEventStatus;
  attempt_count: number;
  next_attempt_at: string;
  last_error: SafeCommunicationError | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationTriggerContext {
  event_delivery_id: string;
  event_kind: AutomationEventKind;
  installation_id?: number;
  source_action?: string;
  source_reason?: string;
  added_label?: string | null;
  check_suite_id?: number;
  check_conclusion?: string;
  branch_ref?: string;
  pr_title?: string;
  pr_html_url?: string;
  pr_author?: string;
  base_ref?: string;
  summary?: string;
}

export interface AutomationTriggerRecord {
  id: number;
  trigger_id: string;
  event_id: number;
  repo: string;
  repository_id: string;
  pr_number: number;
  rule_id: string;
  rule_slug: string;
  rule_display_name: string;
  trigger_type: string;
  command_id: string;
  command_slash_name: string;
  head_sha: string | null;
  base_sha: string | null;
  dedupe_key: string | null;
  status: AutomationTriggerStatus;
  skip_reason: string | null;
  run_id: string | null;
  attempt_count: number;
  next_attempt_at: string;
  last_error: SafeCommunicationError | null;
  context: AutomationTriggerContext;
  created_at: string;
  updated_at: string;
}
