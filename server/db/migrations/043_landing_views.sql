-- SmartFlow Migration 043: живой лендинг, шаг 4 (docs/LIVE-LANDING.md, раздел 8, цифры эксперта).
--  - landing_views: сколько раз открыли страницу продавца по дням — считаются и те, кто только читал (без пропуска
--    гостя запись в landing_progress не появляется). Люди бизнеса не считаются.
--    cta — сколько раз нажали кнопку блока «Запись».
-- Works on SQLite and PostgreSQL.
CREATE TABLE IF NOT EXISTS landing_views (
  project_id TEXT NOT NULL,
  day TEXT NOT NULL,              -- YYYY-MM-DD (UTC)
  opens INTEGER NOT NULL DEFAULT 0,
  cta INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, day)
);
-- postgres-only:begin
ALTER TABLE landing_views ENABLE ROW LEVEL SECURITY;
-- postgres-only:end
