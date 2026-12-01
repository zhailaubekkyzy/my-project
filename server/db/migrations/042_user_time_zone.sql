-- SmartFlow Migration 042: часовой пояс человека по названию (решение владелицы 1 дек.).
--  - users.tz_name: пояс устройства по названию («America/New_York»), приходит с каждым запросом приложения;
--    по нему сдвиг считается на нужный момент — летнее/зимнее время учитывается само.
--    users.tz_offset_minutes остаётся: последний сдвиг (и для тех, чьё устройство названия не сообщило).
-- Works on SQLite and PostgreSQL.
ALTER TABLE users ADD COLUMN tz_name TEXT;
