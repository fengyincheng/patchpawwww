import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { patchpawPaths } from '../src/config/paths.ts';
import { migrateSqliteToPg } from '../src/migration/runtime.ts';

/** A minimal, data-bearing private-era v3 control-plane shape. */
const V3_FIXTURE = `
CREATE TABLE control_plane_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE control_plane_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE repositories (
  id TEXT PRIMARY KEY,
  full_name_normalized TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE prompt_assets (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('public', 'repository')),
  repository_id TEXT REFERENCES repositories(id) ON DELETE RESTRICT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  role TEXT,
  content TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  source_public_id TEXT,
  source_public_revision INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE skill_assets (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('public', 'repository')),
  repository_id TEXT REFERENCES repositories(id) ON DELETE RESTRICT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  source_public_id TEXT,
  source_public_revision INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE providers (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  credential_ref TEXT,
  request_options_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE provider_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE RESTRICT,
  model_identifier TEXT NOT NULL,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider_id, model_identifier)
);
CREATE TABLE commands (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  slash_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  execution_type TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('read_only', 'read_write', 'read_write_approval')),
  provider_model_id TEXT NOT NULL REFERENCES provider_models(id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repository_id, slash_name)
);
CREATE TABLE command_prompts (
  command_id TEXT NOT NULL REFERENCES commands(id) ON DELETE CASCADE,
  prompt_asset_id TEXT NOT NULL REFERENCES prompt_assets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  binding_kind TEXT NOT NULL DEFAULT 'main',
  PRIMARY KEY(command_id, position), UNIQUE(command_id, prompt_asset_id)
);
CREATE TABLE command_skills (
  command_id TEXT NOT NULL REFERENCES commands(id) ON DELETE CASCADE,
  skill_asset_id TEXT NOT NULL REFERENCES skill_assets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  PRIMARY KEY(command_id, position), UNIQUE(command_id, skill_asset_id)
);
CREATE TABLE conversation_profiles (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL UNIQUE REFERENCES repositories(id) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  provider_model_id TEXT NOT NULL REFERENCES provider_models(id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE profile_prompts (
  profile_id TEXT NOT NULL REFERENCES conversation_profiles(id) ON DELETE CASCADE,
  prompt_asset_id TEXT NOT NULL REFERENCES prompt_assets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  binding_kind TEXT NOT NULL DEFAULT 'main',
  PRIMARY KEY(profile_id, position), UNIQUE(profile_id, prompt_asset_id)
);
CREATE TABLE profile_skills (
  profile_id TEXT NOT NULL REFERENCES conversation_profiles(id) ON DELETE CASCADE,
  skill_asset_id TEXT NOT NULL REFERENCES skill_assets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position > 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  PRIMARY KEY(profile_id, position), UNIQUE(profile_id, skill_asset_id)
);

INSERT INTO control_plane_meta(key, value) VALUES ('schema_version', '3'), ('migration_version', '3');
INSERT INTO control_plane_migrations(version, applied_at) VALUES (3, '2026-09-20T00:00:00.000Z');
INSERT INTO repositories(id, full_name_normalized, display_name, revision, created_at, updated_at)
  VALUES ('repo-v3', 'owner/lab', 'Lab', 7, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z');
INSERT INTO prompt_assets(id, scope, repository_id, slug, title, role, content, enabled, revision, created_at, updated_at) VALUES
  ('prompt-public', 'public', NULL, 'custom-public', 'Custom public', NULL, '# public', 1, 3, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z'),
  ('prompt-repo', 'repository', 'repo-v3', 'custom-repo', 'Custom repo', 'custom-role', '# repo', 1, 4, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z');
INSERT INTO skill_assets(id, scope, repository_id, slug, title, description, content, enabled, revision, created_at, updated_at)
  VALUES ('skill-repo', 'repository', 'repo-v3', 'custom-skill', 'Custom skill', 'custom guidance', '# skill', 1, 2, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z');
INSERT INTO providers(id, type, display_name, base_url, credential_ref, request_options_json, enabled, revision, created_at, updated_at)
  VALUES ('provider-v3', 'zhipu', 'Zhipu', 'https://provider.test/v1', 'env:ZAI_API_KEY', '{}', 1, 2, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z');
INSERT INTO provider_models(id, provider_id, model_identifier, display_name, enabled, revision, created_at, updated_at)
  VALUES ('model-v3', 'provider-v3', 'glm-v3', 'GLM v3', 1, 2, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z');
INSERT INTO commands(id, repository_id, slash_name, display_name, description, execution_type, permission, provider_model_id, enabled, revision, created_at, updated_at)
  VALUES ('command-v3', 'repo-v3', 'custom', 'Custom', 'kept', 'custom', 'read_write_approval', 'model-v3', 1, 5, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z');
INSERT INTO command_prompts(command_id, prompt_asset_id, position, enabled, binding_kind) VALUES ('command-v3', 'prompt-repo', 1, 1, 'main');
INSERT INTO command_skills(command_id, skill_asset_id, position, enabled) VALUES ('command-v3', 'skill-repo', 1, 1);
INSERT INTO conversation_profiles(id, repository_id, display_name, provider_model_id, enabled, revision, created_at, updated_at)
  VALUES ('profile-v3', 'repo-v3', 'Conversation', 'model-v3', 1, 3, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z');
INSERT INTO profile_prompts(profile_id, prompt_asset_id, position, enabled, binding_kind) VALUES ('profile-v3', 'prompt-repo', 1, 1, 'main');
INSERT INTO profile_skills(profile_id, skill_asset_id, position, enabled) VALUES ('profile-v3', 'skill-repo', 1, 1);
`;

test('v3 SQLite control-plane fixture migrates cleanly to PostgreSQL schema v6', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-schema-v3-rehearsal-'));
  const paths = patchpawPaths(root);
  await mkdir(paths.data, { recursive: true });
  const legacy = new DatabaseSync(paths.controlPlaneDb);
  legacy.exec(V3_FIXTURE);
  legacy.close();

  const counts = new Map<string, number>();
  const mockClient = {
    query: async (sql: string) => {
      const insertMatch = sql.match(/^INSERT INTO ([a-z_]+)\(/i);
      if (insertMatch) {
        const table = insertMatch[1]!;
        counts.set(table, (counts.get(table) ?? 0) + 1);
      }
      const countMatch = sql.match(/^SELECT COUNT\(\*\)::int AS count FROM ([a-z_]+)$/i);
      if (countMatch) {
        return { rows: [{ count: counts.get(countMatch[1]!) ?? 0 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  } as unknown as PoolClient;
  const mockPool = { connect: async () => mockClient } as unknown as Pool;

  const report = await migrateSqliteToPg({ runtimeHome: root, pool: mockPool, archiveLegacyDbs: true });
  assert.equal(report.controlPlaneMigrated, true);
  assert.equal(report.parity.find(p => p.table === 'repositories')?.sqliteRows, 1);
  assert.equal(report.parity.find(p => p.table === 'prompt_assets')?.sqliteRows, 2);
  assert.equal(report.parity.find(p => p.table === 'skill_assets')?.sqliteRows, 1);
  assert.equal(report.parity.find(p => p.table === 'commands')?.sqliteRows, 1);
  assert.equal(report.parity.find(p => p.table === 'command_prompts')?.sqliteRows, 1);
  assert.equal(report.parity.find(p => p.table === 'profile_skills')?.sqliteRows, 1);
});
