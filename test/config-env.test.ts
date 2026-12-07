import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, loadProjectEnvIfPresent, requireDatabaseUrl } from '../src/config/env.ts';

test('project env loading is optional and preserves injected process values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-env-test-'));
  const key = `PATCHPAW_ENV_TEST_${process.pid}`;
  const envPath = join(root, '.env');
  delete process.env[key];

  try {
    assert.doesNotThrow(() => loadProjectEnvIfPresent(join(root, 'missing.env')));
    await writeFile(envPath, `${key}=from_file\n`);
    loadProjectEnvIfPresent(envPath);
    assert.equal(process.env[key], 'from_file');

    process.env[key] = 'from_process';
    loadProjectEnvIfPresent(envPath);
    assert.equal(process.env[key], 'from_process');
  } finally {
    delete process.env[key];
    await rm(root, { recursive: true, force: true });
  }
});

test('requireDatabaseUrl enforces a valid PostgreSQL URL', () => {
  assert.throws(() => requireDatabaseUrl(''), /DATABASE_URL is required/);
  assert.throws(() => requireDatabaseUrl(undefined), /DATABASE_URL is required/);
  assert.throws(() => requireDatabaseUrl('file:./local.db'), /postgres:\/\/ or postgresql:\/\//);
  assert.equal(requireDatabaseUrl('postgres://user:pass@localhost:5432/patchpaw'), 'postgres://user:pass@localhost:5432/patchpaw');
  assert.equal(requireDatabaseUrl('postgresql://user:pass@localhost:5432/patchpaw'), 'postgresql://user:pass@localhost:5432/patchpaw');
});

test('loadConfig requires DATABASE_URL and defaults listen host to loopback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-listen-test-'));

  const names = [
    'DATABASE_URL',
    'PATCHPAW_GITHUB_APP_ID', 'PATCHPAW_GITHUB_APP_SLUG', 'PATCHPAW_GITHUB_WEBHOOK_SECRET',
    'PATCHPAW_GITHUB_PRIVATE_KEY_PATH', 'PATCHPAW_GITHUB_TEST_REPO', 'PATCHPAW_PUBLIC_ORIGIN',
    'PATCHPAW_PORT', 'PATCHPAW_LISTEN_HOST', 'PATCHPAW_HOME', 'PATCHPAW_ADMIN_TOKEN',
    'PATCHPAW_GITLAB_CONNECTIONS',
  ] as const;
  const previous = new Map(names.map(name => [name, process.env[name]]));
  const setBaseConfig = (listenHost: string, databaseUrl = 'postgres://patchpaw:patchpaw@localhost:5432/patchpaw') => {
    Object.assign(process.env, {
      DATABASE_URL: databaseUrl,
      PATCHPAW_GITHUB_APP_ID: '', PATCHPAW_GITHUB_APP_SLUG: '', PATCHPAW_GITHUB_WEBHOOK_SECRET: '',
      PATCHPAW_GITHUB_PRIVATE_KEY_PATH: '', PATCHPAW_GITHUB_TEST_REPO: '', PATCHPAW_PUBLIC_ORIGIN: 'http://localhost:3000',
      PATCHPAW_PORT: '3000', PATCHPAW_LISTEN_HOST: listenHost, PATCHPAW_HOME: root,
      PATCHPAW_ADMIN_TOKEN: 'config-test-token', PATCHPAW_GITLAB_CONNECTIONS: '',
    });
  };

  try {
    setBaseConfig('', '');
    assert.throws(() => loadConfig(), /DATABASE_URL is required/);

    setBaseConfig('');
    const loadedDefault = loadConfig();
    assert.equal(loadedDefault.listenHost, '127.0.0.1');
    assert.equal(loadedDefault.databaseUrl, 'postgres://patchpaw:patchpaw@localhost:5432/patchpaw');

    setBaseConfig('0.0.0.0');
    assert.equal(loadConfig().listenHost, '0.0.0.0');
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
