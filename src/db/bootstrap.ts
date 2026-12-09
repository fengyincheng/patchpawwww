import type { Pool, PoolClient } from 'pg';
import { getSharedPgPool } from './pool.ts';

export const PG_CONTROL_PLANE_SCHEMA_VERSION = '7';
export const PG_CONTROL_PLANE_MIGRATION_VERSION = 7;
export const PG_COMMUNICATION_SCHEMA_VERSION = '2';

const PG_SCHEMA_LOCK_ID = 728249101;
const bootstrappedPools = new WeakSet<Pool>();
const inFlightBootstraps = new WeakMap<Pool, Promise<void>>();

export const PG_FULL_SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS control_plane_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS control_plane_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS builtin_asset_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL,
  report_json JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS repositories (
  id TEXT PRIMARY KEY,
  full_name_normalized TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  scm_kind TEXT NOT NULL DEFAULT 'github' CHECK (scm_kind IN ('github', 'gitlab')),
  connection_id TEXT,
  remote_project_id TEXT,
  path_with_namespace TEXT,
  web_url TEXT,
  clone_url TEXT,
  storage_key TEXT NOT NULL DEFAULT '',
  issues_enabled BOOLEAN NOT NULL DEFAULT true,
  issues_max_per_pr INTEGER NOT NULL DEFAULT 7 CHECK (issues_max_per_pr >= 1 AND issues_max_per_pr <= 50),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS repositories_full_name_lower_uidx ON repositories (lower(full_name_normalized));
CREATE UNIQUE INDEX IF NOT EXISTS repositories_connection_remote ON repositories(connection_id, remote_project_id)
  WHERE connection_id IS NOT NULL AND remote_project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS repositories_storage_key ON repositories(storage_key);
ALTER TABLE repositories ADD COLUMN IF NOT EXISTS issues_enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE repositories ADD COLUMN IF NOT EXISTS issues_max_per_pr INTEGER NOT NULL DEFAULT 7;

CREATE TABLE IF NOT EXISTS scm_connections (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('github', 'gitlab')),
  instance_url TEXT NOT NULL,
  credential_ref TEXT,
  webhook_mode TEXT NOT NULL DEFAULT 'secret' CHECK (webhook_mode IN ('secret', 'signing')),
  webhook_secret_ref TEXT,
  bot_user_id TEXT,
  bot_login TEXT,
  project_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT true,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS scm_connections_instance ON scm_connections(kind, instance_url, id);

CREATE TABLE IF NOT EXISTS prompt_assets (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('public', 'repository')),
  repository_id TEXT REFERENCES repositories(id) ON DELETE RESTRICT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  role TEXT,
  content TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  source_public_id TEXT,
  source_public_revision INTEGER CHECK (source_public_revision IS NULL OR source_public_revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK ((scope = 'public' AND repository_id IS NULL) OR (scope = 'repository' AND repository_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS prompt_public_slug ON prompt_assets(slug) WHERE scope = 'public';
CREATE UNIQUE INDEX IF NOT EXISTS prompt_repository_slug ON prompt_assets(repository_id, slug) WHERE scope = 'repository';
CREATE UNIQUE INDEX IF NOT EXISTS prompt_public_active_role ON prompt_assets(role) WHERE scope = 'public' AND role IS NOT NULL AND enabled = true;
CREATE UNIQUE INDEX IF NOT EXISTS prompt_repository_active_role ON prompt_assets(repository_id, role)
  WHERE scope = 'repository' AND role IS NOT NULL AND enabled = true;
CREATE INDEX IF NOT EXISTS prompt_assets_repository ON prompt_assets(repository_id, slug);

CREATE TABLE IF NOT EXISTS skill_assets (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('public', 'repository')),
  repository_id TEXT REFERENCES repositories(id) ON DELETE RESTRICT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  source_public_id TEXT,
  source_public_revision INTEGER CHECK (source_public_revision IS NULL OR source_public_revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK ((scope = 'public' AND repository_id IS NULL) OR (scope = 'repository' AND repository_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS skill_public_slug ON skill_assets(slug) WHERE scope = 'public';
CREATE UNIQUE INDEX IF NOT EXISTS skill_repository_slug ON skill_assets(repository_id, slug) WHERE scope = 'repository';
CREATE INDEX IF NOT EXISTS skill_assets_repository ON skill_assets(repository_id, slug);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('zhipu', 'deepseek', 'openrouter', 'kimi', 'qwen')),
  display_name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  credential_ref TEXT,
  request_options_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding_enabled BOOLEAN NOT NULL DEFAULT false,
  embedding_model TEXT,
  embedding_dimension INTEGER CHECK (embedding_dimension IS NULL OR embedding_dimension > 0),
  embedding_base_url TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE providers ADD COLUMN IF NOT EXISTS embedding_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE providers ADD COLUMN IF NOT EXISTS embedding_model TEXT;
ALTER TABLE providers ADD COLUMN IF NOT EXISTS embedding_dimension INTEGER;
ALTER TABLE providers ADD COLUMN IF NOT EXISTS embedding_base_url TEXT;

CREATE TABLE IF NOT EXISTS provider_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE RESTRICT,
  model_identifier TEXT NOT NULL,
  display_name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE(provider_id, model_identifier)
);

CREATE TABLE IF NOT EXISTS commands (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  slash_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  execution_type TEXT NOT NULL CHECK (execution_type IN ('custom', 'review', 'repair', 'ci', 'conflict')),
  permission TEXT NOT NULL CHECK (permission IN ('read_only', 'read_write', 'read_write_approval')),
  provider_model_id TEXT NOT NULL REFERENCES provider_models(id) ON DELETE RESTRICT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE(repository_id, slash_name)
);
CREATE INDEX IF NOT EXISTS commands_repository ON commands(repository_id, slash_name);

CREATE TABLE IF NOT EXISTS command_prompts (
  command_id TEXT NOT NULL REFERENCES commands(id) ON DELETE CASCADE,
  prompt_asset_id TEXT NOT NULL REFERENCES prompt_assets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 0),
  enabled BOOLEAN NOT NULL DEFAULT true,
  binding_kind TEXT NOT NULL DEFAULT 'main' CHECK (binding_kind IN ('main', 'common', 'auxiliary')),
  PRIMARY KEY(command_id, position),
  UNIQUE(command_id, prompt_asset_id)
);

CREATE TABLE IF NOT EXISTS command_skills (
  command_id TEXT NOT NULL REFERENCES commands(id) ON DELETE CASCADE,
  skill_asset_id TEXT NOT NULL REFERENCES skill_assets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 0),
  enabled BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY(command_id, position),
  UNIQUE(command_id, skill_asset_id)
);

CREATE TABLE IF NOT EXISTS conversation_profiles (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL UNIQUE REFERENCES repositories(id) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  provider_model_id TEXT NOT NULL REFERENCES provider_models(id) ON DELETE RESTRICT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS profile_prompts (
  profile_id TEXT NOT NULL REFERENCES conversation_profiles(id) ON DELETE CASCADE,
  prompt_asset_id TEXT NOT NULL REFERENCES prompt_assets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 0),
  enabled BOOLEAN NOT NULL DEFAULT true,
  binding_kind TEXT NOT NULL DEFAULT 'main' CHECK (binding_kind IN ('main', 'common', 'auxiliary')),
  PRIMARY KEY(profile_id, position),
  UNIQUE(profile_id, prompt_asset_id)
);

CREATE TABLE IF NOT EXISTS profile_skills (
  profile_id TEXT NOT NULL REFERENCES conversation_profiles(id) ON DELETE CASCADE,
  skill_asset_id TEXT NOT NULL REFERENCES skill_assets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 0),
  enabled BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY(profile_id, position),
  UNIQUE(profile_id, skill_asset_id)
);

CREATE TABLE IF NOT EXISTS bootstrap_markers (
  id TEXT PRIMARY KEY,
  repository_id TEXT REFERENCES repositories(id) ON DELETE RESTRICT,
  seed_key TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT,
  source_digest TEXT NOT NULL,
  source_revision INTEGER,
  state TEXT NOT NULL CHECK (state IN ('seeded', 'override', 'disabled', 'tombstone')),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS bootstrap_marker_scope_key ON bootstrap_markers(COALESCE(repository_id, ''), seed_key);
CREATE INDEX IF NOT EXISTS bootstrap_marker_resource ON bootstrap_markers(resource_kind, resource_id);

CREATE TABLE IF NOT EXISTS workflow_rules (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  slug TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('pr_opened', 'pr_synchronized', 'pr_labeled', 'ci_failed', 'pr_conflicted')),
  command_id TEXT NOT NULL REFERENCES commands(id) ON DELETE RESTRICT,
  enabled BOOLEAN NOT NULL DEFAULT false,
  filters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  guardrails_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE(repository_id, slug)
);
CREATE INDEX IF NOT EXISTS workflow_rules_repository_trigger ON workflow_rules(repository_id, trigger_type, enabled);
CREATE INDEX IF NOT EXISTS workflow_rules_command ON workflow_rules(command_id);

-- Communication tables (5 tables)
CREATE TABLE IF NOT EXISTS communication_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbound_delivery (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  semantic_key TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  kind TEXT NOT NULL CHECK (kind IN ('comment', 'review')),
  purpose TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  marker TEXT NOT NULL,
  source_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'pending_retry', 'blocked', 'delivered', 'cancelled_stale')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  sending_until_at TIMESTAMPTZ,
  last_error_json JSONB,
  receipt_json JSONB,
  lifecycle_status TEXT NOT NULL CHECK (lifecycle_status IN ('pending', 'finalized')),
  finalized_at TIMESTAMPTZ,
  finalization_attempt_count INTEGER NOT NULL DEFAULT 0,
  finalization_last_error_json JSONB,
  next_finalization_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS outbound_delivery_repo_pr_semantic_uidx ON outbound_delivery (lower(repo), pr_number, semantic_key);
CREATE INDEX IF NOT EXISTS idx_outbound_pr_order ON outbound_delivery (lower(repo), pr_number, id);
CREATE INDEX IF NOT EXISTS idx_outbound_due ON outbound_delivery (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_outbound_finalization_due ON outbound_delivery (lifecycle_status, next_finalization_at);

CREATE TABLE IF NOT EXISTS inbound_comment (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  delivery_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  comment_id BIGINT NOT NULL,
  reply_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_verification', 'verified', 'rejected', 'dispatched', 'retired')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  last_error_json JSONB,
  rejected_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS inbound_comment_repo_pr_comment_uidx ON inbound_comment (lower(repo), pr_number, comment_id);
CREATE INDEX IF NOT EXISTS idx_inbound_due ON inbound_comment (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS automation_event (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  repo TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('pr_lifecycle', 'check_suite_failed', 'branch_updated')),
  pr_number INTEGER,
  branch_ref TEXT,
  head_sha TEXT,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  last_error_json JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_event_due ON automation_event (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_automation_event_repo_lower ON automation_event (lower(repo));

CREATE TABLE IF NOT EXISTS automation_trigger (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  trigger_id TEXT NOT NULL UNIQUE,
  event_id BIGINT NOT NULL REFERENCES automation_event(id) ON DELETE CASCADE,
  repo TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  rule_id TEXT NOT NULL,
  rule_slug TEXT NOT NULL,
  rule_display_name TEXT NOT NULL DEFAULT '',
  trigger_type TEXT NOT NULL,
  command_id TEXT NOT NULL,
  command_slash_name TEXT NOT NULL,
  head_sha TEXT,
  base_sha TEXT,
  dedupe_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending_check', 'queued', 'running', 'dispatched', 'skipped', 'failed')),
  skip_reason TEXT,
  run_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  last_error_json JSONB,
  context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_trigger_due ON automation_trigger (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_automation_trigger_pr_queue ON automation_trigger (lower(repo), pr_number, status, id);
CREATE INDEX IF NOT EXISTS idx_automation_trigger_dedupe ON automation_trigger (lower(repo), pr_number, rule_id, dedupe_key);
CREATE INDEX IF NOT EXISTS idx_automation_trigger_recent ON automation_trigger (created_at DESC, id DESC);

-- PR & Long-Term Memory tables (5 tables)
CREATE TABLE IF NOT EXISTS pr_threads (
  thread_id TEXT PRIMARY KEY,
  repo_normalized TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  history_version BIGINT NOT NULL DEFAULT 0 CHECK (history_version >= 0),
  summary_text TEXT,
  summary_through_seq BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pr_threads_repo_pr ON pr_threads (lower(repo_normalized), pr_number);

CREATE TABLE IF NOT EXISTS pr_runs (
  run_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  repo_normalized TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  base_history_version BIGINT NOT NULL DEFAULT 0,
  task_type TEXT NOT NULL,
  isolation_mode TEXT NOT NULL DEFAULT 'shared_direct' CHECK (isolation_mode IN ('shared_direct', 'isolated_snapshot')),
  actor_id TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  has_completed_turn BOOLEAN NOT NULL DEFAULT false,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pr_runs_thread ON pr_runs (thread_id, generation, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_pr_runs_repo_pr ON pr_runs (lower(repo_normalized), pr_number);

CREATE TABLE IF NOT EXISTS pr_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id TEXT NOT NULL REFERENCES pr_threads(thread_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 1,
  run_id TEXT NOT NULL,
  commit_seq BIGINT NOT NULL,
  turn_index INTEGER NOT NULL DEFAULT 0,
  step_index INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL,
  content_json JSONB NOT NULL,
  content_chars INTEGER NOT NULL DEFAULT 0,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS pr_messages_thread_gen_seq_uidx ON pr_messages (thread_id, generation, commit_seq);
CREATE INDEX IF NOT EXISTS idx_pr_messages_thread_order ON pr_messages (thread_id, generation, commit_seq);
CREATE INDEX IF NOT EXISTS idx_pr_messages_run ON pr_messages (run_id, turn_index, step_index);

CREATE TABLE IF NOT EXISTS memory_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_type TEXT NOT NULL CHECK (scope_type IN ('repo', 'pr', 'user')),
  scope_key TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  fact_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  authority_tier TEXT NOT NULL CHECK (authority_tier IN ('manual', 'explicit_declaration', 'auto_extracted')),
  source_actor_id TEXT,
  source_run_id TEXT,
  content TEXT NOT NULL,
  keywords TEXT[] NOT NULL DEFAULT '{}'::text[],
  embedding vector(1536),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS memory_items_scope_fact_active_uidx
  ON memory_items (scope_type, scope_key, generation, fact_key)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memory_items_scope_status ON memory_items (scope_type, scope_key, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_items_keywords_gin ON memory_items USING gin (keywords);
CREATE INDEX IF NOT EXISTS idx_memory_items_embedding_hnsw
  ON memory_items USING hnsw (embedding vector_cosine_ops)
  WHERE embedding IS NOT NULL AND status = 'active';

CREATE TABLE IF NOT EXISTS memory_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_type TEXT NOT NULL,
  dedupe_key TEXT,
  thread_id TEXT,
  repo_normalized TEXT,
  pr_number INTEGER,
  generation INTEGER,
  run_id TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until_at TIMESTAMPTZ,
  last_error_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS memory_jobs_active_dedupe_uidx
  ON memory_jobs (dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS idx_memory_jobs_due ON memory_jobs (status, next_attempt_at, created_at);

-- GitHub global & per-repo tiered authorization tables (4 tables)
CREATE TABLE IF NOT EXISTS global_access_policies (
  id TEXT PRIMARY KEY,
  allow_stranger_lv0 BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS global_actor_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_user_id TEXT NOT NULL UNIQUE,
  login_cached TEXT,
  tier TEXT NOT NULL CHECK (tier IN ('blocked', 'lv0', 'lv1', 'lv2')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_global_actor_perms_tier ON global_actor_permissions (tier);

CREATE TABLE IF NOT EXISTS repository_access_policies (
  repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  inherit_global BOOLEAN NOT NULL DEFAULT true,
  allow_stranger_lv0 BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE repository_access_policies ADD COLUMN IF NOT EXISTS inherit_global BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS repository_actor_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  github_user_id TEXT NOT NULL,
  login_cached TEXT,
  tier TEXT NOT NULL CHECK (tier IN ('blocked', 'lv0', 'lv1', 'lv2')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(repository_id, github_user_id)
);
CREATE INDEX IF NOT EXISTS idx_repo_actor_perms_repo_tier ON repository_actor_permissions (repository_id, tier);
`;

async function applySchemaOnClient(client: PoolClient): Promise<void> {
  await client.query(`SELECT pg_advisory_lock(${PG_SCHEMA_LOCK_ID})`);
  try {
    await client.query(PG_FULL_SCHEMA_SQL);
    const now = new Date().toISOString();
    await client.query(
      `INSERT INTO control_plane_migrations(version, applied_at) VALUES ($1, $2::timestamptz) ON CONFLICT(version) DO NOTHING`,
      [PG_CONTROL_PLANE_MIGRATION_VERSION, now],
    );
    await client.query(
      `INSERT INTO control_plane_meta(key, value) VALUES ('schema_version', $1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [PG_CONTROL_PLANE_SCHEMA_VERSION],
    );
    await client.query(
      `INSERT INTO control_plane_meta(key, value) VALUES ('migration_version', $1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [String(PG_CONTROL_PLANE_MIGRATION_VERSION)],
    );
    await client.query(
      `INSERT INTO communication_meta(key, value) VALUES ('schema_version', $1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [PG_COMMUNICATION_SCHEMA_VERSION],
    );
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${PG_SCHEMA_LOCK_ID})`).catch(() => undefined);
  }
}

export async function ensurePgSchema(poolOrUrl?: Pool | string, force = false): Promise<void> {
  const pool = typeof poolOrUrl === 'string' || poolOrUrl === undefined
    ? getSharedPgPool(poolOrUrl)
    : poolOrUrl;
  if (!force && bootstrappedPools.has(pool)) return;
  const existing = inFlightBootstraps.get(pool);
  if (existing && !force) return existing;

  const task = (async () => {
    const client = await pool.connect();
    try {
      await applySchemaOnClient(client);
      bootstrappedPools.add(pool);
    } finally {
      client.release();
      inFlightBootstraps.delete(pool);
    }
  })();

  inFlightBootstraps.set(pool, task);
  return task;
}

export function resetPgBootstrapCache(pool?: Pool): void {
  if (pool) {
    bootstrappedPools.delete(pool);
    inFlightBootstraps.delete(pool);
  }
}
