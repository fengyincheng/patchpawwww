/**
 * Drizzle ORM table definitions used for typed PostgreSQL queries (`src/control-plane/pg-data.ts`).
 * Runtime DDL and schema convergence are managed solely by `src/db/bootstrap.ts`.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// Control-plane tables (17 tables)
// ---------------------------------------------------------------------------

export const controlPlaneMeta = pgTable('control_plane_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const controlPlaneMigrations = pgTable('control_plane_migrations', {
  version: integer('version').primaryKey(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
});

export const builtinAssetMigrations = pgTable('builtin_asset_migrations', {
  id: text('id').primaryKey(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
  reportJson: jsonb('report_json').$type<Record<string, unknown>>().notNull(),
});

export const repositories = pgTable('repositories', {
  id: text('id').primaryKey(),
  fullNameNormalized: text('full_name_normalized').notNull().unique(),
  displayName: text('display_name').notNull(),
  scmKind: text('scm_kind').notNull().default('github'),
  connectionId: text('connection_id'),
  remoteProjectId: text('remote_project_id'),
  pathWithNamespace: text('path_with_namespace'),
  webUrl: text('web_url'),
  cloneUrl: text('clone_url'),
  storageKey: text('storage_key').notNull().default(''),
  issuesEnabled: boolean('issues_enabled').notNull().default(true),
  issuesMaxPerPr: integer('issues_max_per_pr').notNull().default(7),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('repositories_scm_kind_check', sql`${table.scmKind} IN ('github', 'gitlab')`),
  check('repositories_issues_max_per_pr_check', sql`${table.issuesMaxPerPr} >= 1 AND ${table.issuesMaxPerPr} <= 50`),
  check('repositories_revision_check', sql`${table.revision} > 0`),
  uniqueIndex('repositories_full_name_lower_uidx').on(sql`lower(${table.fullNameNormalized})`),
  uniqueIndex('repositories_connection_remote')
    .on(table.connectionId, table.remoteProjectId)
    .where(sql`${table.connectionId} IS NOT NULL AND ${table.remoteProjectId} IS NOT NULL`),
  index('repositories_storage_key').on(table.storageKey),
]);

export const scmConnections = pgTable('scm_connections', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  instanceUrl: text('instance_url').notNull(),
  credentialRef: text('credential_ref'),
  webhookMode: text('webhook_mode').notNull().default('secret'),
  webhookSecretRef: text('webhook_secret_ref'),
  botUserId: text('bot_user_id'),
  botLogin: text('bot_login'),
  projectIdsJson: jsonb('project_ids_json').$type<string[]>().notNull().default([]),
  enabled: boolean('enabled').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('scm_connections_kind_check', sql`${table.kind} IN ('github', 'gitlab')`),
  check('scm_connections_webhook_mode_check', sql`${table.webhookMode} IN ('secret', 'signing')`),
  check('scm_connections_revision_check', sql`${table.revision} > 0`),
  uniqueIndex('scm_connections_instance').on(table.kind, table.instanceUrl, table.id),
]);

export const promptAssets = pgTable('prompt_assets', {
  id: text('id').primaryKey(),
  scope: text('scope').notNull(),
  repositoryId: text('repository_id').references(() => repositories.id, { onDelete: 'restrict' }),
  slug: text('slug').notNull(),
  title: text('title').notNull(),
  role: text('role'),
  content: text('content').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  sourcePublicId: text('source_public_id'),
  sourcePublicRevision: integer('source_public_revision'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('prompt_assets_scope_check', sql`${table.scope} IN ('public', 'repository')`),
  check('prompt_assets_revision_check', sql`${table.revision} > 0`),
  check('prompt_assets_scope_repo_check', sql`(${table.scope} = 'public' AND ${table.repositoryId} IS NULL) OR (${table.scope} = 'repository' AND ${table.repositoryId} IS NOT NULL)`),
  check('prompt_assets_source_public_rev_check', sql`${table.sourcePublicRevision} IS NULL OR ${table.sourcePublicRevision} > 0`),
  uniqueIndex('prompt_public_slug').on(table.slug).where(sql`${table.scope} = 'public'`),
  uniqueIndex('prompt_repository_slug').on(table.repositoryId, table.slug).where(sql`${table.scope} = 'repository'`),
  uniqueIndex('prompt_public_active_role').on(table.role).where(sql`${table.scope} = 'public' AND ${table.role} IS NOT NULL AND ${table.enabled} = true`),
  uniqueIndex('prompt_repository_active_role').on(table.repositoryId, table.role).where(sql`${table.scope} = 'repository' AND ${table.role} IS NOT NULL AND ${table.enabled} = true`),
  index('prompt_assets_repository').on(table.repositoryId, table.slug),
]);

export const skillAssets = pgTable('skill_assets', {
  id: text('id').primaryKey(),
  scope: text('scope').notNull(),
  repositoryId: text('repository_id').references(() => repositories.id, { onDelete: 'restrict' }),
  slug: text('slug').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  content: text('content').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  sourcePublicId: text('source_public_id'),
  sourcePublicRevision: integer('source_public_revision'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('skill_assets_scope_check', sql`${table.scope} IN ('public', 'repository')`),
  check('skill_assets_revision_check', sql`${table.revision} > 0`),
  check('skill_assets_scope_repo_check', sql`(${table.scope} = 'public' AND ${table.repositoryId} IS NULL) OR (${table.scope} = 'repository' AND ${table.repositoryId} IS NOT NULL)`),
  check('skill_assets_source_public_rev_check', sql`${table.sourcePublicRevision} IS NULL OR ${table.sourcePublicRevision} > 0`),
  uniqueIndex('skill_public_slug').on(table.slug).where(sql`${table.scope} = 'public'`),
  uniqueIndex('skill_repository_slug').on(table.repositoryId, table.slug).where(sql`${table.scope} = 'repository'`),
  index('skill_assets_repository').on(table.repositoryId, table.slug),
]);

export const providers = pgTable('providers', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  displayName: text('display_name').notNull(),
  baseUrl: text('base_url').notNull(),
  credentialRef: text('credential_ref'),
  requestOptionsJson: jsonb('request_options_json').$type<Record<string, string | number | boolean>>().notNull().default({}),
  embeddingEnabled: boolean('embedding_enabled').notNull().default(false),
  embeddingModel: text('embedding_model'),
  embeddingDimension: integer('embedding_dimension'),
  embeddingBaseUrl: text('embedding_base_url'),
  enabled: boolean('enabled').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('providers_type_check', sql`${table.type} IN ('zhipu', 'deepseek', 'openrouter', 'kimi', 'qwen')`),
  check('providers_embedding_dimension_check', sql`${table.embeddingDimension} IS NULL OR ${table.embeddingDimension} > 0`),
  check('providers_revision_check', sql`${table.revision} > 0`),
]);

export const providerModels = pgTable('provider_models', {
  id: text('id').primaryKey(),
  providerId: text('provider_id').notNull().references(() => providers.id, { onDelete: 'restrict' }),
  modelIdentifier: text('model_identifier').notNull(),
  displayName: text('display_name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('provider_models_revision_check', sql`${table.revision} > 0`),
  unique('provider_models_provider_identifier_uidx').on(table.providerId, table.modelIdentifier),
]);

export const commands = pgTable('commands', {
  id: text('id').primaryKey(),
  repositoryId: text('repository_id').notNull().references(() => repositories.id, { onDelete: 'restrict' }),
  slashName: text('slash_name').notNull(),
  displayName: text('display_name').notNull(),
  description: text('description').notNull().default(''),
  executionType: text('execution_type').notNull(),
  permission: text('permission').notNull(),
  providerModelId: text('provider_model_id').notNull().references(() => providerModels.id, { onDelete: 'restrict' }),
  enabled: boolean('enabled').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('commands_execution_type_check', sql`${table.executionType} IN ('custom', 'review', 'repair', 'ci', 'conflict')`),
  check('commands_permission_check', sql`${table.permission} IN ('read_only', 'read_write', 'read_write_approval')`),
  check('commands_revision_check', sql`${table.revision} > 0`),
  unique('commands_repository_slash_uidx').on(table.repositoryId, table.slashName),
  index('commands_repository').on(table.repositoryId, table.slashName),
]);

export const commandPrompts = pgTable('command_prompts', {
  commandId: text('command_id').notNull().references(() => commands.id, { onDelete: 'cascade' }),
  promptAssetId: text('prompt_asset_id').notNull().references(() => promptAssets.id, { onDelete: 'restrict' }),
  position: integer('position').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  bindingKind: text('binding_kind').notNull().default('main'),
}, table => [
  primaryKey({ columns: [table.commandId, table.position] }),
  unique('command_prompts_command_asset_uidx').on(table.commandId, table.promptAssetId),
  check('command_prompts_position_check', sql`${table.position} > 0`),
  check('command_prompts_binding_kind_check', sql`${table.bindingKind} IN ('main', 'common', 'auxiliary')`),
]);

export const commandSkills = pgTable('command_skills', {
  commandId: text('command_id').notNull().references(() => commands.id, { onDelete: 'cascade' }),
  skillAssetId: text('skill_asset_id').notNull().references(() => skillAssets.id, { onDelete: 'restrict' }),
  position: integer('position').notNull(),
  enabled: boolean('enabled').notNull().default(true),
}, table => [
  primaryKey({ columns: [table.commandId, table.position] }),
  unique('command_skills_command_asset_uidx').on(table.commandId, table.skillAssetId),
  check('command_skills_position_check', sql`${table.position} > 0`),
]);

export const conversationProfiles = pgTable('conversation_profiles', {
  id: text('id').primaryKey(),
  repositoryId: text('repository_id').notNull().unique().references(() => repositories.id, { onDelete: 'restrict' }),
  displayName: text('display_name').notNull(),
  providerModelId: text('provider_model_id').notNull().references(() => providerModels.id, { onDelete: 'restrict' }),
  enabled: boolean('enabled').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('conversation_profiles_revision_check', sql`${table.revision} > 0`),
]);

export const profilePrompts = pgTable('profile_prompts', {
  profileId: text('profile_id').notNull().references(() => conversationProfiles.id, { onDelete: 'cascade' }),
  promptAssetId: text('prompt_asset_id').notNull().references(() => promptAssets.id, { onDelete: 'restrict' }),
  position: integer('position').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  bindingKind: text('binding_kind').notNull().default('main'),
}, table => [
  primaryKey({ columns: [table.profileId, table.position] }),
  unique('profile_prompts_profile_asset_uidx').on(table.profileId, table.promptAssetId),
  check('profile_prompts_position_check', sql`${table.position} > 0`),
  check('profile_prompts_binding_kind_check', sql`${table.bindingKind} IN ('main', 'common', 'auxiliary')`),
]);

export const profileSkills = pgTable('profile_skills', {
  profileId: text('profile_id').notNull().references(() => conversationProfiles.id, { onDelete: 'cascade' }),
  skillAssetId: text('skill_asset_id').notNull().references(() => skillAssets.id, { onDelete: 'restrict' }),
  position: integer('position').notNull(),
  enabled: boolean('enabled').notNull().default(true),
}, table => [
  primaryKey({ columns: [table.profileId, table.position] }),
  unique('profile_skills_profile_asset_uidx').on(table.profileId, table.skillAssetId),
  check('profile_skills_position_check', sql`${table.position} > 0`),
]);

export const bootstrapMarkers = pgTable('bootstrap_markers', {
  id: text('id').primaryKey(),
  repositoryId: text('repository_id').references(() => repositories.id, { onDelete: 'restrict' }),
  seedKey: text('seed_key').notNull(),
  resourceKind: text('resource_kind').notNull(),
  resourceId: text('resource_id'),
  sourceDigest: text('source_digest').notNull(),
  sourceRevision: integer('source_revision'),
  state: text('state').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('bootstrap_markers_state_check', sql`${table.state} IN ('seeded', 'override', 'disabled', 'tombstone')`),
  uniqueIndex('bootstrap_marker_scope_key').on(sql`COALESCE(${table.repositoryId}, '')`, table.seedKey),
  index('bootstrap_marker_resource').on(table.resourceKind, table.resourceId),
]);

export const workflowRules = pgTable('workflow_rules', {
  id: text('id').primaryKey(),
  repositoryId: text('repository_id').notNull().references(() => repositories.id, { onDelete: 'restrict' }),
  slug: text('slug').notNull(),
  displayName: text('display_name').notNull(),
  description: text('description').notNull().default(''),
  triggerType: text('trigger_type').notNull(),
  commandId: text('command_id').notNull().references(() => commands.id, { onDelete: 'restrict' }),
  enabled: boolean('enabled').notNull().default(false),
  filtersJson: jsonb('filters_json').$type<Record<string, unknown>>().notNull().default({}),
  guardrailsJson: jsonb('guardrails_json').$type<Record<string, unknown>>().notNull().default({}),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('workflow_rules_trigger_type_check', sql`${table.triggerType} IN ('pr_opened', 'pr_synchronized', 'pr_labeled', 'ci_failed', 'pr_conflicted')`),
  check('workflow_rules_revision_check', sql`${table.revision} > 0`),
  unique('workflow_rules_repository_slug_uidx').on(table.repositoryId, table.slug),
  index('workflow_rules_repository_trigger').on(table.repositoryId, table.triggerType, table.enabled),
  index('workflow_rules_command').on(table.commandId),
]);

// ---------------------------------------------------------------------------
// Communication tables (5 tables)
// ---------------------------------------------------------------------------

export const communicationMeta = pgTable('communication_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const outboundDelivery = pgTable('outbound_delivery', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
  deliveryId: text('delivery_id').notNull().unique(),
  semanticKey: text('semantic_key').notNull(),
  repo: text('repo').notNull(),
  prNumber: integer('pr_number').notNull(),
  kind: text('kind').notNull(),
  purpose: text('purpose').notNull(),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  marker: text('marker').notNull(),
  sourceJson: jsonb('source_json').$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  sendingUntilAt: timestamp('sending_until_at', { withTimezone: true }),
  lastErrorJson: jsonb('last_error_json').$type<Record<string, unknown> | null>(),
  receiptJson: jsonb('receipt_json').$type<Record<string, unknown> | null>(),
  lifecycleStatus: text('lifecycle_status').notNull(),
  finalizedAt: timestamp('finalized_at', { withTimezone: true }),
  finalizationAttemptCount: integer('finalization_attempt_count').notNull().default(0),
  finalizationLastErrorJson: jsonb('finalization_last_error_json').$type<Record<string, unknown> | null>(),
  nextFinalizationAt: timestamp('next_finalization_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('outbound_delivery_pr_number_check', sql`${table.prNumber} > 0`),
  check('outbound_delivery_kind_check', sql`${table.kind} IN ('comment', 'review')`),
  check('outbound_delivery_status_check', sql`${table.status} IN ('pending', 'sending', 'pending_retry', 'blocked', 'delivered', 'cancelled_stale')`),
  check('outbound_delivery_lifecycle_check', sql`${table.lifecycleStatus} IN ('pending', 'finalized')`),
  uniqueIndex('outbound_delivery_repo_pr_semantic_uidx').on(sql`lower(${table.repo})`, table.prNumber, table.semanticKey),
  index('idx_outbound_pr_order').on(sql`lower(${table.repo})`, table.prNumber, table.id),
  index('idx_outbound_due').on(table.status, table.nextAttemptAt),
  index('idx_outbound_finalization_due').on(table.lifecycleStatus, table.nextFinalizationAt),
]);

export const inboundComment = pgTable('inbound_comment', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
  deliveryId: text('delivery_id').notNull(),
  repo: text('repo').notNull(),
  prNumber: integer('pr_number').notNull(),
  commentId: bigint('comment_id', { mode: 'number' }).notNull(),
  replyJson: jsonb('reply_json').$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  lastErrorJson: jsonb('last_error_json').$type<Record<string, unknown> | null>(),
  rejectedReason: text('rejected_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('inbound_comment_pr_number_check', sql`${table.prNumber} > 0`),
  check('inbound_comment_status_check', sql`${table.status} IN ('pending_verification', 'verified', 'rejected', 'dispatched', 'retired')`),
  uniqueIndex('inbound_comment_repo_pr_comment_uidx').on(sql`lower(${table.repo})`, table.prNumber, table.commentId),
  index('idx_inbound_due').on(table.status, table.nextAttemptAt),
]);

export const automationEvent = pgTable('automation_event', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
  deliveryId: text('delivery_id').notNull().unique(),
  repo: text('repo').notNull(),
  eventKind: text('event_kind').notNull(),
  prNumber: integer('pr_number'),
  branchRef: text('branch_ref'),
  headSha: text('head_sha'),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  lastErrorJson: jsonb('last_error_json').$type<Record<string, unknown> | null>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('automation_event_kind_check', sql`${table.eventKind} IN ('pr_lifecycle', 'check_suite_failed', 'branch_updated')`),
  check('automation_event_status_check', sql`${table.status} IN ('pending', 'completed', 'failed')`),
  index('idx_automation_event_due').on(table.status, table.nextAttemptAt),
  index('idx_automation_event_repo_lower').on(sql`lower(${table.repo})`),
]);

export const automationTrigger = pgTable('automation_trigger', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
  triggerId: text('trigger_id').notNull().unique(),
  eventId: bigint('event_id', { mode: 'number' }).notNull().references(() => automationEvent.id, { onDelete: 'cascade' }),
  repo: text('repo').notNull(),
  repositoryId: text('repository_id').notNull(),
  prNumber: integer('pr_number').notNull(),
  ruleId: text('rule_id').notNull(),
  ruleSlug: text('rule_slug').notNull(),
  ruleDisplayName: text('rule_display_name').notNull().default(''),
  triggerType: text('trigger_type').notNull(),
  commandId: text('command_id').notNull(),
  commandSlashName: text('command_slash_name').notNull(),
  headSha: text('head_sha'),
  baseSha: text('base_sha'),
  dedupeKey: text('dedupe_key'),
  status: text('status').notNull(),
  skipReason: text('skip_reason'),
  runId: text('run_id'),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  lastErrorJson: jsonb('last_error_json').$type<Record<string, unknown> | null>(),
  contextJson: jsonb('context_json').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, table => [
  check('automation_trigger_pr_number_check', sql`${table.prNumber} > 0`),
  check('automation_trigger_status_check', sql`${table.status} IN ('pending_check', 'queued', 'running', 'dispatched', 'skipped', 'failed')`),
  index('idx_automation_trigger_due').on(table.status, table.nextAttemptAt),
  index('idx_automation_trigger_pr_queue').on(sql`lower(${table.repo})`, table.prNumber, table.status, table.id),
  index('idx_automation_trigger_dedupe').on(sql`lower(${table.repo})`, table.prNumber, table.ruleId, table.dedupeKey),
  index('idx_automation_trigger_recent').on(sql`${table.createdAt} DESC`, sql`${table.id} DESC`),
]);

// ---------------------------------------------------------------------------
// PR & Long-Term Memory tables (5 tables)
// ---------------------------------------------------------------------------

export const prThreads = pgTable('pr_threads', {
  threadId: text('thread_id').primaryKey(),
  repoNormalized: text('repo_normalized').notNull(),
  prNumber: integer('pr_number').notNull(),
  generation: integer('generation').notNull().default(1),
  historyVersion: bigint('history_version', { mode: 'number' }).notNull().default(0),
  summaryText: text('summary_text'),
  summaryThroughSeq: bigint('summary_through_seq', { mode: 'number' }).notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('pr_threads_pr_number_check', sql`${table.prNumber} > 0`),
  check('pr_threads_generation_check', sql`${table.generation} >= 1`),
  check('pr_threads_history_version_check', sql`${table.historyVersion} >= 0`),
  index('idx_pr_threads_repo_pr').on(sql`lower(${table.repoNormalized})`, table.prNumber),
]);

export const prRuns = pgTable('pr_runs', {
  runId: text('run_id').primaryKey(),
  threadId: text('thread_id').notNull(),
  repoNormalized: text('repo_normalized').notNull(),
  prNumber: integer('pr_number').notNull(),
  generation: integer('generation').notNull().default(1),
  baseHistoryVersion: bigint('base_history_version', { mode: 'number' }).notNull().default(0),
  taskType: text('task_type').notNull(),
  isolationMode: text('isolation_mode').notNull().default('shared_direct'),
  actorId: text('actor_id'),
  status: text('status').notNull().default('running'),
  hasCompletedTurn: boolean('has_completed_turn').notNull().default(false),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('pr_runs_isolation_mode_check', sql`${table.isolationMode} IN ('shared_direct', 'isolated_snapshot')`),
  index('idx_pr_runs_thread').on(table.threadId, table.generation, sql`${table.startedAt} DESC`),
  index('idx_pr_runs_repo_pr').on(sql`lower(${table.repoNormalized})`, table.prNumber),
]);

export const prMessages = pgTable('pr_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  threadId: text('thread_id').notNull().references(() => prThreads.threadId, { onDelete: 'cascade' }),
  generation: integer('generation').notNull().default(1),
  runId: text('run_id').notNull(),
  commitSeq: bigint('commit_seq', { mode: 'number' }).notNull(),
  turnIndex: integer('turn_index').notNull().default(0),
  stepIndex: integer('step_index').notNull().default(0),
  role: text('role').notNull(),
  contentJson: jsonb('content_json').$type<unknown>().notNull(),
  contentChars: integer('content_chars').notNull().default(0),
  tokenEstimate: integer('token_estimate').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('pr_messages_thread_gen_seq_uidx').on(table.threadId, table.generation, table.commitSeq),
  index('idx_pr_messages_thread_order').on(table.threadId, table.generation, table.commitSeq),
  index('idx_pr_messages_run').on(table.runId, table.turnIndex, table.stepIndex),
]);

export const memoryItems = pgTable('memory_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  scopeType: text('scope_type').notNull(),
  scopeKey: text('scope_key').notNull(),
  generation: integer('generation').notNull().default(1),
  factKey: text('fact_key').notNull(),
  kind: text('kind').notNull().default('fact'),
  authorityTier: text('authority_tier').notNull(),
  sourceActorId: text('source_actor_id'),
  sourceRunId: text('source_run_id'),
  content: text('content').notNull(),
  keywords: text('keywords').array().notNull().default(sql`'{}'::text[]`),
  embedding: vector('embedding', { dimensions: 1536 }),
  status: text('status').notNull().default('active'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('memory_items_scope_type_check', sql`${table.scopeType} IN ('repo', 'pr', 'user')`),
  check('memory_items_authority_tier_check', sql`${table.authorityTier} IN ('manual', 'explicit_declaration', 'auto_extracted')`),
  check('memory_items_status_check', sql`${table.status} IN ('active', 'deleted')`),
  uniqueIndex('memory_items_scope_fact_active_uidx')
    .on(table.scopeType, table.scopeKey, table.generation, table.factKey)
    .where(sql`${table.status} = 'active'`),
  index('idx_memory_items_scope_status').on(table.scopeType, table.scopeKey, table.status, sql`${table.updatedAt} DESC`),
  index('idx_memory_items_keywords_gin').using('gin', table.keywords),
  index('idx_memory_items_embedding_hnsw')
    .using('hnsw', table.embedding.op('vector_cosine_ops'))
    .where(sql`${table.embedding} IS NOT NULL AND ${table.status} = 'active'`),
]);

export const memoryJobs = pgTable('memory_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobType: text('job_type').notNull(),
  dedupeKey: text('dedupe_key'),
  threadId: text('thread_id'),
  repoNormalized: text('repo_normalized'),
  prNumber: integer('pr_number'),
  generation: integer('generation'),
  runId: text('run_id'),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status').notNull().default('pending'),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  lockedUntilAt: timestamp('locked_until_at', { withTimezone: true }),
  lastErrorJson: jsonb('last_error_json').$type<Record<string, unknown> | null>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('memory_jobs_status_check', sql`${table.status} IN ('pending', 'running', 'completed', 'failed', 'cancelled')`),
  uniqueIndex('memory_jobs_active_dedupe_uidx')
    .on(table.dedupeKey)
    .where(sql`${table.dedupeKey} IS NOT NULL AND ${table.status} IN ('pending', 'running')`),
  index('idx_memory_jobs_due').on(table.status, table.nextAttemptAt, table.createdAt),
]);

export const memoryOutbox = memoryJobs;

// ---------------------------------------------------------------------------
// GitHub global & per-repo tiered authorization tables (4 tables)
// ---------------------------------------------------------------------------

export const globalAccessPolicies = pgTable('global_access_policies', {
  id: text('id').primaryKey(),
  allowStrangerLv0: boolean('allow_stranger_lv0').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const globalActorPermissions = pgTable('global_actor_permissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  githubUserId: text('github_user_id').notNull(),
  loginCached: text('login_cached'),
  tier: text('tier').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('global_actor_permissions_tier_check', sql`${table.tier} IN ('blocked', 'lv0', 'lv1', 'lv2')`),
  unique('global_actor_permissions_user_uidx').on(table.githubUserId),
  index('idx_global_actor_perms_tier').on(table.tier),
]);

export const repositoryAccessPolicies = pgTable('repository_access_policies', {
  repositoryId: text('repository_id').primaryKey().references(() => repositories.id, { onDelete: 'cascade' }),
  inheritGlobal: boolean('inherit_global').notNull().default(true),
  allowStrangerLv0: boolean('allow_stranger_lv0').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const repositoryActorPermissions = pgTable('repository_actor_permissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  repositoryId: text('repository_id').notNull().references(() => repositories.id, { onDelete: 'cascade' }),
  githubUserId: text('github_user_id').notNull(),
  loginCached: text('login_cached'),
  tier: text('tier').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('repository_actor_permissions_tier_check', sql`${table.tier} IN ('blocked', 'lv0', 'lv1', 'lv2')`),
  unique('repository_actor_permissions_repo_user_uidx').on(table.repositoryId, table.githubUserId),
  index('idx_repo_actor_perms_repo_tier').on(table.repositoryId, table.tier),
]);

export const schema = {
  controlPlaneMeta,
  controlPlaneMigrations,
  builtinAssetMigrations,
  repositories,
  scmConnections,
  promptAssets,
  skillAssets,
  providers,
  providerModels,
  commands,
  commandPrompts,
  commandSkills,
  conversationProfiles,
  profilePrompts,
  profileSkills,
  bootstrapMarkers,
  workflowRules,
  communicationMeta,
  outboundDelivery,
  inboundComment,
  automationEvent,
  automationTrigger,
  prThreads,
  prRuns,
  prMessages,
  memoryItems,
  memoryJobs,
  globalAccessPolicies,
  globalActorPermissions,
  repositoryAccessPolicies,
  repositoryActorPermissions,
};
