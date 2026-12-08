import { configuredRuntimeHome, loadProjectEnvIfPresent } from '../src/config/env.ts';
import { closeAllPgPools } from '../src/db/pool.ts';
import { migrateRuntime, migrateSqliteToPg } from '../src/migration/runtime.ts';

loadProjectEnvIfPresent();
const args = process.argv.slice(2);

try {
  if (args.includes('--sqlite-to-pg')) {
    const runtimeHomeFlag = args.indexOf('--runtime-home');
    const legacyHomeFlag = args.indexOf('--legacy-home');
    const runtimeHome = runtimeHomeFlag >= 0 && args[runtimeHomeFlag + 1]
      ? args[runtimeHomeFlag + 1]!
      : configuredRuntimeHome();
    const legacyHome = legacyHomeFlag >= 0 && args[legacyHomeFlag + 1]
      ? args[legacyHomeFlag + 1]!
      : process.env.PATCHPAW_LEGACY_HOME;
    const dryRun = args.includes('--dry-run');
    const archiveLegacyDbs = !args.includes('--keep-sqlite');
    const report = await migrateSqliteToPg({
      runtimeHome,
      legacyHome,
      dryRun,
      archiveLegacyDbs,
    });
    console.log(JSON.stringify(report, null, 2));
  } else {
    const [legacyHome, runtimeHome, cleanup] = args;
    if (!legacyHome || !runtimeHome || cleanup !== '--cleanup-terminal') {
      throw new Error(
        'Usage:\n' +
        '  npm run migrate-runtime -- --sqlite-to-pg [--runtime-home /path/to/.patchpaw] [--legacy-home /path/to/legacy] [--dry-run] [--keep-sqlite]\n' +
        '  npm run migrate-runtime -- /path/to/legacy-home /path/to/.patchpaw --cleanup-terminal',
      );
    }
    const report = await migrateRuntime({ legacyHome, runtimeHome, cleanupTerminalWorkspaces: true });
    console.log(JSON.stringify(report, null, 2));
  }
} finally {
  await closeAllPgPools();
}
