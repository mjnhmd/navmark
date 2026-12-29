/**
 * NavMark Public Library Entrypoint (`navmark`).
 */

export * from './shared/types.js';
export * from './shared/pluginSdk.js';
export * from './shared/redactor.js';
export {
  defaultDbPath,
  defaultHistoryDbPath,
  deletePluginKv,
  listPluginKv,
  migrate,
  migrateHistoryDb,
  openDb,
  openHistoryDb,
  PROJECT_ROOT,
  readMeta,
  readPluginKv,
  withTx,
  writeMeta,
  writePluginKv,
  type Db,
} from './db/index.js';
export {
  HISTORY_SCHEMA_SQL,
  HISTORY_SCHEMA_VERSION,
  MIGRATIONS,
  SCHEMA_SQL,
  SCHEMA_VERSION,
} from './db/schema.js';
export * from './history/index.js';
export {
  computeItemArchContractDigest,
  evaluateItemArchitectureGate,
  getItemArchContract,
  getProjectArchitecture,
  listActiveArchitectureRules,
  promoteClauseToProjectRule,
  renderArchitectureDrilldownMarkdown,
  renderProjectArchitectureDrilldownMarkdown,
  saveItemArchContract,
  saveItemArchWaiver,
} from './domain/architecture.js';
export {
  ARCH_ANALYZER_VERSION,
  extractModuleSpecifiers,
  isNodeBuiltinSpecifier,
  scanGitCommitArchitecture,
  scanWorkspaceArchitecture,
} from './indexer/archScan.js';
export { migrateFromPpm, type MigrateFromPpmOptions, type MigrateFromPpmResult } from './domain/migrateFromPpm.js';
