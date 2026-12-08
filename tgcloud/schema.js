import { table, integer, text, boolean, index, sql } from 'sdk/db';

export const users = table('users', {
  id:        integer('id').primaryKey({ autoIncrement: true }),
  tgId:      integer('tg_id').unique().notNull(),
  name:      text('name'),
  username:  text('username'),
  state:     text('state'), // idle | awaiting_room | admin_provider_* | admin_rate
  isAdmin:   boolean('is_admin').default(false),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
}, (t) => ({
  tgIdx: index('idx_users_tg').on(t.tgId),
}));

export const models = table('models', {
  id:         integer('id').primaryKey({ autoIncrement: true }),
  key:        text('key').unique().notNull(), // e.g. zhino
  nameFa:     text('name_fa').notNull(),
  messageIds: text('message_ids'), // JSON array of channel message ids
  prices:     text('prices'),      // JSON { set_8: 385, ... } in million Toman
  caption:    text('caption'),
  link:       text('link'),
  firstId:    integer('first_id').default(0),
  createdAt:  integer('created_at').default(sql`(unixepoch())`),
}, (t) => ({
  keyIdx: index('idx_models_key').on(t.key),
}));

export const settings = table('settings', {
  key:   text('key').primaryKey(),
  value: text('value'),
});

// AI image provider configs are stored as JSON in `settings`:
//   provider:<id>      -> { id, name, kind, baseUrl, model, apiKey, createdAt }
//   active_provider    -> <id>
//   exchange_rate      -> Toman per 1 USD (number as text, "0" = not set)
//   session:<tgId>     -> { modelKey, sofaFileIds[], roomFileId }
//   provider_draft:<tgId> -> admin's in-progress provider form (JSON)

export const renderJobs = table('render_jobs', {
  id:              integer('id').primaryKey({ autoIncrement: true }),
  userTgId:        integer('user_tg_id').notNull(),
  chatId:          integer('chat_id').notNull(),
  modelKey:        text('model_key').notNull(),
  modelName:       text('model_name'),
  sofaFileIds:     text('sofa_file_ids'), // JSON array of Telegram file_ids
  roomFileId:      text('room_file_id'),
  statusMessageId: integer('status_message_id'),
  status:          text('status').default('pending'), // pending | processing | done | failed
  attempts:        integer('attempts').default(0),
  error:           text('error'),
  createdAt:       integer('created_at').default(sql`(unixepoch())`),
  updatedAt:       integer('updated_at').default(sql`(unixepoch())`),
}, (t) => ({
  statusIdx: index('idx_jobs_status').on(t.status),
  userIdx:   index('idx_jobs_user').on(t.userTgId),
}));

export const requestLogs = table('request_logs', {
  id:        integer('id').primaryKey({ autoIncrement: true }),
  jobId:     integer('job_id'),
  userTgId:  integer('user_tg_id'),
  modelKey:  text('model_key'),
  ok:        boolean('ok').default(false),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});
