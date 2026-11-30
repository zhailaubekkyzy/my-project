-- SmartFlow Migration 041: живой лендинг AI-продавца, шаг 1 — данные, гость без входа, перенос при входе
-- (ТЗ docs/LIVE-LANDING.md, решения владелицы 29–30 нояб.).
--  - landing_pages: лендинг продавца (один на продавца). blocks — JSON-список блоков; structure_from — кто задал
--    набор и число блоков: пусто — сам эксперт (свой продавец), 'template:<id>' — автор шаблона (маркетолог;
--    решение владелицы 30 нояб.: «количество блоков решает маркетолог»), эксперт тогда только заполняет блоки.
--  - landing_progress: до какого блока дошёл человек (цифры «Где уходят» и «остановился на»).
--  - conversations.landing_*: сообщение со страницы — к какому блоку, вопрос после блока или окошко «Под вас».
--  - users.is_guest / merged_into: гость без входа (один на устройство на все лендинги) и в какой аккаунт
--    его перенесли при входе.
-- Works on SQLite and PostgreSQL.

CREATE TABLE IF NOT EXISTS landing_pages (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'draft',
  blocks TEXT NOT NULL DEFAULT '[]',
  chips TEXT NOT NULL DEFAULT '[]',
  structure_from TEXT,
  published_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS landing_progress (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  max_block TEXT,
  max_index INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 1,
  first_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  last_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, user_id)
);

ALTER TABLE conversations ADD COLUMN landing_block TEXT;
ALTER TABLE conversations ADD COLUMN landing_kind TEXT;
ALTER TABLE conversations ADD COLUMN landing_window TEXT;

ALTER TABLE users ADD COLUMN is_guest INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN merged_into TEXT;

CREATE INDEX IF NOT EXISTS idx_users_guest ON users(is_guest, created_at);
CREATE INDEX IF NOT EXISTS idx_conv_landing ON conversations(client_id, landing_window);
CREATE INDEX IF NOT EXISTS idx_landing_progress_user ON landing_progress(user_id);

-- postgres-only:begin
ALTER TABLE landing_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE landing_progress ENABLE ROW LEVEL SECURITY;
-- postgres-only:end
