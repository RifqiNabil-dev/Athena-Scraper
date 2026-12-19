import Database from 'better-sqlite3';
import type BetterSqlite3 from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ensureDataDirs, paths } from '../config/paths.js';
import * as schema from './schema.js';

ensureDataDirs();

export const sqlite: BetterSqlite3.Database = new Database(paths.dbFile);

sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');

export function initDatabase(): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS scrape_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      query_or_target TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      items_found INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS raw_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER REFERENCES scrape_jobs(id) ON DELETE SET NULL,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      rating_or_score REAL,
      posted_at TEXT,
      is_analyzed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(source, external_id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS raw_posts_source_external_id_unique
      ON raw_posts (source, external_id);
    CREATE INDEX IF NOT EXISTS idx_raw_posts_is_analyzed
      ON raw_posts (is_analyzed);
    CREATE INDEX IF NOT EXISTS idx_raw_posts_job_id
      ON raw_posts (job_id);

    CREATE TABLE IF NOT EXISTS pain_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      raw_post_id INTEGER NOT NULL REFERENCES raw_posts(id) ON DELETE CASCADE,
      problem_summary TEXT NOT NULL,
      category TEXT NOT NULL,
      urgency_score INTEGER NOT NULL DEFAULT 1,
      willingness_to_pay_signal TEXT NOT NULL DEFAULT 'none'
    );

    CREATE INDEX IF NOT EXISTS idx_pain_points_raw_post_id
      ON pain_points (raw_post_id);

    CREATE TABLE IF NOT EXISTS app_ideas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      target_user TEXT NOT NULL,
      problem_statement TEXT NOT NULL,
      proposed_solution TEXT NOT NULL,
      evidence_count INTEGER NOT NULL DEFAULT 0,
      avg_urgency REAL NOT NULL DEFAULT 0,
      source_post_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'new'
    );

    CREATE INDEX IF NOT EXISTS idx_app_ideas_status
      ON app_ideas (status);
  `);
}

initDatabase();

export const db = drizzle(sqlite, { schema });
export * from './schema.js';
