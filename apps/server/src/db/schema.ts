import { integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const scrapeJobs = sqliteTable('scrape_jobs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  source: text('source').notNull(),
  query_or_target: text('query_or_target').notNull(),
  status: text('status').notNull().default('pending'),
  items_found: integer('items_found').notNull().default(0),
  created_at: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  finished_at: text('finished_at'),
});

export const rawPosts = sqliteTable(
  'raw_posts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    job_id: integer('job_id').references(() => scrapeJobs.id, { onDelete: 'set null' }),
    source: text('source').notNull(),
    external_id: text('external_id').notNull(),
    url: text('url').notNull().default(''),
    content: text('content').notNull(),
    rating_or_score: real('rating_or_score'),
    posted_at: text('posted_at'),
    is_analyzed: integer('is_analyzed', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => ({
    sourceExternalIdUnique: uniqueIndex('raw_posts_source_external_id_unique').on(
      table.source,
      table.external_id
    ),
  })
);

export const painPoints = sqliteTable('pain_points', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  raw_post_id: integer('raw_post_id')
    .notNull()
    .references(() => rawPosts.id, { onDelete: 'cascade' }),
  problem_summary: text('problem_summary').notNull(),
  category: text('category').notNull(),
  urgency_score: integer('urgency_score').notNull().default(1),
  willingness_to_pay_signal: text('willingness_to_pay_signal').notNull().default('none'),
});

export const appIdeas = sqliteTable('app_ideas', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  target_user: text('target_user').notNull(),
  problem_statement: text('problem_statement').notNull(),
  proposed_solution: text('proposed_solution').notNull(),
  evidence_count: integer('evidence_count').notNull().default(0),
  avg_urgency: real('avg_urgency').notNull().default(0),
  source_post_ids_json: text('source_post_ids_json').notNull().default('[]'),
  status: text('status').notNull().default('new'),
});

export type ScrapeJob = typeof scrapeJobs.$inferSelect;
export type NewScrapeJob = typeof scrapeJobs.$inferInsert;
export type RawPost = typeof rawPosts.$inferSelect;
export type NewRawPost = typeof rawPosts.$inferInsert;
export type PainPoint = typeof painPoints.$inferSelect;
export type NewPainPoint = typeof painPoints.$inferInsert;
export type AppIdea = typeof appIdeas.$inferSelect;
export type NewAppIdea = typeof appIdeas.$inferInsert;
