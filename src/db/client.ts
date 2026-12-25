import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir } from '../utils/paths.js';

export function openDatabase(sqlitePath: string): DatabaseSync {
  if (sqlitePath !== ':memory:') {
    ensureDir(path.dirname(sqlitePath));
  }
  const db = new DatabaseSync(sqlitePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS processed_events (
      event_key TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bot_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      chat_id TEXT NOT NULL,
      guest_open_id TEXT NOT NULL,
      guest_name TEXT,
      engine TEXT NOT NULL,
      engine_session_id TEXT,
      active_repo TEXT,
      active_pr_number INTEGER,
      active_pr_url TEXT,
      active_pr_title TEXT,
      last_reviewed_sha TEXT,
      worktree_path TEXT,
      pending_owner_notes TEXT NOT NULL DEFAULT '[]',
      last_turn_question TEXT,
      last_turn_answer TEXT,
      last_verification_summary TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_key_active
      ON sessions(session_key, is_active);

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      trigger_message_id TEXT,
      card_message_id TEXT,
      kind TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      result_text TEXT,
      error_text TEXT,
      github_review_payload TEXT,
      github_review_result TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_session
      ON tasks(session_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS escalations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      task_id TEXT,
      kind TEXT NOT NULL DEFAULT 'decision',
      guest_open_id TEXT NOT NULL,
      guest_name TEXT,
      guest_chat_id TEXT NOT NULL,
      guest_card_message_id TEXT,
      owner_chat_id TEXT,
      owner_brief_message_id TEXT UNIQUE,
      repo TEXT,
      pr_number INTEGER,
      pr_url TEXT,
      pr_title TEXT,
      topic_key TEXT,
      brief_json TEXT NOT NULL,
      owner_reply_text TEXT,
      status TEXT NOT NULL,
      remind_count INTEGER NOT NULL DEFAULT 0,
      last_reminded_at INTEGER,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE INDEX IF NOT EXISTS idx_escalations_owner_msg
      ON escalations(owner_brief_message_id);
    CREATE INDEX IF NOT EXISTS idx_escalations_status
      ON escalations(status, created_at ASC);

    CREATE TABLE IF NOT EXISTS escalation_owner_messages (
      message_id TEXT PRIMARY KEY,
      escalation_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (escalation_id) REFERENCES escalations(id)
    );

    CREATE TABLE IF NOT EXISTS brain_mutations (
      id TEXT PRIMARY KEY,
      target_file TEXT NOT NULL,
      rule_title TEXT NOT NULL,
      entry_markdown TEXT NOT NULL,
      source_ref TEXT,
      git_commit_sha TEXT,
      reverted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `);

  // Idempotent column migrations for existing SQLite databases
  const taskColumns = new Set(
    (
      db.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name?: string }>
    ).map((c) => String(c.name ?? ''))
  );
  if (!taskColumns.has('github_review_payload')) {
    db.exec(`ALTER TABLE tasks ADD COLUMN github_review_payload TEXT`);
  }
  if (!taskColumns.has('github_review_result')) {
    db.exec(`ALTER TABLE tasks ADD COLUMN github_review_result TEXT`);
  }

  const escalationColumns = new Set(
    (
      db.prepare(`PRAGMA table_info(escalations)`).all() as Array<{ name?: string }>
    ).map((c) => String(c.name ?? ''))
  );
  if (!escalationColumns.has('kind')) {
    db.exec(`ALTER TABLE escalations ADD COLUMN kind TEXT NOT NULL DEFAULT 'decision'`);
  }
  if (!escalationColumns.has('topic_key')) {
    db.exec(`ALTER TABLE escalations ADD COLUMN topic_key TEXT`);
  }

  return db;
}
