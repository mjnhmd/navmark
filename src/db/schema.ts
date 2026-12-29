/**
 * NavMark Clean OSS Schema v1 (`SCHEMA_VERSION = 1`).
 *
 * Dual-database physical WAL topology:
 * 1) `SCHEMA_SQL` (`navmark.db`): Core multi-repo topology, item ledger, 4-tier anti-hallucination
 *    verification, agent sessions, trajectory harvests, generic inbox, narrow-cue rules, and plugin KV.
 * 2) `HISTORY_SCHEMA_SQL` (`history.db`): Isolated high-throughput incremental transcript index & FTS5.
 *
 * IMPORTANT (`SQLITE_DQS=0` compliance): All string literals in SQL MUST use single quotes `'...'`.
 */

export const SCHEMA_VERSION = 7;
export const HISTORY_SCHEMA_VERSION = 2;

export interface Migration {
  version: number;
  description: string;
  sql: string;
  guard?: { table: string; column: string };
  guardIndex?: string;
  requiresTable?: string;
  retrofit?: boolean;
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency (
  scope         TEXT NOT NULL,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS plugin_kv (
  plugin_id  TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

-- ---------------------------------------------------------------- Projects & Multi-Repo Topology

CREATE TABLE IF NOT EXISTS project (
  id                    INTEGER PRIMARY KEY,
  project_key           TEXT NOT NULL UNIQUE,
  host                  TEXT NOT NULL,
  owner                 TEXT NOT NULL,
  repo                  TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  alias                 TEXT,
  archived              INTEGER NOT NULL DEFAULT 0,
  pinned                INTEGER NOT NULL DEFAULT 0,
  lifecycle_profile     TEXT,
  trusted_commands_json TEXT NOT NULL DEFAULT '[]',
  metadata_json         TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_relation (
  id                INTEGER PRIMARY KEY,
  source_project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  target_project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('dependency','implementation','workspace_package')),
  label             TEXT NOT NULL,
  note              TEXT,
  triggers_json     TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL,
  CHECK (source_project_id <> target_project_id),
  UNIQUE (source_project_id, target_project_id, kind, label)
);
CREATE INDEX IF NOT EXISTS project_relation_target_idx ON project_relation(target_project_id);

CREATE TABLE IF NOT EXISTS project_change (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES project(id),
  action      TEXT NOT NULL,
  before_json TEXT,
  after_json  TEXT,
  actor       TEXT NOT NULL,
  source      TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collector_device (
  id        TEXT PRIMARY KEY,
  sequence  INTEGER NOT NULL,
  digest    TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkout (
  id                 INTEGER PRIMARY KEY,
  project_id         INTEGER REFERENCES project(id),
  kind               TEXT NOT NULL CHECK (kind IN ('clone','worktree','submodule','folder')),
  path               TEXT NOT NULL UNIQUE,
  device_id          TEXT,
  local_path         TEXT,
  git_dir            TEXT,
  git_common_dir     TEXT,
  parent_checkout_id INTEGER REFERENCES checkout(id),
  state              TEXT NOT NULL DEFAULT 'ok',
  last_error         TEXT,
  remote_url         TEXT,
  last_fetch_at      TEXT,
  refs_observed_at   TEXT,
  default_branch     TEXT,
  observed_at        TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS branch (
  id          INTEGER PRIMARY KEY,
  checkout_id INTEGER NOT NULL REFERENCES checkout(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  head_sha    TEXT,
  upstream    TEXT,
  ahead       INTEGER,
  behind      INTEGER,
  observed_at TEXT,
  UNIQUE (checkout_id, name)
);

CREATE TABLE IF NOT EXISTS collect_status (
  id              INTEGER PRIMARY KEY,
  target_kind     TEXT NOT NULL,
  target_ref      TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('pending','running','succeeded','failed')),
  last_success_at TEXT,
  last_error      TEXT,
  updated_at      TEXT NOT NULL,
  UNIQUE (target_kind, target_ref)
);

-- ---------------------------------------------------------------- Sources, Doc Chunks & Knowledge

CREATE TABLE IF NOT EXISTS source (
  id             INTEGER PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('doc','commit','remote','manual')),
  project_id     INTEGER REFERENCES project(id),
  checkout_id    INTEGER REFERENCES checkout(id),
  path           TEXT,
  commit_sha     TEXT,
  content_digest TEXT,
  excerpt        TEXT,
  body_text      TEXT,
  byte_size      INTEGER,
  source_version TEXT,
  observed_at    TEXT NOT NULL,
  state          TEXT NOT NULL DEFAULT 'available'
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_source_identity ON source (
  kind,
  IFNULL(project_id, 0),
  IFNULL(commit_sha, ''),
  IFNULL(path, ''),
  IFNULL(content_digest, '')
);
CREATE INDEX IF NOT EXISTS source_project_idx ON source(project_id, kind);

CREATE TABLE IF NOT EXISTS doc_chunk (
  id         INTEGER PRIMARY KEY,
  source_id  INTEGER NOT NULL REFERENCES source(id) ON DELETE CASCADE,
  project_id INTEGER,
  ordinal    INTEGER NOT NULL,
  heading    TEXT NOT NULL,
  body       TEXT NOT NULL,
  char_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source_id, ordinal)
);
CREATE INDEX IF NOT EXISTS doc_chunk_source_idx ON doc_chunk(source_id, ordinal);
CREATE INDEX IF NOT EXISTS doc_chunk_project_idx ON doc_chunk(project_id);

CREATE VIRTUAL TABLE IF NOT EXISTS doc_chunk_fts USING fts5 (
  chunk_id UNINDEXED,
  path_tokens,
  heading_tokens,
  body_tokens,
  tokenize = 'porter unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS doc_chunk_fts_trigram USING fts5 (
  chunk_id UNINDEXED,
  path,
  heading,
  body,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS summary_job (
  id             INTEGER PRIMARY KEY,
  source_id      INTEGER REFERENCES source(id),
  source_version TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('pending','running','succeeded','failed')),
  summary        TEXT,
  prompt_digest  TEXT,
  generated_by   TEXT,
  generated_at   TEXT,
  started_at     TEXT,
  attempt_token  TEXT,
  error          TEXT,
  UNIQUE (source_id, source_version)
);

CREATE TABLE IF NOT EXISTS doc_digest (
  id             INTEGER PRIMARY KEY,
  source_id      INTEGER NOT NULL REFERENCES source(id) ON DELETE CASCADE,
  source_version TEXT NOT NULL,
  chunk_digest   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('pending','running','succeeded','failed')),
  summary        TEXT,
  prompt_digest  TEXT,
  prompt_version TEXT,
  generated_by   TEXT,
  generated_at   TEXT,
  started_at     TEXT,
  attempt_token  TEXT,
  error          TEXT,
  created_at     TEXT NOT NULL,
  UNIQUE (source_id, chunk_digest)
);
CREATE INDEX IF NOT EXISTS doc_digest_source_idx ON doc_digest(source_id, state);

CREATE TABLE IF NOT EXISTS knowledge_topic (
  id             INTEGER PRIMARY KEY,
  project_id     INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  topic_key      TEXT NOT NULL,
  title          TEXT NOT NULL,
  summary        TEXT,
  summary_digest TEXT,
  code_digest    TEXT,
  verification   TEXT NOT NULL DEFAULT 'unverified'
                 CHECK (verification IN ('unverified','verified','conflicted')),
  conflict_note  TEXT,
  prompt_version TEXT,
  generated_by   TEXT,
  generated_at   TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (project_id, topic_key)
);
CREATE INDEX IF NOT EXISTS knowledge_topic_project_idx ON knowledge_topic(project_id, topic_key);

CREATE TABLE IF NOT EXISTS knowledge_topic_evidence (
  id           INTEGER PRIMARY KEY,
  topic_id     INTEGER NOT NULL REFERENCES knowledge_topic(id) ON DELETE CASCADE,
  source_id    INTEGER NOT NULL REFERENCES source(id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL,
  chunk_digest TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('current','proposal','history')),
  note         TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (topic_id, source_id, ordinal)
);
CREATE INDEX IF NOT EXISTS knowledge_topic_evidence_topic_idx ON knowledge_topic_evidence(topic_id);

CREATE TABLE IF NOT EXISTS knowledge_topic_code_ref (
  id          INTEGER PRIMARY KEY,
  topic_id    INTEGER NOT NULL REFERENCES knowledge_topic(id) ON DELETE CASCADE,
  checkout_id INTEGER NOT NULL REFERENCES checkout(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  line        INTEGER NOT NULL,
  file_digest TEXT NOT NULL,
  commit_sha  TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (topic_id, path, line)
);
CREATE INDEX IF NOT EXISTS knowledge_topic_code_ref_topic_idx ON knowledge_topic_code_ref(topic_id);

CREATE TABLE IF NOT EXISTS knowledge_query (
  id            INTEGER PRIMARY KEY,
  query         TEXT NOT NULL,
  project_key   TEXT,
  session_id    TEXT,
  hit_count     INTEGER NOT NULL,
  empty         INTEGER NOT NULL,
  top_source_id INTEGER,
  top_topic_id  INTEGER,
  rerank        TEXT NOT NULL,
  actor         TEXT NOT NULL,
  duration_ms   INTEGER NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS knowledge_query_created_idx ON knowledge_query(created_at);
CREATE INDEX IF NOT EXISTS knowledge_query_empty_idx ON knowledge_query(empty, created_at);
CREATE INDEX IF NOT EXISTS knowledge_query_session_idx
  ON knowledge_query(session_id) WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS knowledge_compile_attempt (
  id           INTEGER PRIMARY KEY,
  topic_id     INTEGER NOT NULL,
  ok           INTEGER NOT NULL,
  verification TEXT,
  code_refs    INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  actor        TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS knowledge_compile_attempt_topic_idx ON knowledge_compile_attempt(topic_id, created_at);

CREATE TABLE IF NOT EXISTS knowledge_topic_feedback (
  id         INTEGER PRIMARY KEY,
  topic_id   INTEGER NOT NULL REFERENCES knowledge_topic(id) ON DELETE CASCADE,
  helpful    INTEGER NOT NULL,
  note       TEXT,
  actor      TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS knowledge_topic_feedback_topic_idx ON knowledge_topic_feedback(topic_id, created_at);

CREATE TABLE IF NOT EXISTS knowledge_read (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('source', 'topic')),
  subject_id INTEGER NOT NULL,
  session_id TEXT,
  actor      TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS knowledge_read_created_idx ON knowledge_read(created_at, kind);
CREATE INDEX IF NOT EXISTS knowledge_read_session_idx
  ON knowledge_read(session_id) WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS knowledge_run (
  id          TEXT PRIMARY KEY,
  actor       TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  summary     TEXT
);
CREATE INDEX IF NOT EXISTS knowledge_run_started_idx ON knowledge_run(started_at DESC);

-- ---------------------------------------------------------------- Items, Verification & Handoff

CREATE TABLE IF NOT EXISTS item (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('requirement','bug')),
  title              TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL CHECK (status IN ('developing','pending_test','testing','pending_release','released')),
  priority           INTEGER NOT NULL DEFAULT 2,
  acceptance         TEXT,
  latest_progress    TEXT,
  next_step          TEXT,
  blocked_reason     TEXT,
  impact             TEXT,
  test_focus         TEXT,
  reproduction_steps TEXT,
  tracker_type       TEXT,
  tracker_key        TEXT,
  tracker_url        TEXT,
  metadata_json      TEXT NOT NULL DEFAULT '{}',
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS item_status_idx ON item(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS item_kind_idx ON item(kind, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_item_tracker_key
  ON item(COALESCE(tracker_type, ''), lower(tracker_key))
  WHERE tracker_key IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS item_fts USING fts5 (
  item_id UNINDEXED,
  title,
  body,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS deleted_item (
  item_id    TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('requirement','bug')),
  title      TEXT NOT NULL,
  version    INTEGER NOT NULL,
  deleted_at TEXT NOT NULL,
  deleted_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS item_project (
  item_id    TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES project(id),
  note       TEXT,
  delivery   TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (item_id, project_id)
);

CREATE TABLE IF NOT EXISTS item_branch (
  id          INTEGER PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  project_id  INTEGER REFERENCES project(id),
  checkout_id INTEGER REFERENCES checkout(id),
  branch_name TEXT NOT NULL,
  commit_sha  TEXT,
  observed_at TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS item_branch_item_idx ON item_branch(item_id);

CREATE TABLE IF NOT EXISTS item_evidence (
  id         INTEGER PRIMARY KEY,
  item_id    TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  source_id  INTEGER REFERENCES source(id),
  role       TEXT NOT NULL DEFAULT 'context',
  note       TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS item_revision (
  id        INTEGER PRIMARY KEY,
  item_id   TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  version   INTEGER NOT NULL,
  actor     TEXT NOT NULL,
  source    TEXT,
  field     TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS item_revision_item_idx ON item_revision(item_id, at DESC);

CREATE TABLE IF NOT EXISTS item_verification (
  id                 INTEGER PRIMARY KEY,
  item_id            TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  check_name         TEXT NOT NULL,
  environment        TEXT NOT NULL DEFAULT '',
  round              TEXT NOT NULL DEFAULT '',
  result             TEXT NOT NULL CHECK (result IN ('passed','failed','not_tested','stale')),
  attestation_tier   TEXT NOT NULL DEFAULT 'unattested'
                     CHECK (attestation_tier IN ('host_attested','hook_attested','human','unattested')),
  command_spec_json  TEXT,
  exit_code          INTEGER,
  runmark_sha        TEXT,
  code_fingerprint   TEXT,
  invalidated_reason TEXT,
  evidence           TEXT,
  checked_at         TEXT,
  acceptance_digest  TEXT,
  actor              TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE (item_id, check_name, environment, round)
);
CREATE INDEX IF NOT EXISTS item_verification_item_idx
  ON item_verification(item_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS item_execution (
  id              INTEGER PRIMARY KEY,
  item_id         TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  operation_id    TEXT NOT NULL,
  attempt_id      TEXT NOT NULL UNIQUE,
  input_digest    TEXT,
  target_snapshot TEXT NOT NULL DEFAULT '{}',
  worker          TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','interrupted','unknown')),
  result          TEXT,
  evidence_refs   TEXT NOT NULL DEFAULT '[]',
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS item_execution_item_idx ON item_execution(item_id, started_at DESC);
CREATE INDEX IF NOT EXISTS item_execution_operation_idx ON item_execution(operation_id, started_at DESC);

CREATE TABLE IF NOT EXISTS bug_origin (
  bug_item_id TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('independent','regression','external_report','monitoring')),
  note        TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS item_relation (
  id             INTEGER PRIMARY KEY,
  source_item_id TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  target_item_id TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('affects','depends_on','related_to','duplicate_of')),
  blocking       INTEGER NOT NULL DEFAULT 0 CHECK (blocking IN (0,1)),
  basis          TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  UNIQUE (source_item_id, target_item_id, kind),
  CHECK (source_item_id <> target_item_id)
);
CREATE INDEX IF NOT EXISTS item_relation_source_idx ON item_relation(source_item_id);
CREATE INDEX IF NOT EXISTS item_relation_target_idx ON item_relation(target_item_id);

CREATE TABLE IF NOT EXISTS item_plain_brief (
  item_id                  TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  source_digest            TEXT NOT NULL,
  situation                TEXT NOT NULL DEFAULT '',
  symptom                  TEXT NOT NULL DEFAULT '',
  cause                    TEXT NOT NULL DEFAULT '',
  fix                      TEXT NOT NULL DEFAULT '',
  key_facts_json           TEXT NOT NULL DEFAULT '[]',
  confirmed_decisions_json TEXT NOT NULL DEFAULT '[]',
  explored_options_json    TEXT NOT NULL DEFAULT '[]',
  source                   TEXT NOT NULL DEFAULT 'fallback' CHECK (source IN ('ai', 'fallback', 'plugin')),
  model                    TEXT,
  generated_at             TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS item_history_link (
  id              INTEGER PRIMARY KEY,
  item_id         TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  backend         TEXT NOT NULL DEFAULT 'builtin' CHECK (backend IN ('builtin','legacy','plugin')),
  harness         TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  project_key     TEXT,
  history_project TEXT,
  session_title   TEXT,
  session_at      TEXT,
  note            TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (item_id, backend, harness, session_id)
);
CREATE INDEX IF NOT EXISTS item_history_link_item_idx ON item_history_link(item_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS item_history_link_device_idx ON item_history_link(device_id, session_id);

-- ---------------------------------------------------------------- Agent Sessions, Worktrees & Harvests

CREATE TABLE IF NOT EXISTS agent_session (
  session_id             TEXT PRIMARY KEY,
  parent_session_id      TEXT,
  session_role           TEXT NOT NULL DEFAULT 'main' CHECK (session_role IN ('main','forensic','review','helper')),
  runtime_plugin         TEXT NOT NULL DEFAULT 'passive',
  origin                 TEXT NOT NULL DEFAULT 'external'
                         CHECK (origin IN ('navmark_manual','navmark_auto','hook_passive','mcp_passive','external')),
  project_key            TEXT,
  cwd                    TEXT NOT NULL,
  worktree_path          TEXT,
  branch                 TEXT,
  item_id                TEXT REFERENCES item(id) ON DELETE SET NULL,
  inbox_event_ref        TEXT,
  title                  TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'idle',
  provider               TEXT,
  model                  TEXT,
  link                   TEXT,
  settled                INTEGER NOT NULL DEFAULT 0,
  archive_blocked        INTEGER NOT NULL DEFAULT 0,
  ephemeral_readonly     INTEGER NOT NULL DEFAULT 0,
  turn_count             INTEGER NOT NULL DEFAULT 0,
  pending_request_count  INTEGER NOT NULL DEFAULT 0,
  last_user_message      TEXT,
  last_assistant_message TEXT,
  changed_files_json     TEXT NOT NULL DEFAULT '[]',
  pre_runmark_json       TEXT,
  run_context_dir        TEXT,
  harvested_updated_at   TEXT,
  external_created_at    TEXT,
  external_updated_at    TEXT,
  last_synced_at         TEXT NOT NULL,
  metadata_json          TEXT NOT NULL DEFAULT '{}',
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_session_item_idx
  ON agent_session(item_id, COALESCE(external_updated_at, updated_at) DESC);
CREATE INDEX IF NOT EXISTS agent_session_project_idx
  ON agent_session(project_key, COALESCE(external_updated_at, updated_at) DESC);
CREATE INDEX IF NOT EXISTS agent_session_updated_idx
  ON agent_session(updated_at DESC, session_id);
CREATE INDEX IF NOT EXISTS agent_session_parent_idx
  ON agent_session(parent_session_id) WHERE parent_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_session_ephemeral_idx
  ON agent_session(created_at) WHERE ephemeral_readonly = 1;

CREATE TABLE IF NOT EXISTS managed_worktree (
  id               INTEGER PRIMARY KEY,
  project_key      TEXT NOT NULL,
  repo_root        TEXT NOT NULL,
  worktree_path    TEXT NOT NULL UNIQUE,
  branch           TEXT,
  base_branch      TEXT,
  session_id       TEXT REFERENCES agent_session(session_id) ON DELETE SET NULL,
  item_id          TEXT REFERENCES item(id) ON DELETE SET NULL,
  managed_by       TEXT NOT NULL DEFAULT 'navmark',
  status           TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active','ready_cleanup','stale_dirty','cleaned','missing')),
  dirty_count      INTEGER NOT NULL DEFAULT 0,
  dirty_files_json TEXT NOT NULL DEFAULT '[]',
  last_checked_at  TEXT,
  cleaned_at       TEXT,
  clean_reason     TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS managed_worktree_status_idx ON managed_worktree(status, created_at DESC);
CREATE INDEX IF NOT EXISTS managed_worktree_project_idx ON managed_worktree(project_key, status);

CREATE TABLE IF NOT EXISTS session_harvest (
  session_id               TEXT PRIMARY KEY REFERENCES agent_session(session_id) ON DELETE CASCADE,
  item_id                  TEXT REFERENCES item(id) ON DELETE SET NULL,
  project_key              TEXT,
  run_context_dir          TEXT,
  injected_topic_ids_json  TEXT NOT NULL DEFAULT '[]',
  forensic_session_id      TEXT,
  forensic_brief_json      TEXT,
  review_session_id        TEXT,
  review_verdict           TEXT CHECK (review_verdict IS NULL OR review_verdict IN ('pass','conditional','block','skipped_fallback')),
  review_findings_json     TEXT NOT NULL DEFAULT '[]',
  rework_commits_count     INTEGER NOT NULL DEFAULT 0,
  commands_ran_json        TEXT NOT NULL DEFAULT '[]',
  detours_json             TEXT NOT NULL DEFAULT '[]',
  commit_shas_json         TEXT NOT NULL DEFAULT '[]',
  final_changed_files_json TEXT NOT NULL DEFAULT '[]',
  post_runmark_json        TEXT,
  human_outcome            TEXT NOT NULL DEFAULT 'pending'
                           CHECK (human_outcome IN ('pending','accepted','reworked','rolled_back','abandoned')),
  harvest_source           TEXT NOT NULL DEFAULT 'deterministic'
                           CHECK (harvest_source IN ('structured_schema','mcp_callback','hook_events','fenced_legacy','deterministic')),
  distilled_digest         TEXT NOT NULL DEFAULT '',
  distilled_at             TEXT,
  external_updated_at      TEXT,
  metadata_json            TEXT NOT NULL DEFAULT '{}',
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_harvest_item_idx ON session_harvest(item_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS session_harvest_project_idx ON session_harvest(project_key, updated_at DESC);

-- ---------------------------------------------------------------- Generic Inbox (Webhooks / Issues / Plugins)

CREATE TABLE IF NOT EXISTS inbox_source_cursor (
  source_plugin TEXT NOT NULL,
  cursor_key    TEXT NOT NULL,
  cursor_value  TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (source_plugin, cursor_key)
);

CREATE TABLE IF NOT EXISTS inbox_event (
  id                    TEXT PRIMARY KEY,
  source_plugin         TEXT NOT NULL,
  external_event_id     TEXT NOT NULL,
  channel_id            TEXT,
  channel_type          TEXT NOT NULL DEFAULT 'issue'
                        CHECK (channel_type IN ('issue','pr','group_chat','direct_chat','webhook','alert')),
  channel_name          TEXT NOT NULL DEFAULT '',
  sender                TEXT NOT NULL DEFAULT '',
  title                 TEXT NOT NULL,
  kind                  TEXT NOT NULL DEFAULT 'bug'
                        CHECK (kind IN ('bug','requirement','question','progress','noise')),
  handling_status       TEXT NOT NULL DEFAULT 'pending'
                        CHECK (handling_status IN ('pending','processed','ignored')),
  handling_source       TEXT,
  handling_reason       TEXT,
  tracker_key           TEXT,
  tracker_url           TEXT,
  first_ts_ms           INTEGER NOT NULL,
  last_ts_ms            INTEGER NOT NULL,
  message_count         INTEGER NOT NULL DEFAULT 1,
  input_fingerprint     TEXT NOT NULL,
  linked_item_id        TEXT REFERENCES item(id) ON DELETE SET NULL,
  duplicate_item_id     TEXT REFERENCES item(id) ON DELETE SET NULL,
  dispatched_session_id TEXT REFERENCES agent_session(session_id) ON DELETE SET NULL,
  payload_json          TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  UNIQUE (source_plugin, external_event_id)
);
CREATE INDEX IF NOT EXISTS inbox_event_status_idx ON inbox_event(handling_status, last_ts_ms DESC);
CREATE INDEX IF NOT EXISTS inbox_event_item_idx ON inbox_event(linked_item_id) WHERE linked_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS inbox_event_tracker_idx ON inbox_event(lower(tracker_key)) WHERE tracker_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS inbox_signal (
  id            INTEGER PRIMARY KEY,
  source_plugin TEXT NOT NULL,
  signal_id     TEXT NOT NULL,
  channel_id    TEXT NOT NULL,
  channel_type  TEXT NOT NULL,
  channel_name  TEXT NOT NULL DEFAULT '',
  sender        TEXT NOT NULL DEFAULT '',
  is_self       INTEGER NOT NULL DEFAULT 0,
  ts_ms         INTEGER NOT NULL,
  content_text  TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (source_plugin, signal_id)
);
CREATE INDEX IF NOT EXISTS inbox_signal_ts_idx ON inbox_signal(ts_ms DESC);
CREATE INDEX IF NOT EXISTS inbox_signal_channel_idx ON inbox_signal(source_plugin, channel_id, ts_ms DESC);

CREATE TABLE IF NOT EXISTS inbox_event_link (
  event_id   TEXT NOT NULL REFERENCES inbox_event(id) ON DELETE CASCADE,
  item_id    TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'inbox',
  PRIMARY KEY (event_id, item_id)
);
CREATE INDEX IF NOT EXISTS inbox_event_link_item_idx ON inbox_event_link(item_id);

-- ---------------------------------------------------------------- Observations, Workstreams & Rules

CREATE TABLE IF NOT EXISTS activity (
  id             INTEGER PRIMARY KEY,
  checkout_id    INTEGER NOT NULL REFERENCES checkout(id),
  branch_name    TEXT NOT NULL,
  window_start   TEXT NOT NULL,
  window_end     TEXT NOT NULL,
  commit_count   INTEGER NOT NULL DEFAULT 0,
  head_sha       TEXT,
  subjects       TEXT NOT NULL DEFAULT '[]',
  files          TEXT NOT NULL DEFAULT '[]',
  state          TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','linked','created','ignored')),
  item_id        TEXT REFERENCES item(id),
  ignore_reason  TEXT,
  payload_digest TEXT NOT NULL UNIQUE,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS observation_event (
  id                INTEGER PRIMARY KEY,
  event_key         TEXT NOT NULL UNIQUE,
  device_id         TEXT NOT NULL,
  project_key       TEXT,
  checkout_id       INTEGER REFERENCES checkout(id) ON DELETE SET NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('git_worktree','doc_change','test_report','message','manual')),
  branch_name       TEXT,
  head_sha          TEXT,
  dirty             INTEGER,
  input_digest      TEXT NOT NULL,
  checkout_verified INTEGER,
  observed_at       TEXT NOT NULL,
  source            TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','linked','dismissed')),
  item_id           TEXT REFERENCES item(id) ON DELETE SET NULL,
  summary           TEXT NOT NULL,
  payload           TEXT NOT NULL DEFAULT '{}',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS observation_event_state_idx ON observation_event(state, observed_at DESC);
CREATE INDEX IF NOT EXISTS observation_event_project_idx ON observation_event(project_key, observed_at DESC);

CREATE TABLE IF NOT EXISTS workstream (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  project_key      TEXT,
  branch_name      TEXT,
  agent_session_id TEXT,
  grouping_basis   TEXT NOT NULL DEFAULT 'branch'
                   CHECK (grouping_basis IN ('branch','agent_session','ai_semantic','manual')),
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released','archived')),
  summary          TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workstream_status_idx ON workstream(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS workstream_member (
  workstream_id TEXT NOT NULL REFERENCES workstream(id) ON DELETE CASCADE,
  item_id       TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('primary','member')),
  added_reason  TEXT,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (workstream_id, item_id)
);
CREATE INDEX IF NOT EXISTS workstream_member_item_idx ON workstream_member(item_id);

CREATE TABLE IF NOT EXISTS lifecycle_proposal (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id         TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  current_status  TEXT NOT NULL,
  proposed_status TEXT NOT NULL CHECK (proposed_status IN ('developing','pending_test','testing','pending_release','released')),
  confidence      TEXT NOT NULL CHECK (confidence IN ('high','medium','low')),
  reason          TEXT NOT NULL,
  evidence_json   TEXT NOT NULL DEFAULT '[]',
  signal_sources  TEXT NOT NULL DEFAULT '[]',
  signal_digest   TEXT,
  state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','applied','dismissed','auto_applied')),
  run_id          TEXT,
  step_id         INTEGER,
  created_at      TEXT NOT NULL,
  resolved_at     TEXT
);
CREATE INDEX IF NOT EXISTS lifecycle_proposal_state_idx ON lifecycle_proposal(state, created_at DESC);
CREATE INDEX IF NOT EXISTS lifecycle_proposal_item_idx ON lifecycle_proposal(item_id, state);
CREATE INDEX IF NOT EXISTS lifecycle_proposal_sig_idx ON lifecycle_proposal(item_id, signal_digest);

CREATE TABLE IF NOT EXISTS attribution (
  id                   INTEGER PRIMARY KEY,
  bug_item_id          TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  candidate_item_id    TEXT REFERENCES item(id),
  candidate_commit_sha TEXT,
  level                TEXT NOT NULL CHECK (level IN ('candidate','supported','confirmed')),
  basis                TEXT NOT NULL DEFAULT '',
  counter_evidence     TEXT,
  missing_evidence     TEXT,
  source_id            INTEGER REFERENCES source(id),
  observed_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attribution_bug_idx ON attribution(bug_item_id, level);

CREATE TABLE IF NOT EXISTS root_cause (
  id                INTEGER PRIMARY KEY,
  bug_item_id       TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  category          TEXT NOT NULL,
  mechanism         TEXT NOT NULL,
  scope             TEXT,
  avoidance         TEXT,
  verification      TEXT,
  state             TEXT NOT NULL DEFAULT 'draft',
  trajectory_digest TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rule (
  id                       INTEGER PRIMARY KEY,
  project_key              TEXT,
  dimension                TEXT NOT NULL DEFAULT 'dom' CHECK (dimension IN ('inv','dom')),
  title                    TEXT NOT NULL,
  cue                      TEXT NOT NULL DEFAULT '',
  cue_globs_json           TEXT NOT NULL DEFAULT '[]',
  code_refs_json           TEXT NOT NULL DEFAULT '[]',
  check_spec_json          TEXT,
  mechanism                TEXT NOT NULL,
  scope                    TEXT,
  action                   TEXT NOT NULL,
  confidence               TEXT NOT NULL DEFAULT 'low' CHECK (confidence IN ('high','medium','low')),
  status                   TEXT NOT NULL CHECK (status IN ('candidate','active','retired','superseded')),
  superseded_by            INTEGER REFERENCES rule(id),
  source_bugs              TEXT NOT NULL DEFAULT '[]',
  evidence                 TEXT,
  confirmed_by             TEXT,
  confirmed_at             TEXT,
  injected_count           INTEGER NOT NULL DEFAULT 0,
  helped_count             INTEGER NOT NULL DEFAULT 0,
  hurt_count               INTEGER NOT NULL DEFAULT 0,
  false_trigger_count      INTEGER NOT NULL DEFAULT 0,
  in_scope_no_effect_count INTEGER NOT NULL DEFAULT 0,
  confounded_count         INTEGER NOT NULL DEFAULT 0,
  last_injected_at         TEXT,
  last_helped_at           TEXT,
  negative_fingerprint     TEXT,
  retired_reason           TEXT,
  propagation              TEXT NOT NULL DEFAULT 'local' CHECK (propagation IN ('local','cross_repo')),
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rule_project_status_idx ON rule(project_key, status);
CREATE INDEX IF NOT EXISTS rule_propagation_status_idx ON rule(propagation, status, project_key);
CREATE INDEX IF NOT EXISTS rule_neg_fp_idx ON rule(negative_fingerprint) WHERE negative_fingerprint IS NOT NULL;

CREATE TABLE IF NOT EXISTS rule_evaluation (
  id            INTEGER PRIMARY KEY,
  rule_id       INTEGER NOT NULL REFERENCES rule(id) ON DELETE CASCADE,
  session_id    TEXT NOT NULL,
  item_id       TEXT REFERENCES item(id) ON DELETE SET NULL,
  mount_tier    TEXT NOT NULL CHECK (mount_tier IN ('inline','on_demand_read')),
  cue_score     REAL NOT NULL DEFAULT 0,
  actually_read INTEGER NOT NULL DEFAULT 0,
  verdict       TEXT NOT NULL DEFAULT 'pending' CHECK (verdict IN ('pending','helped','hurt','no_effect','confounded')),
  evidence      TEXT,
  evaluated_at  TEXT,
  is_cross_repo INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  UNIQUE (rule_id, session_id)
);
CREATE INDEX IF NOT EXISTS rule_evaluation_session_idx ON rule_evaluation(session_id);
CREATE INDEX IF NOT EXISTS rule_evaluation_rule_idx ON rule_evaluation(rule_id, created_at DESC);
CREATE INDEX IF NOT EXISTS rule_evaluation_item_idx ON rule_evaluation(item_id);

-- ---------------------------------------------------------------- Audit, Token Ledger, Tuning & Scheduler

CREATE TABLE IF NOT EXISTS automation_run (
  id                TEXT PRIMARY KEY,
  module            TEXT NOT NULL,
  trigger_source    TEXT NOT NULL,
  title             TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('running','succeeded','partial','failed','circuit_broken')),
  summary           TEXT,
  fetched_count     INTEGER NOT NULL DEFAULT 0,
  decided_count     INTEGER NOT NULL DEFAULT 0,
  dispatched_count  INTEGER NOT NULL DEFAULT 0,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens     INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  error_text        TEXT,
  started_at        TEXT NOT NULL,
  finished_at       TEXT
);
CREATE INDEX IF NOT EXISTS automation_run_started_idx ON automation_run(started_at DESC, id);
CREATE INDEX IF NOT EXISTS automation_run_module_idx ON automation_run(module, started_at DESC);

CREATE TABLE IF NOT EXISTS automation_step (
  id                INTEGER PRIMARY KEY,
  run_id            TEXT REFERENCES automation_run(id) ON DELETE CASCADE,
  stage             TEXT NOT NULL CHECK (stage IN ('fetch','analyze','decide','dispatch','undo','guard')),
  module            TEXT NOT NULL,
  action            TEXT NOT NULL,
  target_kind       TEXT,
  target_id         TEXT,
  title             TEXT NOT NULL,
  reason            TEXT,
  input_summary     TEXT,
  output_json       TEXT,
  evidence_json     TEXT NOT NULL DEFAULT '[]',
  undo_payload_json TEXT,
  undone_at         TEXT,
  undone_reason     TEXT,
  model             TEXT,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  duration_ms       INTEGER,
  status            TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','skipped','warning','failed')),
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS automation_step_created_idx ON automation_step(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS automation_step_run_idx ON automation_step(run_id, id ASC);
CREATE INDEX IF NOT EXISTS automation_step_target_idx ON automation_step(target_kind, target_id);

CREATE TABLE IF NOT EXISTS ai_usage_log (
  id                INTEGER PRIMARY KEY,
  run_id            TEXT REFERENCES automation_run(id) ON DELETE SET NULL,
  step_id           INTEGER REFERENCES automation_step(id) ON DELETE SET NULL,
  source            TEXT NOT NULL DEFAULT 'navmark_brain' CHECK (source IN ('navmark_brain','agent_runtime','plugin')),
  feature           TEXT NOT NULL,
  model             TEXT NOT NULL,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens     INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  estimated         INTEGER NOT NULL DEFAULT 0,
  latency_ms        INTEGER,
  status            TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','failed','timeout','circuit_broken')),
  error_text        TEXT,
  target_ref        TEXT,
  dedup_key         TEXT,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_usage_log_created_idx ON ai_usage_log(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ai_usage_log_feature_idx ON ai_usage_log(feature, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_usage_log_source_idx ON ai_usage_log(source, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ai_usage_log_dedup_key
  ON ai_usage_log(dedup_key) WHERE dedup_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS tuning_note (
  id                     INTEGER PRIMARY KEY,
  slug                   TEXT UNIQUE,
  category               TEXT NOT NULL CHECK (category IN ('decision_blocker','workbench_issue','improvement','release_rule','worktree_policy','triage_rule','lifecycle_rule','project_mapping','noise_filter','prompt_hint')),
  module                 TEXT NOT NULL,
  priority               TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high','normal','low')),
  title                  TEXT NOT NULL,
  context_text           TEXT NOT NULL,
  question               TEXT NOT NULL,
  suggested_options_json TEXT NOT NULL DEFAULT '[]',
  evidence_json          TEXT NOT NULL DEFAULT '[]',
  status                 TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','applied','dismissed')),
  user_answer            TEXT,
  inject_to_ai           INTEGER NOT NULL DEFAULT 1,
  answered_at            TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tuning_note_status_idx ON tuning_note(status, priority, updated_at DESC);

CREATE TABLE IF NOT EXISTS negative_sample (
  id                   INTEGER PRIMARY KEY,
  module               TEXT NOT NULL CHECK (module IN ('inbox','board_lifecycle','board_workstream','experience','knowledge','agent_execution')),
  project_key          TEXT,
  source_kind          TEXT NOT NULL CHECK (source_kind IN ('step_undo','manual_status_rollback','manual_inbox_override','wrong_repo_reroute','manual_project_reassign','plugin_learning','rule_retire','workstream_ungroup','session_rollback','review_block','topic_thumbs_down')),
  source_ref           TEXT NOT NULL,
  target_kind          TEXT NOT NULL,
  target_id            TEXT NOT NULL,
  ai_wrong_action      TEXT NOT NULL,
  human_right_action   TEXT NOT NULL,
  feature_signature    TEXT NOT NULL,
  signal_digest        TEXT,
  context_snapshot     TEXT NOT NULL DEFAULT '{}',
  counter_example      TEXT NOT NULL,
  user_tag             TEXT,
  active               INTEGER NOT NULL DEFAULT 1,
  hit_count            INTEGER NOT NULL DEFAULT 0,
  consolidated_note_id INTEGER REFERENCES tuning_note(id) ON DELETE SET NULL,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  UNIQUE (source_kind, source_ref)
);
CREATE INDEX IF NOT EXISTS negative_sample_lookup_idx
  ON negative_sample(module, active, project_key, created_at DESC);
CREATE INDEX IF NOT EXISTS negative_sample_sig_idx
  ON negative_sample(module, feature_signature) WHERE active = 1;

CREATE TABLE IF NOT EXISTS negative_sample_consolidation (
  sample_id   INTEGER NOT NULL REFERENCES negative_sample(id) ON DELETE CASCADE,
  policy_slug TEXT NOT NULL,
  note_id     INTEGER NOT NULL REFERENCES tuning_note(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (sample_id, policy_slug)
);
CREATE INDEX IF NOT EXISTS negative_sample_consolidation_note_idx
  ON negative_sample_consolidation(note_id);

CREATE TABLE IF NOT EXISTS scheduler_state (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  time          TEXT NOT NULL,
  timezone      TEXT NOT NULL,
  next_run_at   TEXT NOT NULL,
  running_id    TEXT,
  lock_at       TEXT,
  lease_owner   TEXT,
  heartbeat_at  TEXT,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS maintenance_run (
  id            TEXT PRIMARY KEY,
  trigger       TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  status        TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  phase         TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  summary       TEXT,
  error         TEXT,
  lease_owner   TEXT,
  fencing_token INTEGER,
  counts        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS maintenance_run_started_idx ON maintenance_run(started_at DESC);

-- ---------------------------------------------------------------- Session Deep Capability Evaluation (Schema v2)

CREATE TABLE IF NOT EXISTS session_eval (
  id                       INTEGER PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES agent_session(session_id) ON DELETE CASCADE,
  eval_epoch               TEXT NOT NULL,
  item_id                  TEXT REFERENCES item(id) ON DELETE SET NULL,
  project_key              TEXT,
  harness                  TEXT NOT NULL,
  model_id                 TEXT,
  model_family             TEXT NOT NULL DEFAULT 'unknown'
                           CHECK (model_family IN ('anthropic','openai','google','deepseek','qwen','meta','other','unknown')),
  effort                   TEXT,
  reasoning_visibility     TEXT NOT NULL DEFAULT 'unknown'
                           CHECK (reasoning_visibility IN ('plaintext','summary','encrypted','absent','unknown')),
  task_kind                TEXT NOT NULL DEFAULT 'coding'
                           CHECK (task_kind IN ('coding','investigation')),
  end_reason               TEXT NOT NULL
                           CHECK (end_reason IN ('idle_lease','committed_quiet','item_advanced','archived','window_cutover','manual')),
  difficulty_tier          TEXT CHECK (difficulty_tier IS NULL OR difficulty_tier IN ('L1','L2','L3','L4')),
  difficulty_basis_json    TEXT NOT NULL DEFAULT '{}',
  human_turns              INTEGER,
  human_interrupts         INTEGER,
  correction_turns         INTEGER,
  read_calls               INTEGER,
  search_calls             INTEGER,
  edit_calls               INTEGER,
  edit_failures            INTEGER,
  cmd_calls                INTEGER,
  cmd_failures             INTEGER,
  retry_loops              INTEGER,
  reads_before_first_edit  INTEGER,
  verification_tier        TEXT NOT NULL DEFAULT 'none'
                           CHECK (verification_tier IN ('host_attested','hook_attested','human','unattested','stale','none')),
  f2p_observed             INTEGER,
  stale_after_pass         INTEGER NOT NULL DEFAULT 0,
  diff_files_count         INTEGER NOT NULL DEFAULT 0,
  lines_added              INTEGER NOT NULL DEFAULT 0,
  lines_removed            INTEGER NOT NULL DEFAULT 0,
  pre_dirty_violations     INTEGER NOT NULL DEFAULT 0,
  unattributable_files     INTEGER NOT NULL DEFAULT 0,
  reward_hack_flags_json   TEXT NOT NULL DEFAULT '[]',
  rescue_prev_session_id   TEXT,
  signal_coverage_json     TEXT NOT NULL DEFAULT '{}',
  post_head_sha            TEXT,
  post_code_fingerprint    TEXT,
  commit_count             INTEGER NOT NULL DEFAULT 0,
  uncommitted_dirty_count  INTEGER NOT NULL DEFAULT 0,
  frozen_diff_text         TEXT NOT NULL DEFAULT '',
  snapshot_mode            TEXT NOT NULL DEFAULT 'live_workspace'
                           CHECK (snapshot_mode IN ('live_workspace','git_commit_snapshot','diff_only_snapshot')),
  patch_ids_json           TEXT NOT NULL DEFAULT '[]',
  line_fingerprints_json   TEXT NOT NULL DEFAULT '{}',
  lines_attributed         INTEGER NOT NULL DEFAULT 0,
  survival_rate_7d         REAL,
  survival_rate_14d        REAL,
  survival_method          TEXT
                           CHECK (survival_method IS NULL OR survival_method IN ('commit_ancestry','patch_or_line_match','unmerged_pending')),
  reverted                 INTEGER NOT NULL DEFAULT 0,
  followup_fix_commits     INTEGER NOT NULL DEFAULT 0,
  survival_checked_at      TEXT,
  evaluated_at             TEXT NOT NULL,
  UNIQUE (session_id, eval_epoch)
);
CREATE INDEX IF NOT EXISTS session_eval_model_idx
  ON session_eval(model_id, difficulty_tier, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS session_eval_project_idx
  ON session_eval(project_key, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS session_eval_survival_due_idx
  ON session_eval(task_kind, reverted, evaluated_at);

CREATE VIEW IF NOT EXISTS latest_session_eval AS
SELECT se.*
  FROM session_eval se
 WHERE se.id = (
   SELECT MAX(se2.id)
     FROM session_eval se2
    WHERE se2.session_id = se.session_id
 );

CREATE TABLE IF NOT EXISTS session_eval_review (
  id                        INTEGER PRIMARY KEY,
  eval_id                   INTEGER NOT NULL REFERENCES session_eval(id) ON DELETE CASCADE,
  session_id                TEXT NOT NULL REFERENCES agent_session(session_id) ON DELETE CASCADE,
  judge_id                  TEXT NOT NULL,
  judge_runtime             TEXT NOT NULL,
  judge_model               TEXT NOT NULL,
  judge_family              TEXT NOT NULL DEFAULT 'unknown',
  same_family               INTEGER NOT NULL DEFAULT 0,
  panel_size                INTEGER NOT NULL DEFAULT 1,
  snapshot_mode             TEXT NOT NULL DEFAULT 'live_workspace'
                            CHECK (snapshot_mode IN ('live_workspace','git_commit_snapshot','diff_only_snapshot')),
  blind_packet_digest       TEXT NOT NULL,
  proposed_difficulty       TEXT CHECK (proposed_difficulty IS NULL OR proposed_difficulty IN ('L1','L2','L3','L4')),
  dimensions_json           TEXT NOT NULL DEFAULT '[]',
  findings_json             TEXT NOT NULL DEFAULT '[]',
  filtered_no_triple_count  INTEGER NOT NULL DEFAULT 0,
  fn_penalized              INTEGER NOT NULL DEFAULT 0,
  created_at                TEXT NOT NULL,
  updated_at                TEXT NOT NULL,
  UNIQUE (eval_id, judge_id)
);
CREATE INDEX IF NOT EXISTS session_eval_review_session_idx
  ON session_eval_review(session_id, eval_id);
CREATE INDEX IF NOT EXISTS session_eval_review_judge_idx
  ON session_eval_review(judge_model, created_at DESC);

CREATE TABLE IF NOT EXISTS session_memory_eval (
  id               INTEGER PRIMARY KEY,
  eval_id          INTEGER NOT NULL REFERENCES session_eval(id) ON DELETE CASCADE,
  session_id       TEXT NOT NULL REFERENCES agent_session(session_id) ON DELETE CASCADE,
  project_key      TEXT,
  asset_kind       TEXT NOT NULL
                   CHECK (asset_kind IN ('rule','topic','doc_digest','root_cause','handoff')),
  asset_id         TEXT NOT NULL,
  mount_mode       TEXT NOT NULL DEFAULT 'on_demand'
                   CHECK (mount_mode IN ('inline','context_bundle','on_demand','handoff_resume')),
  code_ref_fresh   INTEGER,
  scope_overlapped INTEGER NOT NULL DEFAULT 0,
  model_complied   INTEGER,
  verdict          TEXT NOT NULL DEFAULT 'pending'
                   CHECK (verdict IN ('pending','helped','ignored_valid','misleading_stale','false_trigger','no_effect','confounded')),
  eval_source      TEXT NOT NULL DEFAULT 'deterministic'
                   CHECK (eval_source IN ('deterministic','blind_judge','survival_backfill','user_feedback')),
  evidence         TEXT,
  evaluated_at     TEXT NOT NULL,
  UNIQUE (eval_id, asset_kind, asset_id)
);
CREATE INDEX IF NOT EXISTS session_memory_eval_asset_idx
  ON session_memory_eval(asset_kind, asset_id, verdict, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS session_memory_eval_project_idx
  ON session_memory_eval(project_key, verdict, evaluated_at DESC);

CREATE TABLE IF NOT EXISTS metric_event (
  id          INTEGER PRIMARY KEY,
  dedup_key   TEXT UNIQUE,
  kind        TEXT NOT NULL CHECK (kind IN ('compaction','recall','stale_intercept','history_query')),
  project_key TEXT,
  session_id  TEXT,
  value_int   INTEGER NOT NULL DEFAULT 1,
  meta_json   TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS metric_event_kind_time_idx
  ON metric_event(kind, created_at DESC, project_key);

-- ---------------------------------------------------------------- Lightweight Outbox & Past Messages (Schema v6)

CREATE TABLE IF NOT EXISTS outbox_message (
  id                TEXT PRIMARY KEY,
  dedup_key         TEXT UNIQUE,
  tier              TEXT NOT NULL CHECK (tier IN ('L0','L1','L2')),
  category          TEXT NOT NULL CHECK (category IN ('approval_request','decision_fork','delivery_ready','daily_brief','progress_card','patrol_alert','internal')),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  drilldown_ref     TEXT,
  item_id           TEXT REFERENCES item(id) ON DELETE SET NULL,
  session_id        TEXT REFERENCES agent_session(session_id) ON DELETE SET NULL,
  project_key       TEXT,
  topic_fingerprint TEXT NOT NULL DEFAULT '',
  content_digest    TEXT NOT NULL DEFAULT '',
  payload_json      TEXT NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','dispatched','acked','suppressed','expired')),
  suppressed_reason TEXT,
  delivery_cursor   INTEGER NOT NULL DEFAULT 0,
  acked_by          TEXT,
  acked_device      TEXT,
  acked_at          TEXT,
  dispatched_at     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_message_status_idx ON outbox_message(status, tier, created_at DESC);
CREATE INDEX IF NOT EXISTS outbox_message_cursor_idx ON outbox_message(delivery_cursor DESC);
CREATE INDEX IF NOT EXISTS outbox_message_item_idx ON outbox_message(item_id) WHERE item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS outbox_past_message (
  id                INTEGER PRIMARY KEY,
  topic_fingerprint TEXT NOT NULL,
  content_digest    TEXT NOT NULL,
  tier              TEXT NOT NULL CHECK (tier IN ('L0','L1','L2')),
  summary           TEXT NOT NULL,
  outbox_id         TEXT REFERENCES outbox_message(id) ON DELETE SET NULL,
  sent_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_past_topic_idx ON outbox_past_message(topic_fingerprint, sent_at DESC);
CREATE INDEX IF NOT EXISTS outbox_past_sent_idx ON outbox_past_message(sent_at DESC);

-- ---------------------------------------------------------------- Architecture Memory & 4-State Contracts (v7)

CREATE TABLE IF NOT EXISTS arch_snapshot (
  id                   INTEGER PRIMARY KEY,
  project_id           INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  checkout_id          INTEGER REFERENCES checkout(id) ON DELETE CASCADE,
  head_sha             TEXT,
  code_fingerprint     TEXT NOT NULL,
  analyzer_version     TEXT NOT NULL,
  modules_json         TEXT NOT NULL DEFAULT '[]',
  module_edges_json    TEXT NOT NULL DEFAULT '[]',
  file_edges_json      TEXT NOT NULL DEFAULT '[]',
  builtin_imports_json TEXT NOT NULL DEFAULT '[]',
  coverage_gaps_json   TEXT NOT NULL DEFAULT '[]',
  file_cache_json      TEXT NOT NULL DEFAULT '{}',
  file_count           INTEGER NOT NULL DEFAULT 0,
  scan_duration_ms     INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL,
  UNIQUE (project_id, code_fingerprint, analyzer_version)
);
CREATE INDEX IF NOT EXISTS arch_snapshot_project_head_idx
  ON arch_snapshot(project_id, head_sha, created_at DESC);
CREATE INDEX IF NOT EXISTS arch_snapshot_checkout_idx
  ON arch_snapshot(project_id, checkout_id, created_at DESC);

CREATE TABLE IF NOT EXISTS item_arch_contract (
  item_id             TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  project_id          INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  mode                TEXT NOT NULL DEFAULT 'observe' CHECK (mode IN ('observe','enforce')),
  revision            INTEGER NOT NULL DEFAULT 1,
  base_branch         TEXT,
  base_commit_sha     TEXT,
  clauses_json        TEXT NOT NULL DEFAULT '[]',
  waivers_json        TEXT NOT NULL DEFAULT '[]',
  rejected_notes_json TEXT NOT NULL DEFAULT '[]',
  updated_by          TEXT NOT NULL DEFAULT 'human',
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (item_id, project_id)
);
CREATE INDEX IF NOT EXISTS item_arch_contract_item_idx
  ON item_arch_contract(item_id);
`;

const SESSION_EVAL_V2_TABLES_SQL = `
CREATE INDEX IF NOT EXISTS knowledge_query_session_idx
  ON knowledge_query(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS knowledge_read_session_idx
  ON knowledge_read(session_id) WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS session_eval (
  id                       INTEGER PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES agent_session(session_id) ON DELETE CASCADE,
  eval_epoch               TEXT NOT NULL,
  item_id                  TEXT REFERENCES item(id) ON DELETE SET NULL,
  project_key              TEXT,
  harness                  TEXT NOT NULL,
  model_id                 TEXT,
  model_family             TEXT NOT NULL DEFAULT 'unknown'
                           CHECK (model_family IN ('anthropic','openai','google','deepseek','qwen','meta','other','unknown')),
  effort                   TEXT,
  reasoning_visibility     TEXT NOT NULL DEFAULT 'unknown'
                           CHECK (reasoning_visibility IN ('plaintext','summary','encrypted','absent','unknown')),
  task_kind                TEXT NOT NULL DEFAULT 'coding'
                           CHECK (task_kind IN ('coding','investigation')),
  end_reason               TEXT NOT NULL
                           CHECK (end_reason IN ('idle_lease','committed_quiet','item_advanced','archived','window_cutover','manual')),
  difficulty_tier          TEXT CHECK (difficulty_tier IS NULL OR difficulty_tier IN ('L1','L2','L3','L4')),
  difficulty_basis_json    TEXT NOT NULL DEFAULT '{}',
  human_turns              INTEGER,
  human_interrupts         INTEGER,
  correction_turns         INTEGER,
  read_calls               INTEGER,
  search_calls             INTEGER,
  edit_calls               INTEGER,
  edit_failures            INTEGER,
  cmd_calls                INTEGER,
  cmd_failures             INTEGER,
  retry_loops              INTEGER,
  reads_before_first_edit  INTEGER,
  verification_tier        TEXT NOT NULL DEFAULT 'none'
                           CHECK (verification_tier IN ('host_attested','hook_attested','human','unattested','stale','none')),
  f2p_observed             INTEGER,
  stale_after_pass         INTEGER NOT NULL DEFAULT 0,
  diff_files_count         INTEGER NOT NULL DEFAULT 0,
  lines_added              INTEGER NOT NULL DEFAULT 0,
  lines_removed            INTEGER NOT NULL DEFAULT 0,
  pre_dirty_violations     INTEGER NOT NULL DEFAULT 0,
  unattributable_files     INTEGER NOT NULL DEFAULT 0,
  reward_hack_flags_json   TEXT NOT NULL DEFAULT '[]',
  rescue_prev_session_id   TEXT,
  signal_coverage_json     TEXT NOT NULL DEFAULT '{}',
  post_head_sha            TEXT,
  post_code_fingerprint    TEXT,
  commit_count             INTEGER NOT NULL DEFAULT 0,
  uncommitted_dirty_count  INTEGER NOT NULL DEFAULT 0,
  frozen_diff_text         TEXT NOT NULL DEFAULT '',
  snapshot_mode            TEXT NOT NULL DEFAULT 'live_workspace'
                           CHECK (snapshot_mode IN ('live_workspace','git_commit_snapshot','diff_only_snapshot')),
  patch_ids_json           TEXT NOT NULL DEFAULT '[]',
  line_fingerprints_json   TEXT NOT NULL DEFAULT '{}',
  lines_attributed         INTEGER NOT NULL DEFAULT 0,
  survival_rate_7d         REAL,
  survival_rate_14d        REAL,
  survival_method          TEXT
                           CHECK (survival_method IS NULL OR survival_method IN ('commit_ancestry','patch_or_line_match','unmerged_pending')),
  reverted                 INTEGER NOT NULL DEFAULT 0,
  followup_fix_commits     INTEGER NOT NULL DEFAULT 0,
  survival_checked_at      TEXT,
  evaluated_at             TEXT NOT NULL,
  UNIQUE (session_id, eval_epoch)
);
CREATE INDEX IF NOT EXISTS session_eval_model_idx
  ON session_eval(model_id, difficulty_tier, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS session_eval_project_idx
  ON session_eval(project_key, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS session_eval_survival_due_idx
  ON session_eval(task_kind, reverted, evaluated_at);

CREATE VIEW IF NOT EXISTS latest_session_eval AS
SELECT se.*
  FROM session_eval se
 WHERE se.id = (
   SELECT MAX(se2.id)
     FROM session_eval se2
    WHERE se2.session_id = se.session_id
 );

CREATE TABLE IF NOT EXISTS session_eval_review (
  id                        INTEGER PRIMARY KEY,
  eval_id                   INTEGER NOT NULL REFERENCES session_eval(id) ON DELETE CASCADE,
  session_id                TEXT NOT NULL REFERENCES agent_session(session_id) ON DELETE CASCADE,
  judge_id                  TEXT NOT NULL,
  judge_runtime             TEXT NOT NULL,
  judge_model               TEXT NOT NULL,
  judge_family              TEXT NOT NULL DEFAULT 'unknown',
  same_family               INTEGER NOT NULL DEFAULT 0,
  panel_size                INTEGER NOT NULL DEFAULT 1,
  snapshot_mode             TEXT NOT NULL DEFAULT 'live_workspace'
                            CHECK (snapshot_mode IN ('live_workspace','git_commit_snapshot','diff_only_snapshot')),
  blind_packet_digest       TEXT NOT NULL,
  proposed_difficulty       TEXT CHECK (proposed_difficulty IS NULL OR proposed_difficulty IN ('L1','L2','L3','L4')),
  dimensions_json           TEXT NOT NULL DEFAULT '[]',
  findings_json             TEXT NOT NULL DEFAULT '[]',
  filtered_no_triple_count  INTEGER NOT NULL DEFAULT 0,
  fn_penalized              INTEGER NOT NULL DEFAULT 0,
  created_at                TEXT NOT NULL,
  updated_at                TEXT NOT NULL,
  UNIQUE (eval_id, judge_id)
);
CREATE INDEX IF NOT EXISTS session_eval_review_session_idx
  ON session_eval_review(session_id, eval_id);
CREATE INDEX IF NOT EXISTS session_eval_review_judge_idx
  ON session_eval_review(judge_model, created_at DESC);

CREATE TABLE IF NOT EXISTS session_memory_eval (
  id               INTEGER PRIMARY KEY,
  eval_id          INTEGER NOT NULL REFERENCES session_eval(id) ON DELETE CASCADE,
  session_id       TEXT NOT NULL REFERENCES agent_session(session_id) ON DELETE CASCADE,
  project_key      TEXT,
  asset_kind       TEXT NOT NULL
                   CHECK (asset_kind IN ('rule','topic','doc_digest','root_cause','handoff')),
  asset_id         TEXT NOT NULL,
  mount_mode       TEXT NOT NULL DEFAULT 'on_demand'
                   CHECK (mount_mode IN ('inline','context_bundle','on_demand','handoff_resume')),
  code_ref_fresh   INTEGER,
  scope_overlapped INTEGER NOT NULL DEFAULT 0,
  model_complied   INTEGER,
  verdict          TEXT NOT NULL DEFAULT 'pending'
                   CHECK (verdict IN ('pending','helped','ignored_valid','misleading_stale','false_trigger','no_effect','confounded')),
  eval_source      TEXT NOT NULL DEFAULT 'deterministic'
                   CHECK (eval_source IN ('deterministic','blind_judge','survival_backfill','user_feedback')),
  evidence         TEXT,
  evaluated_at     TEXT NOT NULL,
  UNIQUE (eval_id, asset_kind, asset_id)
);
CREATE INDEX IF NOT EXISTS session_memory_eval_asset_idx
  ON session_memory_eval(asset_kind, asset_id, verdict, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS session_memory_eval_project_idx
  ON session_memory_eval(project_key, verdict, evaluated_at DESC);
`;

const METRIC_EVENT_V3_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS metric_event (
  id          INTEGER PRIMARY KEY,
  dedup_key   TEXT UNIQUE,
  kind        TEXT NOT NULL CHECK (kind IN ('compaction','recall','stale_intercept','history_query')),
  project_key TEXT,
  session_id  TEXT,
  value_int   INTEGER NOT NULL DEFAULT 1,
  meta_json   TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS metric_event_kind_time_idx
  ON metric_event(kind, created_at DESC, project_key);
`;

export const DOC_FTS_V4_TABLES_SQL = `
DROP TABLE IF EXISTS doc_chunk_fts;
CREATE VIRTUAL TABLE doc_chunk_fts USING fts5 (
  chunk_id UNINDEXED,
  path_tokens,
  heading_tokens,
  body_tokens,
  tokenize = 'porter unicode61'
);
DROP TABLE IF EXISTS doc_chunk_fts_trigram;
CREATE VIRTUAL TABLE doc_chunk_fts_trigram USING fts5 (
  chunk_id UNINDEXED,
  path,
  heading,
  body,
  tokenize = 'trigram'
);
`;

const OUTBOX_V6_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS outbox_message (
  id                TEXT PRIMARY KEY,
  dedup_key         TEXT UNIQUE,
  tier              TEXT NOT NULL CHECK (tier IN ('L0','L1','L2')),
  category          TEXT NOT NULL CHECK (category IN ('approval_request','decision_fork','delivery_ready','daily_brief','progress_card','patrol_alert','internal')),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  drilldown_ref     TEXT,
  item_id           TEXT REFERENCES item(id) ON DELETE SET NULL,
  session_id        TEXT REFERENCES agent_session(session_id) ON DELETE SET NULL,
  project_key       TEXT,
  topic_fingerprint TEXT NOT NULL DEFAULT '',
  content_digest    TEXT NOT NULL DEFAULT '',
  payload_json      TEXT NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','dispatched','acked','suppressed','expired')),
  suppressed_reason TEXT,
  delivery_cursor   INTEGER NOT NULL DEFAULT 0,
  acked_by          TEXT,
  acked_device      TEXT,
  acked_at          TEXT,
  dispatched_at     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_message_status_idx ON outbox_message(status, tier, created_at DESC);
CREATE INDEX IF NOT EXISTS outbox_message_cursor_idx ON outbox_message(delivery_cursor DESC);
CREATE INDEX IF NOT EXISTS outbox_message_item_idx ON outbox_message(item_id) WHERE item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS outbox_past_message (
  id                INTEGER PRIMARY KEY,
  topic_fingerprint TEXT NOT NULL,
  content_digest    TEXT NOT NULL,
  tier              TEXT NOT NULL CHECK (tier IN ('L0','L1','L2')),
  summary           TEXT NOT NULL,
  outbox_id         TEXT REFERENCES outbox_message(id) ON DELETE SET NULL,
  sent_at           TEXT NOT NULL
);
  CREATE INDEX IF NOT EXISTS outbox_past_topic_idx ON outbox_past_message(topic_fingerprint, sent_at DESC);
  CREATE INDEX IF NOT EXISTS outbox_past_sent_idx ON outbox_past_message(sent_at DESC);
`;

export const ARCH_V7_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS arch_snapshot (
  id                   INTEGER PRIMARY KEY,
  project_id           INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  checkout_id          INTEGER REFERENCES checkout(id) ON DELETE CASCADE,
  head_sha             TEXT,
  code_fingerprint     TEXT NOT NULL,
  analyzer_version     TEXT NOT NULL,
  modules_json         TEXT NOT NULL DEFAULT '[]',
  module_edges_json    TEXT NOT NULL DEFAULT '[]',
  file_edges_json      TEXT NOT NULL DEFAULT '[]',
  builtin_imports_json TEXT NOT NULL DEFAULT '[]',
  coverage_gaps_json   TEXT NOT NULL DEFAULT '[]',
  file_cache_json      TEXT NOT NULL DEFAULT '{}',
  file_count           INTEGER NOT NULL DEFAULT 0,
  scan_duration_ms     INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL,
  UNIQUE (project_id, code_fingerprint, analyzer_version)
);
CREATE INDEX IF NOT EXISTS arch_snapshot_project_head_idx
  ON arch_snapshot(project_id, head_sha, created_at DESC);
CREATE INDEX IF NOT EXISTS arch_snapshot_checkout_idx
  ON arch_snapshot(project_id, checkout_id, created_at DESC);

CREATE TABLE IF NOT EXISTS item_arch_contract (
  item_id             TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  project_id          INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  mode                TEXT NOT NULL DEFAULT 'observe' CHECK (mode IN ('observe','enforce')),
  revision            INTEGER NOT NULL DEFAULT 1,
  base_branch         TEXT,
  base_commit_sha     TEXT,
  clauses_json        TEXT NOT NULL DEFAULT '[]',
  waivers_json        TEXT NOT NULL DEFAULT '[]',
  rejected_notes_json TEXT NOT NULL DEFAULT '[]',
  updated_by          TEXT NOT NULL DEFAULT 'human',
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (item_id, project_id)
);
CREATE INDEX IF NOT EXISTS item_arch_contract_item_idx
  ON item_arch_contract(item_id);
`;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 2,
    description: 'Add optional session_id column to knowledge_query',
    guard: { table: 'knowledge_query', column: 'session_id' },
    sql: `ALTER TABLE knowledge_query ADD COLUMN session_id TEXT;`,
  },
  {
    version: 2,
    description: 'Add optional session_id column to knowledge_read',
    guard: { table: 'knowledge_read', column: 'session_id' },
    sql: `ALTER TABLE knowledge_read ADD COLUMN session_id TEXT;`,
  },
  {
    version: 2,
    description: 'Create session_eval, latest_session_eval view, session_eval_review, and session_memory_eval',
    sql: SESSION_EVAL_V2_TABLES_SQL,
  },
  {
    version: 3,
    description: 'Create idempotent metric_event table for compaction, recall, stale_intercept, and history_query stats',
    sql: METRIC_EVENT_V3_TABLES_SQL,
  },
  {
    version: 4,
    description: 'Upgrade doc_chunk_fts to porter unicode61 and create doc_chunk_fts_trigram dual index',
    requiresTable: 'doc_chunk',
    sql: DOC_FTS_V4_TABLES_SQL,
  },
  {
    version: 5,
    description: 'Add propagation boundary column to rule for opt-in cross-repo contract propagation',
    guard: { table: 'rule', column: 'propagation' },
    sql: `ALTER TABLE rule ADD COLUMN propagation TEXT NOT NULL DEFAULT 'local' CHECK (propagation IN ('local','cross_repo'));`,
  },
  {
    version: 5,
    description: 'Create rule_propagation_status_idx index for fast cross-repo rule queries',
    requiresTable: 'rule',
    guardIndex: 'rule_propagation_status_idx',
    sql: `CREATE INDEX IF NOT EXISTS rule_propagation_status_idx ON rule(propagation, status, project_key);`,
  },
  {
    version: 5,
    description: 'Add optional triggers_json column to project_relation for intent-gated cross-repo routing',
    guard: { table: 'project_relation', column: 'triggers_json' },
    sql: `ALTER TABLE project_relation ADD COLUMN triggers_json TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    version: 5,
    description: 'Add is_cross_repo column to rule_evaluation for cross-repo Darwinian attribution protection',
    guard: { table: 'rule_evaluation', column: 'is_cross_repo' },
    sql: `ALTER TABLE rule_evaluation ADD COLUMN is_cross_repo INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 6,
    description: 'Create lightweight outbox_message and outbox_past_message tables for L0/L1/L2 interruption gating',
    sql: OUTBOX_V6_TABLES_SQL,
  },
  {
    version: 6,
    description: 'Add confirmed_decisions_json to item_plain_brief to separate settled decisions from explored options',
    requiresTable: 'item_plain_brief',
    guard: { table: 'item_plain_brief', column: 'confirmed_decisions_json' },
    sql: `ALTER TABLE item_plain_brief ADD COLUMN confirmed_decisions_json TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    version: 6,
    description: 'Add explored_options_json to item_plain_brief to separate explored hypotheses from settled decisions',
    requiresTable: 'item_plain_brief',
    guard: { table: 'item_plain_brief', column: 'explored_options_json' },
    sql: `ALTER TABLE item_plain_brief ADD COLUMN explored_options_json TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    version: 7,
    description: 'Add optional check_spec_json column to rule for deterministic architecture guardrails',
    guard: { table: 'rule', column: 'check_spec_json' },
    sql: `ALTER TABLE rule ADD COLUMN check_spec_json TEXT;`,
  },
  {
    version: 7,
    description: 'Create arch_snapshot and item_arch_contract tables for architecture memory and 4-state contract gating',
    sql: ARCH_V7_TABLES_SQL,
  },
];

/**
 * Isolated `history.db` schema for streaming local AI coding session transcripts & FTS5 search.
 */
export const HISTORY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS history_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS history_source_cursor (
  file_path       TEXT PRIMARY KEY,
  harness         TEXT NOT NULL,
  inode           TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  mtime_ms        INTEGER NOT NULL,
  byte_offset     INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'header_only'
                  CHECK (status IN ('header_only','partial','complete','failed')),
  session_id      TEXT,
  last_indexed_at TEXT NOT NULL,
  error           TEXT
);
CREATE INDEX IF NOT EXISTS history_cursor_status_idx ON history_source_cursor(status, mtime_ms DESC);

CREATE TABLE IF NOT EXISTS history_session (
  harness          TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  device_id        TEXT NOT NULL DEFAULT 'local',
  cwd              TEXT,
  project_key      TEXT,
  history_project  TEXT,
  git_branch       TEXT,
  title            TEXT NOT NULL DEFAULT '',
  model            TEXT,
  started_at       TEXT,
  updated_at       TEXT,
  message_count    INTEGER NOT NULL DEFAULT 0,
  command_count    INTEGER NOT NULL DEFAULT 0,
  word_count       INTEGER NOT NULL DEFAULT 0,
  is_review_replay INTEGER NOT NULL DEFAULT 0,
  file_path        TEXT,
  PRIMARY KEY (harness, session_id)
);
CREATE INDEX IF NOT EXISTS history_session_project_idx ON history_session(project_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS history_session_histproj_idx ON history_session(history_project, updated_at DESC);
CREATE INDEX IF NOT EXISTS history_session_updated_idx ON history_session(updated_at DESC);

CREATE TABLE IF NOT EXISTS history_message (
  id                 INTEGER PRIMARY KEY,
  harness            TEXT NOT NULL,
  session_id         TEXT NOT NULL,
  ordinal            INTEGER NOT NULL,
  role               TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('message','command','error_fix')),
  content_redacted   TEXT NOT NULL DEFAULT '',
  command_text       TEXT,
  exit_code          INTEGER,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  timestamp          TEXT,
  truncated          INTEGER NOT NULL DEFAULT 0,
  UNIQUE (harness, session_id, ordinal),
  FOREIGN KEY (harness, session_id) REFERENCES history_session(harness, session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS history_message_session_idx ON history_message(harness, session_id, ordinal ASC);
CREATE INDEX IF NOT EXISTS history_message_kind_idx ON history_message(kind, harness, session_id);

CREATE VIRTUAL TABLE IF NOT EXISTS history_message_fts USING fts5 (
  message_id UNINDEXED,
  harness UNINDEXED,
  session_id UNINDEXED,
  project_key UNINDEXED,
  title_tokens,
  body_tokens,
  command_tokens,
  tokenize = 'porter unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS history_message_fts_trigram USING fts5 (
  message_id UNINDEXED,
  harness UNINDEXED,
  session_id UNINDEXED,
  project_key UNINDEXED,
  title,
  body,
  command,
  tokenize = 'trigram'
);
`;

export const HISTORY_MIGRATIONS: readonly Migration[] = [
  {
    version: 2,
    description: 'Upgrade history_message_fts to porter unicode61 and create history_message_fts_trigram dual index',
    sql: `
      DROP TABLE IF EXISTS history_message_fts;
      CREATE VIRTUAL TABLE history_message_fts USING fts5 (
        message_id UNINDEXED,
        harness UNINDEXED,
        session_id UNINDEXED,
        project_key UNINDEXED,
        title_tokens,
        body_tokens,
        command_tokens,
        tokenize = 'porter unicode61'
      );
      DROP TABLE IF EXISTS history_message_fts_trigram;
      CREATE VIRTUAL TABLE history_message_fts_trigram USING fts5 (
        message_id UNINDEXED,
        harness UNINDEXED,
        session_id UNINDEXED,
        project_key UNINDEXED,
        title,
        body,
        command,
        tokenize = 'trigram'
      );
    `,
  },
];
