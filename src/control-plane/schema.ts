import type { Pool } from 'pg';
import {
  ensurePgSchema,
  PG_CONTROL_PLANE_MIGRATION_VERSION,
  PG_CONTROL_PLANE_SCHEMA_VERSION,
  PG_FULL_SCHEMA_SQL,
} from '../db/bootstrap.ts';

export const CONTROL_PLANE_SCHEMA_VERSION = PG_CONTROL_PLANE_SCHEMA_VERSION;
export const CONTROL_PLANE_MIGRATION_VERSION = PG_CONTROL_PLANE_MIGRATION_VERSION;
export const CONTROL_PLANE_SCHEMA = PG_FULL_SCHEMA_SQL;

export async function ensureControlPlaneSchema(poolOrUrl?: Pool | string) {
  await ensurePgSchema(poolOrUrl);
}
