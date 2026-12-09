import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTROL_PLANE_SCHEMA,
  ControlPlaneError,
  DEFAULT_REPOSITORY_ISSUES_ENABLED,
  DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR,
  bootstrapControlPlane,
  closeControlPlaneDb,
  createCommand,
  createPrompt,
  createRepository,
  getRepositoryByName,
  openControlPlaneDb,
  openInMemoryControlPlaneDb,
  resolveExecution,
  snapshotIssueConfig,
  updateRepository,
  validateCommandSnapshot,
  writeCommandSnapshot,
  loadCommandSnapshot,
  type Repository,
} from '../src/control-plane/index.ts';
import { InMemoryControlPlaneDataPort, createInMemoryControlPlaneState } from '../src/control-plane/in-memory.ts';
import { buildServer } from '../src/server/app.ts';
import { adminApi, ApiError } from '../web/src/api.ts';
import { message } from '../web/src/i18n.tsx';
import type { GitHubReader } from '../src/github/client.ts';

const ORIGIN = 'http://issues-config.patchpaw.test';
const ENV = { ZAI_BASE_URL: 'https://provider.test/v1', ZAI_MODEL: 'glm-issues-config' };

const expectCode = async (promise: Promise<unknown>, code: ControlPlaneError['code']) => {
  await assert.rejects(promise, error => error instanceof ControlPlaneError && error.code === code);
};

test('repository Issue config defaults, updates, validation, and backward compatibility', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-issues-cfg-'));
  const db = await openControlPlaneDb(root);
  try {
    const repo = await createRepository(db, { fullName: 'Owner/Default-Issues' });
    assert.equal(repo.issuesEnabled, true);
    assert.equal(repo.issuesMaxPerPr, 7);
    assert.equal(DEFAULT_REPOSITORY_ISSUES_ENABLED, true);
    assert.equal(DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR, 7);

    const customRepo = await createRepository(db, {
      fullName: 'Owner/Custom-Issues',
      issuesEnabled: false,
      issuesMaxPerPr: 15,
    });
    assert.equal(customRepo.issuesEnabled, false);
    assert.equal(customRepo.issuesMaxPerPr, 15);

    await expectCode(
      createRepository(db, { fullName: 'Owner/Bad-Zero', issuesMaxPerPr: 0 }),
      'invalid_configuration',
    );
    await expectCode(
      createRepository(db, { fullName: 'Owner/Bad-High', issuesMaxPerPr: 51 }),
      'invalid_configuration',
    );
    await expectCode(
      createRepository(db, { fullName: 'Owner/Bad-Float', issuesMaxPerPr: 3.5 }),
      'invalid_configuration',
    );
    await expectCode(
      createRepository(db, { fullName: 'Owner/Bad-Bool', issuesEnabled: 'yes' as unknown as boolean }),
      'invalid_configuration',
    );

    const updated = await updateRepository(
      db,
      repo.id,
      { issuesEnabled: false, issuesMaxPerPr: 1 },
      { expectedRevision: repo.revision },
    );
    assert.equal(updated.issuesEnabled, false);
    assert.equal(updated.issuesMaxPerPr, 1);
    assert.equal(updated.displayName, repo.displayName);
    assert.equal(updated.revision, repo.revision + 1);

    const updatedMax = await updateRepository(
      db,
      repo.id,
      { issuesMaxPerPr: 50, issuesEnabled: true },
      { expectedRevision: updated.revision },
    );
    assert.equal(updatedMax.issuesEnabled, true);
    assert.equal(updatedMax.issuesMaxPerPr, 50);

    await expectCode(
      updateRepository(db, repo.id, { issuesMaxPerPr: 0 }, { expectedRevision: updatedMax.revision }),
      'invalid_configuration',
    );
    await expectCode(
      updateRepository(db, repo.id, { issuesEnabled: true }, { expectedRevision: updated.revision }),
      'revision_conflict',
    );
  } finally {
    closeControlPlaneDb(db);
    await rm(root, { recursive: true, force: true });
  }
});

test('in-memory data port and DB schema preserve backward compatibility for legacy repository rows', async () => {
  const state = createInMemoryControlPlaneState();
  const legacyRow = {
    id: 'legacy-repo-1',
    fullNameNormalized: 'owner/legacy',
    displayName: 'Legacy Repo',
    scmKind: 'github',
    connectionId: null,
    remoteProjectId: null,
    pathWithNamespace: null,
    webUrl: null,
    cloneUrl: null,
    storageKey: 'owner/legacy',
    revision: 3,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as Repository;
  state.repositories.set(legacyRow.id, legacyRow);

  const port = new InMemoryControlPlaneDataPort(state);
  const loaded = await port.getRepositoryById('legacy-repo-1');
  assert.ok(loaded);
  assert.equal(loaded.issuesEnabled, true);
  assert.equal(loaded.issuesMaxPerPr, 7);

  const byName = await port.getRepositoryByName('owner/legacy');
  assert.equal(byName?.issuesEnabled, true);
  assert.equal(byName?.issuesMaxPerPr, 7);

  const listed = await port.listRepositories();
  assert.equal(listed[0]?.issuesEnabled, true);
  assert.equal(listed[0]?.issuesMaxPerPr, 7);

  // PG DDL includes idempotent ALTER TABLE migrations with defaults
  assert.match(CONTROL_PLANE_SCHEMA, /issues_enabled BOOLEAN NOT NULL DEFAULT true/);
  assert.match(CONTROL_PLANE_SCHEMA, /issues_max_per_pr INTEGER NOT NULL DEFAULT 7/);
  assert.match(CONTROL_PLANE_SCHEMA, /ALTER TABLE repositories ADD COLUMN IF NOT EXISTS issues_enabled BOOLEAN NOT NULL DEFAULT true/);
  assert.match(CONTROL_PLANE_SCHEMA, /ALTER TABLE repositories ADD COLUMN IF NOT EXISTS issues_max_per_pr INTEGER NOT NULL DEFAULT 7/);
});

test('snapshots propagate repository Issue config across commands and conversations with backward compatibility', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-issues-snap-'));
  const report = await bootstrapControlPlane({ root, env: ENV, repositories: [{ fullName: 'Owner/Repo' }] });
  const db = await openControlPlaneDb(root);
  try {
    const repo = (await getRepositoryByName(db, 'owner/repo'))!;
    assert.equal(repo.issuesEnabled, true);
    assert.equal(repo.issuesMaxPerPr, 7);

    // Default values flow into review & conversation snapshots
    const reviewDefault = await resolveExecution(db, {
      kind: 'command',
      repositoryId: repo.id,
      slashName: '/review',
      executionId: 'exec-review-default',
    });
    assert.equal(reviewDefault.snapshot.repository.issues_enabled, true);
    assert.equal(reviewDefault.snapshot.repository.issues_max_per_pr, 7);
    assert.deepEqual(snapshotIssueConfig(reviewDefault.snapshot), { issuesEnabled: true, issuesMaxPerPr: 7 });

    // Custom command & conversation also receive the config
    const customPrompt = await createPrompt(db, {
      scope: 'repository',
      repositoryId: repo.id,
      slug: 'custom-issue-check',
      title: 'Custom',
      role: null,
      content: 'Custom task prompt',
    });
    const customCmd = await createCommand(db, {
      repositoryId: repo.id,
      slashName: '/audit',
      displayName: 'Audit',
      executionType: 'custom',
      permission: 'read_only',
      providerModelId: report.model.id,
      promptBindings: [{ assetId: customPrompt.id, position: 1, enabled: true, bindingKind: 'main' }],
      skillBindings: [],
    });

    const latestRepo = (await getRepositoryByName(db, 'owner/repo'))!;
    const updated = await updateRepository(
      db,
      latestRepo.id,
      { issuesEnabled: false, issuesMaxPerPr: 3 },
      { expectedRevision: latestRepo.revision },
    );

    for (const resolveInput of [
      { kind: 'command' as const, repositoryId: updated.id, slashName: '/review', executionId: 'exec-review-updated' },
      { kind: 'command' as const, repositoryId: updated.id, slashName: '/ci', executionId: 'exec-ci-updated' },
      { kind: 'command' as const, repositoryId: updated.id, commandId: customCmd.id, executionId: 'exec-custom-updated' },
      { kind: 'conversation' as const, repositoryId: updated.id, executionId: 'exec-conv-updated' },
    ]) {
      const resolved = await resolveExecution(db, resolveInput);
      assert.equal(resolved.snapshot.repository.issues_enabled, false);
      assert.equal(resolved.snapshot.repository.issues_max_per_pr, 3);
      assert.deepEqual(snapshotIssueConfig(resolved.snapshot), { issuesEnabled: false, issuesMaxPerPr: 3 });
    }

    // Persisted snapshot roundtrip preserves Issue config and rejects tampering
    const ref = await writeCommandSnapshot(root, 'run-issues-cfg', reviewDefault.snapshot);
    assert.ok(ref.snapshot_sha256);
    const loaded = await loadCommandSnapshot(root, 'run-issues-cfg');
    assert.deepEqual(snapshotIssueConfig(loaded.snapshot), { issuesEnabled: true, issuesMaxPerPr: 7 });

    // Snapshot backward compatibility: omitting fields still validates & falls back to defaults
    const legacySnapshot = structuredClone(reviewDefault.snapshot);
    delete legacySnapshot.snapshot_sha256;
    delete legacySnapshot.repository.issues_enabled;
    delete legacySnapshot.repository.issues_max_per_pr;
    const validatedLegacy = validateCommandSnapshot(legacySnapshot);
    assert.deepEqual(snapshotIssueConfig(validatedLegacy), { issuesEnabled: true, issuesMaxPerPr: 7 });
    assert.deepEqual(snapshotIssueConfig(undefined), { issuesEnabled: true, issuesMaxPerPr: 7 });

    // Invalid snapshot repository Issue config is rejected
    const badMax = structuredClone(legacySnapshot);
    badMax.repository.issues_max_per_pr = 99;
    assert.throws(
      () => validateCommandSnapshot(badMax),
      error => error instanceof ControlPlaneError && error.code === 'snapshot_corrupt',
    );
    const badBool = structuredClone(legacySnapshot);
    (badBool.repository as Record<string, unknown>).issues_enabled = 'nope';
    assert.throws(
      () => validateCommandSnapshot(badBool),
      error => error instanceof ControlPlaneError && error.code === 'snapshot_corrupt',
    );
  } finally {
    closeControlPlaneDb(db);
    await rm(root, { recursive: true, force: true });
  }
});

test('admin API and typed frontend client read and update repository Issue config', async t => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-issues-api-'));
  await bootstrapControlPlane({ root, env: ENV, repositories: [{ fullName: 'owner/repo' }] });
  const app = buildServer(
    {
      root,
      webhookSecret: 'fixture',
      snapshotRoot: join(root, 'snapshots'),
      testRepo: 'owner/repo',
      publicOrigin: ORIGIN,
      adminToken: 'issues-admin-token',
      bootstrapEnv: ENV,
    },
    {} as GitHubReader,
    false,
  );
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  let cookie = '';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    headers.set('origin', ORIGIN);
    if (cookie) headers.set('cookie', cookie);
    const method = (init?.method ?? 'GET') as 'DELETE' | 'GET' | 'HEAD' | 'PATCH' | 'POST' | 'PUT' | 'OPTIONS';
    const reply = await app.inject({
      method,
      url,
      headers: Object.fromEntries(headers.entries()),
      payload: init?.body as string | undefined,
    });
    const setCookie = (reply.headers as unknown as Record<string, string | undefined>)['set-cookie'];
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? cookie;
    return new Response(reply.body, {
      status: reply.statusCode,
      headers: Object.fromEntries(Object.entries(reply.headers).filter(([key]) => key !== 'set-cookie') as Array<[string, string]>),
    });
  }) as typeof fetch;

  try {
    await app.ready();
    await adminApi.login('issues-admin-token');

    const repos = await adminApi.repositories();
    assert.equal(repos.length, 1);
    const repo = repos[0]!;
    assert.equal(repo.issues_enabled, true);
    assert.equal(repo.issues_max_per_pr, 7);

    // Update only issues_enabled and issues_max_per_pr
    const updated = await adminApi.updateRepository(repo, {
      issues_enabled: false,
      issues_max_per_pr: 12,
    });
    assert.equal(updated.issues_enabled, false);
    assert.equal(updated.issues_max_per_pr, 12);
    assert.equal(updated.display_name, repo.display_name);
    assert.equal(updated.revision, repo.revision + 1);

    // Stale revision returns 409 revision_conflict
    await assert.rejects(
      adminApi.updateRepository(repo, { issues_enabled: true }),
      error => error instanceof ApiError && error.code === 'revision_conflict',
    );

    // Invalid issues_max_per_pr fails validation (422)
    await assert.rejects(
      adminApi.updateRepository(updated, { issues_max_per_pr: 100 }),
      error => error instanceof ApiError && error.status === 422,
    );

    // String form remains backward compatible
    const renamed = await adminApi.updateRepository(updated, 'Renamed Repo');
    assert.equal(renamed.display_name, 'Renamed Repo');
    assert.equal(renamed.issues_enabled, false);
    assert.equal(renamed.issues_max_per_pr, 12);

    // Bootstrapping a new repository accepts optional Issue settings
    const bootstrapped = await adminApi.bootstrap('owner/second-repo', 'Second Repo');
    assert.equal(bootstrapped.repository.issues_enabled, true);
    assert.equal(bootstrapped.repository.issues_max_per_pr, 7);

    const fetched = await adminApi.repository('owner/repo');
    assert.equal(fetched.issues_enabled, false);
    assert.equal(fetched.issues_max_per_pr, 12);

    // i18n coverage
    assert.equal(message('en', 'issueSettingsTitle'), 'Issue management');
    assert.equal(message('zh-CN', 'issueSettingsTitle'), 'Issue 管理');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('openInMemoryControlPlaneDb helper exposes repository Issue defaults', async () => {
  const db = openInMemoryControlPlaneDb('/tmp/patchpaw-in-memory-issues');
  try {
    const repo = await createRepository(db, { fullName: 'acme/mem' });
    assert.equal(repo.issuesEnabled, true);
    assert.equal(repo.issuesMaxPerPr, 7);
  } finally {
    closeControlPlaneDb(db);
  }
});
