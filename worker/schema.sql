CREATE TABLE IF NOT EXISTS groups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT UNIQUE NOT NULL,
  invite_code TEXT UNIQUE NOT NULL,
  created_by  INTEGER NOT NULL,
  week_shift  INTEGER NOT NULL DEFAULT 0   -- 1 = поменять верхнюю/нижнюю местами
);

-- Один пользователь = одна группа
CREATE TABLE IF NOT EXISTS members (
  user_id  INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL,
  role      TEXT NOT NULL DEFAULT 'member',  -- member | leader | curator | starosta
  real_name TEXT                              -- Фамилия Имя (подписывают лидер/староста/куратор)
);
CREATE INDEX IF NOT EXISTS idx_members_group ON members(group_id);

CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY,           -- telegram id (= chat id в личке)
  first_name TEXT,
  username   TEXT,
  send_time  TEXT,                          -- HH:MM утренней рассылки
  last_sent  TEXT,                          -- дата последней рассылки YYYY-MM-DD
  evening_time TEXT,                        -- HH:MM вечерней рассылки «что завтра»
  last_evening TEXT,                        -- дата последней вечерней рассылки
  kb_set     INTEGER NOT NULL DEFAULT 0,    -- уже показали постоянную клавиатуру внизу
  state      TEXT,                          -- ожидание ввода: group_name | fix:<pending_id>
  blocked    INTEGER NOT NULL DEFAULT 0     -- пользователь заблокировал бота
);

CREATE TABLE IF NOT EXISTS schedule (
  group_id INTEGER NOT NULL,
  week     TEXT NOT NULL,                   -- upper | lower
  weekday  INTEGER NOT NULL,                -- 1=Пн … 7=Вс
  n        INTEGER NOT NULL,                -- номер пары
  subject  TEXT NOT NULL,
  PRIMARY KEY (group_id, week, weekday, n)
);

CREATE TABLE IF NOT EXISTS lesson_times (
  group_id INTEGER NOT NULL,
  n        INTEGER NOT NULL,
  start    TEXT,
  end      TEXT,
  PRIMARY KEY (group_id, n)
);

-- Замены по парам
CREATE TABLE IF NOT EXISTS replacements (
  group_id  INTEGER NOT NULL,
  day       TEXT NOT NULL,                  -- YYYY-MM-DD
  n         INTEGER NOT NULL,
  subject   TEXT,
  teacher   TEXT,
  room      TEXT,
  cancelled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, day, n)
);

-- Распознанные, но ещё не подтверждённые фото
CREATE TABLE IF NOT EXISTS pending (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  group_id   INTEGER NOT NULL,
  file_id    TEXT NOT NULL,
  result     TEXT NOT NULL,                 -- JSON распознавания
  day        TEXT,                          -- выбранная дата замен
  submitted  INTEGER NOT NULL DEFAULT 0,    -- 1 = отправлено старшим на проверку
  created_at INTEGER NOT NULL
);

-- Защита от повторной доставки апдейтов Telegram
CREATE TABLE IF NOT EXISTS updates (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL
);

-- Части альбома (2–3 фото одним сообщением), пока не пришли все
CREATE TABLE IF NOT EXISTS album_parts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  media_group_id TEXT NOT NULL,
  user_id        INTEGER NOT NULL,
  file_id        TEXT NOT NULL,
  media_type     TEXT NOT NULL,
  ts             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_album_group ON album_parts(media_group_id);

-- Исключённые из группы: не могут вернуться по ссылке, пока не разбанят
CREATE TABLE IF NOT EXISTS bans (
  group_id  INTEGER NOT NULL,
  user_id   INTEGER NOT NULL,
  name      TEXT,              -- как человек был подписан в момент исключения
  reason    TEXT,              -- «отчислился» и т.п.
  banned_by TEXT,              -- кто исключил
  ts        INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);

-- Последнее сообщение о заменах дня каждому участнику: правки в течение 15 минут
-- обновляют его, а не шлют новое
CREATE TABLE IF NOT EXISTS notify_msgs (
  group_id   INTEGER NOT NULL,
  day        TEXT NOT NULL,
  user_id    INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  ts         INTEGER NOT NULL,
  PRIMARY KEY (group_id, day, user_id)
);
