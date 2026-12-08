import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeControlPlaneDb, openControlPlaneDb, openPreparedControlPlaneDb, prepareControlPlaneDb } from '../src/control-plane/db.ts';
import { CONTROL_PLANE_MIGRATION_VERSION, CONTROL_PLANE_SCHEMA_VERSION } from '../src/control-plane/schema.ts';

test('prepared control-plane store enforces preparation and records schema/migration versions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchpaw-p0-schema-recovery-'));
  await assert.rejects(openPreparedControlPlaneDb(root), /not prepared/);

  await prepareControlPlaneDb(root);
  const db = await openControlPlaneDb(root);
  try {
    assert.equal(await db.getMeta('schema_version'), CONTROL_PLANE_SCHEMA_VERSION);
    assert.equal(await db.getMeta('migration_version'), String(CONTROL_PLANE_MIGRATION_VERSION));
  } finally {
    closeControlPlaneDb(db);
  }
});
