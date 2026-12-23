import { tg, send, edit, sendLong, answer, action, download, esc, kb } from './telegram.js';
import {
  DAYS, DIV, today, nowHM, addDays, fmt, weekType, weekName, otherWeek,
  buildDay, buildWeekday, changeLine, isoWeekday, effectiveDay, detectDate, bellsText,
} from './days.js';
import { recognize, parseReplacementText, VisionError } from './vision.js';

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const MAX_IMAGE = 5 * 1024 * 1024; // лимит API на одну картинку
const WEEK_LABEL = { upper: 'Верхняя неделя', lower: 'Нижняя неделя', both: 'Каждую неделю' };

// ═════════════════════ данные ═════════════════════

async function upsertUser(env, from) {
  await env.DB.prepare(
    `INSERT INTO users (id, first_name, username) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET first_name=excluded.first_name, username=excluded.username, blocked=0`
  ).bind(from.id, from.first_name || null, from.username || null).run();
  return env.DB.prepare('SELECT * FROM users WHERE id=?').bind(from.id).first();
}

const setState = (env, uid, state) =>
  env.DB.prepare('UPDATE users SET state=? WHERE id=?').bind(state, uid).run();

/** Группа пользователя: {id, name, invite_code, role} или null */
const getGroup = (env, uid) =>
  env.DB.prepare(
    `SELECT g.id, g.name, g.invite_code, g.week_shift, m.role FROM members m JOIN groups g ON g.id = m.group_id
     WHERE m.user_id=?`
  ).bind(uid).first();

async function getMembers(env, gid) {
  const { results } = await env.DB.prepare(
    `SELECT m.user_id, m.role, m.real_name, u.first_name, u.username FROM members m
     LEFT JOIN users u ON u.id = m.user_id WHERE m.group_id=?
     ORDER BY CASE m.role WHEN 'leader' THEN 0 WHEN 'curator' THEN 1 WHEN 'starosta' THEN 2 ELSE 3 END,
              m.real_name IS NULL, m.real_name COLLATE NOCASE`
  ).bind(gid).all();
  return results;
}

/** Ник в Telegram */
const shortName = (m) => (m.username ? '@' + m.username : m.first_name || String(m.user_id));
/** «Фамилия Имя (@ник)», если старшие подписали человека, иначе просто ник */
const displayName = (m) => (m.real_name ? `${m.real_name} (${shortName(m)})` : shortName(m));

/** Список участников; лидер, куратор и староста видят кнопки подписи */
async function showMembers(env, user, chatId, msgId = null) {
  const out = (t, m) => (msgId ? edit(env, chatId, msgId, t, m) : send(env, chatId, t, m));
  const g = await getGroup(env, user.id);
  if (!g) return;
  const ms = await getMembers(env, g.id);
  const unnamed = ms.filter((m) => !m.real_name).length;
  let text = `👥 <b>Участники «${esc(g.name)}»</b> (${ms.length})\n${DIV}\n` +
    ms.map((m) => `${ROLE_ICON[m.role] || '👤'} ` +
      (m.real_name ? `<b>${esc(m.real_name)}</b> · ${esc(shortName(m))}` : esc(shortName(m))) +
      (m.role !== 'member' && ROLE_NAME[m.role] ? ` <i>— ${ROLE_NAME[m.role].slice(2).trim().toLowerCase()}</i>` : '')
    ).join('\n');
  if (!isStaff(g)) return out(text, kb([[['◀️ Моя группа', 'group']]]));
  text += '\n\n👇 <i>Нажми на человека — подписать Фамилией и Именем или исключить из группы.</i>';
  if (unnamed) text += `\n✏️ <i>Без имени: ${unnamed}.</i>`;
  return out(text, kb([
    ...ms.slice(0, 40).map((m) => [[`${ROLE_ICON[m.role] || '👤'} ${m.real_name ? m.real_name : shortName(m)}`, `mem:${m.user_id}`]]),
    [['⛔ Заблокированные', 'bans'], ['◀️ Моя группа', 'group']],
  ]));
}

/** Кого может исключить: лидера — никто; куратора и старосту — только лидер; себя — нельзя */
const canKick = (g, actorId, m) =>
  isStaff(g) && m.user_id !== actorId && m.role !== 'leader' && (g.role === 'leader' || m.role === 'member');

const fmtTs = (env, ts) => fmt(new Date(ts + Number(env.TZ_OFFSET || 480) * 60000).toISOString().slice(0, 10));

async function showBans(env, user, chatId, msgId = null) {
  const g = await getGroup(env, user.id);
  if (!isStaff(g)) return;
  const { results } = await env.DB.prepare(
    'SELECT user_id, name, reason, banned_by, ts FROM bans WHERE group_id=? ORDER BY ts DESC LIMIT 40'
  ).bind(g.id).all();
  const back = [['👥 Участники', 'members'], ['◀️ Моя группа', 'group']];
  let text;
  let rows;
  if (!results.length) {
    text = '✅ <b>Заблокированных нет</b>\n\nИсключить человека можно в «👥 Участники» — нажми на него.';
    rows = [back];
  } else {
    text = `⛔ <b>Заблокированные</b> (${results.length})\n${DIV}\n\n` + results.map((b) =>
      `⛔ <b>${esc(b.name || b.user_id)}</b>\n` +
      `      📝 ${b.reason ? esc(b.reason) : '<i>без причины</i>'}\n` +
      `      📅 ${fmtTs(env, b.ts)}${b.banned_by ? ` · исключил(а): ${esc(b.banned_by)}` : ''}`
    ).join('\n\n') + '\n\n<i>Они не могут вернуться по ссылке, пока их не разбанить.</i>';
    rows = [...results.map((b) => [[`🔓 Разбанить ${b.name || b.user_id}`, `unban:${b.user_id}`]]), back];
  }
  return msgId ? edit(env, chatId, msgId, text, kb(rows)) : send(env, chatId, text, kb(rows));
}

function kickConfirm(m, reason) {
  return {
    text: `⚠️ <b>Точно исключить ${esc(displayName(m))}?</b>\n${DIV}\n` +
      `📝 Причина: ${reason ? `<i>${esc(reason)}</i>` : '<i>без причины</i>'}\n\n` +
      'Человек пропадёт из группы, перестанет получать расписание и замены ' +
      'и <b>не сможет вернуться по ссылке</b>, пока его не разбанят в «⛔ Заблокированные».',
    markup: kb([[['✅ Да, исключить', `kick_do:${m.user_id}`], ['❌ Отмена', 'kick_cancel']]]),
  };
}

function randomCode() {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_');
}

async function botUsername(env) {
  const me = await tg(env, 'getMe');
  return me.ok ? me.result.username : '';
}

async function inviteLink(env, code) {
  return `https://t.me/${await botUsername(env)}?start=invite_${code}`;
}

// ═════════════════════ клавиатуры ═════════════════════

const mondayOf = (d) => addDays(d, 1 - isoWeekday(d));
const dm = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
/** «23–28.11» — понедельник–суббота недели со сдвигом offset от текущей */
function weekRange(env, offset) {
  const mon = addDays(mondayOf(today(env)), 7 * offset);
  const sat = addDays(mon, 5);
  return mon.slice(5, 7) === sat.slice(5, 7) ? `${mon.slice(8, 10)}–${dm(sat)}` : `${dm(mon)}–${dm(sat)}`;
}

const mainKb = (env) => kb([
  [['📅 Сегодня', 'today'], ['📆 Завтра', 'tomorrow']],
  [['📋 Эта неделя', 'wk:0'], [env ? `🗓 Следующая (${weekRange(env, 1)})` : '🗓 Следующая неделя', 'wk:1']],
  [['🔔 Звонки и перерывы', 'bells']],
  [['⏰ Рассылка', 'time'], ['👥 Моя группа', 'group']],
  [['⚠️ Замены', 'repl_guide']],
]);

// Постоянная клавиатура внизу экрана (всегда под рукой, не уезжает вверх)
const BTN_TODAY = '📅 Сегодня';
const BTN_TOMORROW = '📆 Завтра';
const BTN_REPL = '⚠️ Замены';
const BTN_MENU = '☰ Меню';
const replyKb = () => ({
  reply_markup: {
    keyboard: [[{ text: BTN_TODAY }, { text: BTN_TOMORROW }], [{ text: BTN_REPL }, { text: BTN_MENU }]],
    resize_keyboard: true,
    is_persistent: true,
  },
});

/** Один раз показываем пользователю нижнюю клавиатуру */
async function ensureReplyKb(env, user, chatId) {
  if (user.kb_set) return;
  if (!(await getGroup(env, user.id))) return;
  await env.DB.prepare('UPDATE users SET kb_set=1 WHERE id=?').bind(user.id).run();
  user.kb_set = 1;
  await send(env, chatId, '⌨️ Внизу экрана теперь всегда есть кнопки: <b>Сегодня · Завтра · Замены · Меню</b>.', replyKb());
}

// ═════════════════════ роли ═════════════════════

const ROLE_NAME = { leader: '👑 Лидер', curator: '🎓 Куратор', starosta: '⭐ Староста', member: '👤 Участник' };
const ROLE_ICON = { leader: '👑', curator: '🎓', starosta: '⭐', member: '👤' };
/** Лидер, куратор и староста: загружают основное расписание, удаляют замены, меняют неделю */
const isStaff = (g) => ['leader', 'curator', 'starosta'].includes(g?.role);

const REPL_GUIDE =
  `⚠️ <b>Как скинуть замены</b>\n${DIV}\n\n` +
  'Скинуть замены может <b>любой</b> из группы. Я сам пойму, что поменялось, и разошлю всем 👌\n' +
  '<i>Замены от обычных участников сначала быстро проверяет лидер, куратор или староста.</i>\n\n' +
  '📸 <b>Фото</b>\n' +
  'Сфоткай лист замен и отправь мне. Даже если там все группы — я найду нашу.\n' +
  'Замены на нескольких листах — отправь <b>2–3 фото одним сообщением</b> (альбомом) ' +
  'или по одному через кнопку <b>➕ Ещё фото</b>.\n\n' +
  '✏️ <b>Текстом</b> — просто напиши мне, что поменялось:\n' +
  '<code>Замена 3 пары кабинет на 22-213</code>\n' +
  '<code>в среду 2 пара снята</code>\n' +
  '<code>в субботу вместо физры 4 парой История, Михалева, 41</code>\n' +
  '<code>завтра 1 и 2 пару поменяли местами</code>\n' +
  '<i>Я спрошу «Это замены?» — жми «Да». Чтобы без вопроса, начни с</i> <code>/r</code>.\n\n' +
  'Дату («завтра», «в среду», «18.11») пойму сам. Без даты — запишу на завтра.\n\n' +
  '✅ <b>Дальше</b>\n' +
  '1. Покажу, что понял\n' +
  '2. Всё верно — жми <b>✅ Сохранить</b>\n' +
  '3. Ошибся — <b>✏️ Исправить</b> и напиши словами, что не так\n' +
  '4. Одногруппники получат обновлённое расписание. ' +
  'Если замены поправят ещё раз в течение 15 минут — я обновлю то же сообщение, а не пришлю новое.';
const backKb = () => kb([[['◀️ Меню', 'menu']]]);
const noGroupKb = () => kb([
  [['❓ Как попасть в свою группу', 'join_prompt']],
  [['➕ Создать новую группу (для старост)', 'create_group']],
]);
const NO_GROUP_TEXT =
  '👥 <b>Ты пока не в группе.</b>\n\n' +
  'Попроси у старосты или одногруппников <b>ссылку-приглашение</b> и открой её — сразу окажешься в своей группе.\n\n' +
  '🔑 Если у тебя есть <b>код</b> группы — просто пришли его сюда.';

/** Дни недели с датами; ⚠️ — на этот день есть замены, 📍 — сегодня */
async function weekKb(env, g, offset) {
  const mon = addDays(mondayOf(today(env)), 7 * offset);
  const sat = addDays(mon, 5);
  const { results } = await env.DB.prepare(
    'SELECT DISTINCT day FROM replacements WHERE group_id=? AND day BETWEEN ? AND ?'
  ).bind(g.id, mon, sat).all();
  const withRepl = new Set(results.map((r) => r.day));
  const td = today(env);
  const days = [0, 1, 2, 3, 4, 5].map((i) => {
    const d = addDays(mon, i);
    const mark = withRepl.has(d) ? ' ⚠️' : d === td ? ' 📍' : '';
    return [`${DAYS[i + 1].slice(0, 2)} ${d.slice(8, 10)}${mark}`, `dd:${d}:${offset}`];
  });
  const other = offset === 0 ? ['🗓 Следующая неделя ▶️', 'wk:1'] : ['◀️ Эта неделя', 'wk:0'];
  return kb([days.slice(0, 3), days.slice(3), [other], [['☰ Меню', 'menu']]]);
}

async function weekText(env, g, offset) {
  const mon = addDays(mondayOf(today(env)), 7 * offset);
  const w = weekType(mon, g.week_shift || 0);
  return `📋 <b>${offset === 0 ? 'Эта неделя' : 'Следующая неделя'}</b> · ${weekRange(env, offset)}\n` +
    `🗓 ${weekName(w)} неделя\n\nВыбери день 👇\n<i>⚠️ — есть замены, 📍 — сегодня</i>`;
}

// ── время рассылки кнопками ──
const MORNING = ['06:30', '07:00', '07:30', '08:00'];
const EVENING = ['19:00', '20:00', '21:00', '22:00'];
const hmLabel = (t) => t.replace(/^0/, '');

function timeText(user) {
  return `⏰ <b>Рассылка</b>\n${DIV}\n\n` +
    `☀️ <b>Утром</b> — расписание на сегодня с заменами: <b>${user.send_time ? hmLabel(user.send_time) : 'выкл'}</b>\n` +
    `🌙 <b>Вечером</b> — что завтра, чтобы знать, во сколько вставать: <b>${user.evening_time ? hmLabel(user.evening_time) : 'выкл'}</b>\n\n` +
    'Выбери время 👇';
}

function timeKb(user) {
  const row = (list, kind, cur) => list.map((t) => [(t === cur ? '✅ ' : '') + hmLabel(t), `t:${kind}:${t.replace(':', '')}`]);
  return kb([
    [['☀️ Утром:', 'noop']],
    row(MORNING, 'm', user.send_time),
    [['✏️ Своё время', 't:m:custom'], ['🔕 Выкл', 't:m:off']],
    [['🌙 Вечером, что завтра:', 'noop']],
    row(EVENING, 'e', user.evening_time),
    [['✏️ Своё время', 't:e:custom'], ['🔕 Выкл', 't:e:off']],
    [['◀️ Меню', 'menu']],
  ]);
}

/** Сохраняет время рассылки; если сегодня оно уже прошло — первая рассылка будет завтра */
async function setSendTime(env, uid, kind, t) {
  const passed = t && t <= nowHM(env) ? today(env) : null;
  if (kind === 'e') await env.DB.prepare('UPDATE users SET evening_time=?, last_evening=? WHERE id=?').bind(t, passed, uid).run();
  else await env.DB.prepare('UPDATE users SET send_time=?, last_sent=? WHERE id=?').bind(t, passed, uid).run();
}

function groupKb(role) {
  const rows = [[['🔗 Ссылка-приглашение', 'invite']], [['👥 Участники', 'members']]];
  if (isStaff({ role })) {
    rows.push([['📢 Объявление группе', 'ann']]);
    rows.push([['⛔ Заблокированные', 'bans']]);
    rows.push([['📸 Как загрузить расписание', 'upload_hint']]);
    rows.push([['🔁 Поменять верхнюю/нижнюю', 'week_flip']]);
  }
  if (role === 'leader') {
    rows.push([['🎓 Куратор и староста', 'roles']]);
    rows.push([['🔄 Обновить ссылку', 'regen']]);
    rows.push([['👑 Передать роль лидера', 'transfer']]);
  }
  rows.push([['🚪 Выйти из группы', 'leave']], [['◀️ Меню', 'menu']]);
  return kb(rows);
}

// ═════════════════════ экраны ═════════════════════

async function menuText(env, user) {
  const g = await getGroup(env, user.id);
  const w = weekType(today(env), g?.week_shift || 0);
  return (
    `👋 <b>Бот расписания</b>\n\n` +
    `🗓 Сейчас: <b>${weekName(w)} неделя</b>\n` +
    (g ? `👥 Группа: <b>${esc(g.name)}</b>\n` : '👥 Группа: <i>не выбрана</i>\n') +
    `${DIV}\n` +
    (user.send_time ? `☀️ Утром в <b>${hmLabel(user.send_time)}</b> пришлю расписание\n` : '') +
    (user.evening_time ? `🌙 Вечером в <b>${hmLabel(user.evening_time)}</b> — что завтра\n` : '') +
    (!user.send_time && !user.evening_time ? '⏰ Рассылка выключена — включи в «⏰ Рассылка»' : '')
  ).trim();
}

async function showMenu(env, user, chatId, msgId = null) {
  const text = await menuText(env, user);
  if (msgId) return edit(env, chatId, msgId, text, mainKb(env));
  return send(env, chatId, text, mainKb(env));
}

async function requireGroup(env, uid, chatId) {
  const g = await getGroup(env, uid);
  if (!g) await send(env, chatId, NO_GROUP_TEXT, noGroupKb());
  return g;
}

// ═════════════════════ группы ═════════════════════

async function createGroup(env, user, chatId, name) {
  name = name.trim();
  if (name.length < 2 || name.length > 30) return send(env, chatId, '⚠️ Название: от 2 до 30 символов. Попробуй ещё раз.');
  if (await getGroup(env, user.id)) {
    await setState(env, user.id, null);
    return send(env, chatId, '⚠️ Ты уже в группе. Сначала выйди из неё.');
  }
  const code = randomCode();
  try {
    const r = await env.DB.prepare('INSERT INTO groups (name, invite_code, created_by) VALUES (?, ?, ?)')
      .bind(name, code, user.id).run();
    await env.DB.prepare('INSERT OR REPLACE INTO members (user_id, group_id, role) VALUES (?, ?, ?)')
      .bind(user.id, r.meta.last_row_id, 'leader').run();
  } catch (e) {
    return send(env, chatId, `❌ Группа <b>${esc(name)}</b> уже существует. Попроси у лидера ссылку-приглашение.`);
  }
  await setState(env, user.id, null);
  await send(env, chatId,
    `🎉 <b>Группа «${esc(name)}» создана!</b> Ты — 👑 лидер.\n\n` +
    `🔗 Ссылка для одногруппников:\n${await inviteLink(env, code)}\n\n` +
    `📸 Теперь просто пришли мне <b>фото расписания</b>, а потом — фото замен, когда они появятся.`,
    mainKb(env));
}

async function joinGroup(env, user, chatId, code) {
  const g = await env.DB.prepare('SELECT id, name FROM groups WHERE invite_code=?').bind(code.trim()).first();
  if (!g) return send(env, chatId, '❌ <b>Неверный код приглашения.</b>');
  const ban = await env.DB.prepare('SELECT reason FROM bans WHERE group_id=? AND user_id=?').bind(g.id, user.id).first();
  if (ban) {
    return send(env, chatId, `⛔ Ты исключён из группы <b>«${esc(g.name)}»</b>` +
      (ban.reason ? `\nПричина: <i>${esc(ban.reason)}</i>` : '') +
      '\n\nЕсли это ошибка — напиши старосте или куратору, они могут тебя разблокировать.');
  }
  const cur = await getGroup(env, user.id);
  if (cur) {
    if (cur.id === g.id) return send(env, chatId, `ℹ️ Ты уже в группе <b>${esc(g.name)}</b>.`, mainKb(env));
    return send(env, chatId, `⚠️ Ты в группе <b>${esc(cur.name)}</b>. Выйди из неё, чтобы вступить в <b>${esc(g.name)}</b>.`);
  }
  await env.DB.prepare('INSERT INTO members (user_id, group_id, role) VALUES (?, ?, ?)').bind(user.id, g.id, 'member').run();
  const cnt = (await env.DB.prepare('SELECT COUNT(*) c FROM members WHERE group_id=?').bind(g.id).first()).c;
  await env.DB.prepare('UPDATE users SET kb_set=1, state=NULL WHERE id=?').bind(user.id).run();
  await send(env, chatId,
    `✅ <b>Ты в группе «${esc(g.name)}»!</b>\n👥 Участников: ${cnt}\n\n` +
    '⌨️ Внизу экрана всегда есть кнопки: <b>Сегодня · Завтра · Замены · Меню</b>.', replyKb());
  // сразу спрашиваем, во сколько присылать — иначе половина людей этот шаг пропустит
  const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(user.id).first();
  await send(env, chatId, '⏰ <b>Во сколько присылать расписание?</b>\n\n' + timeText(fresh).split('\n\n').slice(1).join('\n\n'), timeKb(fresh));
}

/** Код или ссылка-приглашение, присланные просто текстом */
function extractInviteCode(text) {
  const m = text.match(/start=invite_([A-Za-z0-9_-]{4,16})/) || text.match(/^\/?(?:join\s+)?([A-Za-z0-9_-]{6,12})$/);
  return m ? m[1] : null;
}

async function deleteGroup(env, gid) {
  await env.DB.batch(['members', 'schedule', 'lesson_times', 'replacements', 'pending', 'bans'].map((t) =>
    env.DB.prepare(`DELETE FROM ${t} WHERE group_id=?`).bind(gid)
  ).concat([env.DB.prepare('DELETE FROM groups WHERE id=?').bind(gid)]));
}

// ═════════════════════ замены (просмотр) ═════════════════════

async function showReplacements(env, user, chatId, msgId) {
  const g = await requireGroup(env, user.id, chatId);
  if (!g) return;
  const { results } = await env.DB.prepare(
    'SELECT day, n, subject, teacher, room, cancelled FROM replacements WHERE group_id=? AND day>=? ORDER BY day, n'
  ).bind(g.id, today(env)).all();
  const isLeader = isStaff(g);
  const back = [['📸 Как скинуть замены', 'repl_guide'], ['☰ Меню', 'menu']];
  const out = (t, m) => (msgId ? edit(env, chatId, msgId, t, m) : send(env, chatId, t, m));
  if (!results.length) {
    return out('✅ <b>Замен нет</b>\n\n📸 Появились замены — пришли их фото или напиши <code>/r</code> и текст.', kb([back]));
  }
  const byDay = {};
  for (const r of results) (byDay[r.day] ||= []).push({ ...r, cancelled: !!r.cancelled });
  let text = `⚠️ <b>Замены — ${esc(g.name)}</b>\n${DIV}\n`;
  for (const [d, list] of Object.entries(byDay)) {
    text += `\n📅 <b>${fmt(d)}</b>\n` + list.map(changeLine).join('\n') + '\n';
  }
  const rows = isLeader ? Object.keys(byDay).map((d) => [[`✏️ Изменить замены ${fmt(d)}`, `rday:${d}`]]) : [];
  rows.push(back);
  return out(text, kb(rows));
}

/** Замены одного дня: удалить отдельную пару или весь день (для старших) */
async function showReplDay(env, user, chatId, msgId, day) {
  const g = await getGroup(env, user.id);
  if (!isStaff(g)) return;
  const { results } = await env.DB.prepare(
    'SELECT n, subject, teacher, room, cancelled FROM replacements WHERE group_id=? AND day=? ORDER BY n'
  ).bind(g.id, day).all();
  if (!results.length) return showReplacements(env, user, chatId, msgId);
  const list = results.map((r) => ({ ...r, cancelled: !!r.cancelled }));
  return edit(env, chatId, msgId,
    `✏️ <b>Замены на ${fmt(day)}</b> (${DAYS[isoWeekday(day)]})\n${DIV}\n\n` + list.map(changeLine).join('\n') +
    '\n\nНажми на пару, чтобы убрать только её замену — вернётся обычное расписание.',
    kb([
      ...list.map((c) => [[`🗑 ${c.n} пара`, `rdel:${day}:${c.n}`]]),
      [['🗑 Убрать все замены дня', `repl_del:${day}`]],
      [['◀️ Все замены', 'repl']],
    ]));
}

// ═════════════════════ проверка замен от обычных участников ═════════════════════

/** Записывает замены черновика в расписание, возвращает дату */
async function applyReplacements(env, gid, p) {
  const r = JSON.parse(p.result);
  const day = p.file_id === TEXT_MARK ? r.date : p.day;
  const changes = p.file_id === TEXT_MARK ? r.changes : r.replacements.changes;
  const ins = (c) => env.DB.prepare(
    'INSERT OR REPLACE INTO replacements (group_id, day, n, subject, teacher, room, cancelled) VALUES (?,?,?,?,?,?,?)'
  ).bind(gid, day, c.n, c.subject, c.teacher, c.room, c.cancelled ? 1 : 0);
  const stmts = [];
  // фото листа замен — это полный список на день, заменяем; текст — добавляем к уже внесённому
  if (p.file_id !== TEXT_MARK) stmts.push(env.DB.prepare('DELETE FROM replacements WHERE group_id=? AND day=?').bind(gid, day));
  stmts.push(...changes.map(ins), env.DB.prepare('DELETE FROM pending WHERE id=?').bind(p.id));
  await env.DB.batch(stmts);
  return day;
}

function pendingSummary(env, p) {
  const r = JSON.parse(p.result);
  if (p.file_id === TEXT_MARK) return textPreview(env, 0, r).text.replace(/\n\nВсё верно\?$/, '') + `\n\n💬 <i>${esc(r.text)}</i>`;
  return previewText(r, p.day);
}

async function memberName(env, uid) {
  const u = await env.DB.prepare(
    'SELECT u.id user_id, u.first_name, u.username, m.real_name FROM users u LEFT JOIN members m ON m.user_id=u.id WHERE u.id=?'
  ).bind(uid).first();
  return u ? displayName(u) : String(uid);
}

/** Участник нажал «Сохранить» — отправляем старшим на проверку */
async function submitForApproval(env, user, chatId, msgId, p, g) {
  await env.DB.prepare('UPDATE pending SET submitted=1 WHERE id=?').bind(p.id).run();
  const who = await memberName(env, user.id);
  const staff = (await getMembers(env, g.id)).filter((m) => isStaff(m) && m.user_id !== user.id);
  const summary = pendingSummary(env, p);
  let delivered = 0;
  for (const s of staff) {
    const res = await send(env, s.user_id,
      `📬 <b>Замены на проверку</b>\n👤 От: ${esc(who)}\n${DIV}\n\n${summary}`,
      kb([[['✅ Одобрить и разослать', `ap_ok:${p.id}`]], [['❌ Отклонить', `ap_no:${p.id}`]]]));
    if (res.ok) delivered++;
  }
  return edit(env, chatId, msgId,
    '📨 <b>Отправил на проверку</b> лидеру, куратору и старосте.\n' +
    'Как только кто-то одобрит — разошлю всей группе и напишу тебе.' +
    (delivered ? '' : '\n\n⚠️ <i>Не смог достучаться ни до кого из старших — напомни им открыть бота.</i>'), mainKb(env));
}

async function onApproval(env, cq, user, chatId, msgId, ok, pid) {
  const p = await env.DB.prepare('SELECT * FROM pending WHERE id=?').bind(pid).first();
  if (!p || !p.submitted) {
    await answer(env, cq.id, 'Эти замены уже обработал кто-то другой', true);
    return edit(env, chatId, msgId, 'ℹ️ Эти замены уже обработаны.');
  }
  const g = await getGroup(env, user.id);
  if (!isStaff(g) || g.id !== p.group_id) return answer(env, cq.id, '❌ Нет доступа', true);
  const me = await memberName(env, user.id);
  const r = JSON.parse(p.result);
  const day = p.file_id === TEXT_MARK ? r.date : p.day;
  if (!ok) {
    await env.DB.prepare('DELETE FROM pending WHERE id=?').bind(pid).run();
    await answer(env, cq.id, 'Отклонено');
    await send(env, p.user_id, `❌ ${esc(me)} отклонил(а) твои замены на ${fmt(day)}.`);
    return edit(env, chatId, msgId, `❌ Замены на ${fmt(day)} отклонены.`);
  }
  await answer(env, cq.id, 'Сохраняю и рассылаю…');
  await applyReplacements(env, g.id, p);
  const author = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(p.user_id).first();
  const sent = await notifyGroup(env, g, day, author || { id: p.user_id });
  await send(env, p.user_id, `✅ ${esc(me)} одобрил(а) твои замены на ${fmt(day)} — разослал всей группе.`);
  return edit(env, chatId, msgId, `✅ <b>Одобрено.</b> Замены на ${fmt(day)} сохранены.\n📨 Разослал: ${sent}`);
}

// ═════════════════════ фото → распознавание ═════════════════════

function normalize(r) {
  const int = (x) => (Number.isInteger(x) ? x : parseInt(x, 10));
  const s = (x) => String(x ?? '').trim();
  const okN = (n) => Number.isInteger(n) && n >= 0 && n <= 12;
  r.warnings = Array.isArray(r.warnings) ? r.warnings.map(s).filter(Boolean) : [];
  const sch = r.schedule || {};
  sch.weeks = (sch.weeks || [])
    .filter((w) => ['upper', 'lower', 'both'].includes(w.week))
    .map((w) => ({
      week: w.week,
      days: (w.days || []).map((d) => ({
        day: int(d.day),
        lessons: (d.lessons || []).map((l) => ({ n: int(l.n), subject: s(l.subject), teacher: s(l.teacher), room: s(l.room) }))
          .filter((l) => okN(l.n) && l.subject),
      })).filter((d) => d.day >= 1 && d.day <= 7 && d.lessons.length),
    }));
  sch.times = (sch.times || []).map((t) => ({ n: int(t.n), start: s(t.start), end: s(t.end) }))
    .filter((t) => okN(t.n) && /^\d{1,2}:\d{2}$/.test(t.start) && /^\d{1,2}:\d{2}$/.test(t.end));
  // Звонки должны идти по порядку и не пересекаться — иначе ИИ их выдумал, выбрасываем
  const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  sch.times.sort((a, b) => a.n - b.n);
  const sane = sch.times.every((t, i) => mins(t.start) < mins(t.end) &&
    (i === 0 || mins(t.start) >= mins(sch.times[i - 1].end)));
  if (!sane) sch.times = [];
  r.schedule = sch;
  const rep = r.replacements || {};
  rep.date = /^\d{4}-\d{2}-\d{2}$/.test(rep.date || '') ? rep.date : '';
  rep.found = !!rep.found;
  rep.changes = (rep.changes || []).map((c) => ({
    n: int(c.n), subject: s(c.subject), teacher: s(c.teacher), room: s(c.room), cancelled: !!c.cancelled,
  })).filter((c) => okN(c.n) && (c.cancelled || c.subject));
  r.replacements = rep;
  if (!['schedule', 'replacements'].includes(r.kind)) r.kind = 'other';
  return r;
}

function previewText(r, day) {
  const warn = r.warnings.length ? '\n\n⚠️ <b>Плохо видно:</b>\n' + r.warnings.map((w) => '• ' + esc(w)).join('\n') : '';
  if (r.kind === 'schedule') {
    const total = r.schedule.weeks.reduce((a, w) => a + w.days.reduce((b, d) => b + d.lessons.length, 0), 0);
    let t = `📅 <b>Распознал расписание</b> (${total} пар)\n${DIV}\n`;
    for (const w of r.schedule.weeks) {
      t += `\n🗓 <b>${WEEK_LABEL[w.week]}</b>\n`;
      for (const d of [...w.days].sort((a, b) => a.day - b.day)) {
        t += `\n<u>${DAYS[d.day]}</u>\n` +
          [...d.lessons].sort((a, b) => a.n - b.n).map((l) => changeLine({ ...l, cancelled: false })).join('\n') + '\n';
      }
    }
    if (r.schedule.times.length) {
      t += '\n🕐 <b>Звонки:</b> ' + r.schedule.times.sort((a, b) => a.n - b.n)
        .map((x) => `${x.n}) ${esc(x.start)}–${esc(x.end)}`).join(', ');
    }
    return t + warn + '\n\nВсё верно?';
  }
  if (r.kind === 'replacements') {
    if (!r.replacements.found) {
      return '🤷 На фото не нашёл замен для твоей группы.\nЕсли она там есть — нажми ✏️ Исправить и подскажи, как она записана.' + warn;
    }
    let t = `⚠️ <b>Распознал замены</b>\n📅 Дата: <b>${day ? fmt(day) : '❓ не нашёл'}</b>\n${DIV}\n\n`;
    t += r.replacements.changes.length
      ? [...r.replacements.changes].sort((a, b) => a.n - b.n).map(changeLine).join('\n')
      : '<i>Изменений по парам нет</i>';
    if (!day) t += '\n\n👇 Выбери дату';
    return t + warn;
  }
  return '🤔 Не похоже на расписание или замены. Пришли фото почётче.' + warn;
}

function previewKb(env, pid, r, day) {
  const rows = [];
  if (r.kind === 'replacements' && r.replacements.found) {
    const t = today(env);
    rows.push([['Сегодня', t], ['Завтра', addDays(t, 1)], ['Послезавтра', addDays(t, 2)]]
      .map(([l, d]) => [(d === day ? '✅ ' : '') + l, `ph_date:${pid}:${d}`]));
  }
  const canSave = (r.kind === 'schedule' && r.schedule.weeks.length) ||
    (r.kind === 'replacements' && r.replacements.found && day);
  const last = [];
  if (canSave) last.push(['✅ Сохранить', `ph_save:${pid}`]);
  last.push(['✏️ Исправить', `ph_fix:${pid}`], ['❌ Отмена', `ph_cancel:${pid}`]);
  rows.push(last);
  // Замены бывают на 2–3 листах (куратор скидывает на все группы)
  if (r.kind === 'replacements') rows.push([['➕ Ещё фото замен', `ph_more:${pid}`]]);
  return kb(rows);
}

/** Склеивает результаты распознавания нескольких фото в один */
function mergeResults(list) {
  const reps = list.filter((r) => r.kind === 'replacements');
  if (reps.length) {
    const found = reps.filter((r) => r.replacements.found);
    const byN = new Map();
    for (const r of found) for (const c of r.replacements.changes) byN.set(c.n, c);
    const date = (found.find((r) => r.replacements.date) || reps.find((r) => r.replacements.date))?.replacements.date || '';
    return {
      kind: 'replacements',
      schedule: { weeks: [], times: [] },
      replacements: { date, found: found.length > 0, changes: [...byN.values()].sort((a, b) => a.n - b.n) },
      warnings: [...new Set((found.length ? found : reps).flatMap((r) => r.warnings))],
    };
  }
  const count = (r) => r.schedule.weeks.reduce((a, w) => a + w.days.reduce((b, d) => b + d.lessons.length, 0), 0);
  const sch = list.filter((r) => r.kind === 'schedule');
  if (sch.length) return sch.reduce((best, r) => (count(r) > count(best) ? r : best));
  return list[0];
}

const filesToStr = (files) => files.map((f) => f.join('|')).join(';');
const strToFiles = (s) => s.split(';').map((x) => x.split('|'));

async function showPreview(env, chatId, statusMsgId, pid, r, day) {
  const text = previewText(r, day);
  const markup = previewKb(env, pid, r, day);
  if (text.length < 3900) return edit(env, chatId, statusMsgId, text, markup);
  await tg(env, 'deleteMessage', { chat_id: chatId, message_id: statusMsgId });
  return sendLong(env, chatId, text, markup);
}

/**
 * Распознаёт одно или несколько фото (каждое отдельно, параллельно) и склеивает результат.
 * files: [[file_id, media_type], ...]
 * opts: pending — черновик; correction — текст «что исправить»;
 *       addTo — добавить новые фото к черновику pending; expect='schedule' — ждём основное расписание.
 */
async function runRecognition(env, chatId, g, files, opts = {}) {
  const { pending = null, correction = null, addTo = false, expect = null } = opts;
  const n = files.length;
  const status = await send(env, chatId,
    n > 1 ? `🔍 Распознаю ${n} фото… обычно это 10–40 секунд` : '🔍 Распознаю фото… обычно это 10–40 секунд');
  const sid = status.result?.message_id;
  await action(env, chatId);
  let r;
  try {
    const prev = pending ? JSON.parse(pending.result) : null;
    const results = await Promise.all(files.map(async ([fileId, mediaType]) => {
      const img = await download(env, fileId);
      if (!img) throw new VisionError('Не смог скачать фото из Telegram');
      return normalize(await recognize(env, img, mediaType, g.name, today(env),
        correction ? prev : null, correction));
    }));
    r = mergeResults(addTo && prev ? [prev, ...results] : results);
  } catch (e) {
    console.error('recognition', e?.stack || e);
    const msg = e instanceof VisionError ? e.message : 'Не получилось распознать. Попробуй ещё раз.';
    return edit(env, chatId, sid, `❌ ${esc(msg)}`);
  }
  if (expect === 'schedule' && r.kind !== 'schedule') {
    return edit(env, chatId, sid, '🤔 Это не похоже на основное расписание. Пришли фото таблицы целиком или /menu, чтобы выйти.');
  }
  if (r.kind === 'schedule' && !isStaff(g)) {
    return edit(env, chatId, sid,
      '📅 Это похоже на <b>основное расписание</b> — его загружает лидер, куратор или староста.\n\n' +
      '⚠️ А <b>замены</b> можешь кидать ты: фото листа замен или текстом через <code>/r</code>.');
  }
  if (expect === 'schedule') await setState(env, chatId, null);
  const day = r.kind === 'replacements' ? r.replacements.date || (pending?.day ?? null) : null;
  const allFiles = addTo && pending ? [...strToFiles(pending.file_id), ...files] : (pending && !addTo ? strToFiles(pending.file_id) : files);
  let pid;
  if (pending) {
    pid = pending.id;
    await env.DB.prepare('UPDATE pending SET result=?, day=?, file_id=? WHERE id=?')
      .bind(JSON.stringify(r), day, filesToStr(allFiles), pid).run();
  } else {
    const ins = await env.DB.prepare(
      'INSERT INTO pending (user_id, group_id, file_id, result, day, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(chatId, g.id, filesToStr(allFiles), JSON.stringify(r), day, Date.now()).run();
    pid = ins.meta.last_row_id;
  }
  return showPreview(env, chatId, sid, pid, r, day);
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** Что делать с фото, исходя из состояния пользователя */
async function photoOpts(env, user) {
  if (user.state === 'load_schedule') return { expect: 'schedule' };
  if (user.state?.startsWith('more:')) {
    const p = await getPending(env, Number(user.state.slice(5)), user.id);
    await setState(env, user.id, null);
    if (p && p.file_id !== TEXT_MARK) return { pending: p, addTo: true };
  }
  if (user.state) await setState(env, user.id, null);
  return {};
}

async function onImage(env, user, msg, ctx) {
  const chatId = msg.chat.id;
  const g = await requireGroup(env, user.id, chatId);
  if (!g) return;
  let fileId, mediaType, size;
  if (msg.photo) {
    const p = msg.photo[msg.photo.length - 1]; // самое большое разрешение
    [fileId, mediaType, size] = [p.file_id, 'image/jpeg', p.file_size || 0];
  } else {
    const d = msg.document;
    [fileId, mediaType, size] = [d.file_id, d.mime_type, d.file_size || 0];
    if (!IMAGE_TYPES.includes(mediaType)) return send(env, chatId, '⚠️ Этот формат не подходит. Пришли JPG/PNG или просто фото.');
  }
  if (size > MAX_IMAGE) return send(env, chatId, '⚠️ Файл больше 5 МБ. Отправь его как фото (не файлом) — Telegram сожмёт.');

  // Альбом (2–3 фото одним сообщением): Telegram присылает каждое фото отдельным апдейтом.
  // Складываем части, отвечаем сразу, а через пару секунд последняя часть распознаёт всё вместе.
  if (msg.media_group_id && ctx) {
    const ins = await env.DB.prepare(
      'INSERT INTO album_parts (media_group_id, user_id, file_id, media_type, ts) VALUES (?, ?, ?, ?, ?)'
    ).bind(msg.media_group_id, user.id, fileId, mediaType, Date.now()).run();
    const myId = ins.meta.last_row_id;
    ctx.waitUntil((async () => {
      await sleep(3500);
      const last = await env.DB.prepare('SELECT MAX(id) id FROM album_parts WHERE media_group_id=?')
        .bind(msg.media_group_id).first();
      if (last?.id !== myId) return; // распознаёт последняя часть альбома
      const { results } = await env.DB.prepare(
        'SELECT file_id, media_type FROM album_parts WHERE media_group_id=? ORDER BY id LIMIT 5'
      ).bind(msg.media_group_id).all();
      await env.DB.prepare('DELETE FROM album_parts WHERE media_group_id=?').bind(msg.media_group_id).run();
      const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(user.id).first();
      await runRecognition(env, chatId, g, results.map((x) => [x.file_id, x.media_type]), await photoOpts(env, fresh));
    })().catch((e) => console.error('album', e?.stack || e)));
    return;
  }

  return runRecognition(env, chatId, g, [[fileId, mediaType]], await photoOpts(env, user));
}

async function getPending(env, pid, uid) {
  return env.DB.prepare('SELECT * FROM pending WHERE id=? AND user_id=?').bind(pid, uid).first();
}

async function savePending(env, user, chatId, msgId, p) {
  const g = await getGroup(env, user.id);
  if (!g || g.id !== p.group_id) return send(env, chatId, '❌ Нет доступа');
  const r = JSON.parse(p.result);
  if (r.kind === 'schedule' && !isStaff(g)) return send(env, chatId, '❌ Основное расписание загружает лидер, куратор или староста');
  if (r.kind !== 'schedule' && !isStaff(g)) return submitForApproval(env, user, chatId, msgId, p, g);

  if (r.kind === 'schedule') {
    const stmts = [env.DB.prepare('DELETE FROM schedule WHERE group_id=?').bind(g.id)];
    let count = 0;
    for (const w of r.schedule.weeks) {
      for (const wk of w.week === 'both' ? ['upper', 'lower'] : [w.week]) {
        for (const d of w.days) {
          for (const l of d.lessons) {
            const extra = [l.teacher, l.room ? `ауд. ${l.room}` : ''].filter(Boolean).join(', ');
            stmts.push(env.DB.prepare('INSERT OR REPLACE INTO schedule (group_id, week, weekday, n, subject) VALUES (?,?,?,?,?)')
              .bind(g.id, wk, d.day, l.n, l.subject + (extra ? ` (${extra})` : '')));
            count++;
          }
        }
      }
    }
    if (r.schedule.times.length) {
      stmts.push(env.DB.prepare('DELETE FROM lesson_times WHERE group_id=?').bind(g.id));
      for (const t of r.schedule.times) {
        stmts.push(env.DB.prepare('INSERT INTO lesson_times (group_id, n, start, end) VALUES (?,?,?,?)').bind(g.id, t.n, t.start, t.end));
      }
    }
    stmts.push(env.DB.prepare('DELETE FROM pending WHERE id=?').bind(p.id));
    await env.DB.batch(stmts);
    await edit(env, chatId, msgId, `✅ <b>Расписание сохранено</b> для <b>${esc(g.name)}</b> (${count} записей).`, mainKb(env));
    return;
  }

  // замены (от старших — сразу)
  const day = await applyReplacements(env, g.id, p);
  const sent = await notifyGroup(env, g, day, user);
  await edit(env, chatId, msgId, `✅ <b>Замены на ${fmt(day)} сохранены.</b>\n📨 Отправил одногруппникам: ${sent}`, mainKb(env));
}

/** Рассылает группе обновлённый день, возвращает, скольким дошло */
async function notifyGroup(env, g, day, author) {
  let text = await buildDay(env, g, day, `Замены на ${fmt(day)}`);
  if (!text) return 0;
  const me = await env.DB.prepare('SELECT real_name FROM members WHERE user_id=?').bind(author.id).first();
  text += `\n\n✍️ <i>Добавил(а): ${esc(displayName({ ...author, user_id: author.id, real_name: me?.real_name }))}</i>`;

  // Если о заменах этого дня уже писали меньше 15 минут назад — обновляем то сообщение, а не шлём новое
  const WINDOW = 15 * 60000;
  const { results: prevRows } = await env.DB.prepare(
    'SELECT user_id, message_id, ts FROM notify_msgs WHERE group_id=? AND day=?'
  ).bind(g.id, day).all();
  const prev = Object.fromEntries(prevRows.map((r) => [r.user_id, r]));
  const updated = `${text}\n🔄 <i>обновлено в ${hmLabel(nowHM(env))}</i>`;

  let sent = 0;
  const saves = [];
  const members = (await getMembers(env, g.id)).filter((m) => m.user_id !== author.id).slice(0, 40);
  for (const m of members) {
    const p = prev[m.user_id];
    if (p && Date.now() - p.ts < WINDOW) {
      const res = await edit(env, m.user_id, p.message_id, updated);
      if (res.ok || /not modified/.test(res.description || '')) { sent++; continue; }
    }
    const res = await send(env, m.user_id, text);
    if (res.ok) {
      sent++;
      saves.push(env.DB.prepare('INSERT OR REPLACE INTO notify_msgs (group_id, day, user_id, message_id, ts) VALUES (?,?,?,?,?)')
        .bind(g.id, day, m.user_id, res.result.message_id, Date.now()));
    }
  }
  if (saves.length) await env.DB.batch(saves);
  return sent;
}

// ═════════════════════ замены текстом (/r) ═════════════════════

const TEXT_MARK = 'text'; // pending.file_id для замен, присланных текстом

/** Дата по умолчанию — завтра (воскресенье пропускаем) */
function defaultReplDate(env) {
  const d = addDays(today(env), 1);
  return isoWeekday(d) === 7 ? addDays(d, 1) : d;
}

const REPL_EXAMPLES =
  '<i>Замена 3 пары кабинет на 22-213</i>\n' +
  '<i>Завтра 2 пара снята</i>\n' +
  '<i>В среду вместо истории 4 парой Численные методы, Клейменов, 44</i>';

function textPreview(env, pid, r) {
  const fix = ['✏️ Исправить', `ph_fix:${pid}`];
  const cancel = ['❌ Отмена', `ph_cancel:${pid}`];
  if (!r.understood || !r.changes.length) {
    return {
      text: '🤔 Не нашёл в сообщении замен.\n\nНапиши, например:\n' + REPL_EXAMPLES,
      markup: kb([[fix, cancel]]),
    };
  }
  let t = `⚠️ <b>Замены на ${fmt(r.date)}</b> (${DAYS[isoWeekday(r.date)]})\n${DIV}\n\n`;
  t += [...r.changes].sort((a, b) => a.n - b.n).map((c) => {
    const was = r.before[c.n];
    return changeLine(c) + (was ? `\n    <i>было: ${esc(was)}</i>` : '');
  }).join('\n');
  if (r.warnings.length) t += '\n\n⚠️ ' + r.warnings.map(esc).join('\n⚠️ ');
  t += '\n\nВсё верно?';
  const td = today(env);
  const dates = [['Сегодня', td], ['Завтра', addDays(td, 1)], ['Послезавтра', addDays(td, 2)]]
    .map(([l, d]) => [(d === r.date ? '✅ ' : '') + l, `ph_date:${pid}:${d}`]);
  return { text: t, markup: kb([dates, [['✅ Сохранить', `ph_save:${pid}`], fix, cancel]]) };
}

/**
 * ИИ разбирает текст замен с учётом расписания.
 * opts: pending — перезапуск того же черновика; forcedDate — дата выбрана кнопкой; msgId — какое сообщение обновить.
 */
async function runTextRepl(env, chatId, g, userId, message, opts = {}) {
  const status = '🤔 Разбираю замены…';
  let sid = opts.msgId;
  if (sid) await edit(env, chatId, sid, status);
  else sid = (await send(env, chatId, status)).result?.message_id;
  await action(env, chatId);

  const td = today(env);
  // Дату определяем сами — ИИ получает расписание только на этот день (так он почти не ошибается)
  const date = opts.forcedDate || detectDate(message, td) || opts.defaultDate || defaultReplDate(env);
  const before = (await effectiveDay(env, g, date)).effective;

  let ai;
  try {
    ai = await parseReplacementText(env, message,
      [{ date, name: DAYS[isoWeekday(date)], lessons: before }], td, date);
  } catch (e) {
    console.error('text repl', e?.stack || e);
    const msg = e instanceof VisionError ? e.message : 'Не получилось разобрать, попробуй ещё раз.';
    return edit(env, chatId, sid, `❌ ${esc(msg)}`);
  }

  const s = (x) => String(x ?? '').trim();
  const changes = (ai.changes || []).map((c) => ({
    n: parseInt(c.n, 10), subject: s(c.subject), teacher: s(c.teacher), room: s(c.room), cancelled: !!c.cancelled,
  })).filter((c) => c.n >= 0 && c.n <= 12 && (c.cancelled || c.subject));
  const r = {
    kind: 'text', text: message, understood: !!ai.understood, date, changes, before,
    warnings: (ai.warnings || []).map(s).filter(Boolean),
  };

  let pid = opts.pending?.id;
  if (pid) {
    await env.DB.prepare('UPDATE pending SET result=?, day=? WHERE id=?').bind(JSON.stringify(r), date, pid).run();
  } else {
    pid = (await env.DB.prepare(
      'INSERT INTO pending (user_id, group_id, file_id, result, day, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(userId, g.id, TEXT_MARK, JSON.stringify(r), date, Date.now()).run()).meta.last_row_id;
  }
  const { text, markup } = textPreview(env, pid, r);
  return edit(env, chatId, sid, text, markup);
}

async function startTextRepl(env, user, chatId, message) {
  const g = await requireGroup(env, user.id, chatId);
  if (!g) return;
  if (!message) {
    await setState(env, user.id, 'repl_text');
    return send(env, chatId, '✏️ <b>Напиши замены своими словами</b>, например:\n' + REPL_EXAMPLES +
      '\n\nЕсли дату не укажешь — запишу на завтра.');
  }
  await setState(env, user.id, null);
  return runTextRepl(env, chatId, g, user.id, message);
}

async function saveTextRepl(env, user, chatId, msgId, p) {
  const g = await getGroup(env, user.id);
  if (!g || g.id !== p.group_id) return send(env, chatId, '❌ Нет доступа');
  if (!isStaff(g)) return submitForApproval(env, user, chatId, msgId, p, g);
  const r = JSON.parse(p.result);
  // Добавляем к уже внесённым заменам этого дня (не стираем их)
  await applyReplacements(env, g.id, p);
  const sent = await notifyGroup(env, g, r.date, user);
  await edit(env, chatId, msgId, `✅ <b>Замены на ${fmt(r.date)} сохранены.</b>\n📨 Отправил одногруппникам: ${sent}`, mainKb(env));
}

// ═════════════════════ входящие сообщения ═════════════════════

export async function handleUpdate(env, update, ctx = null) {
  // защита от повторной доставки (Telegram повторяет, если мы долго отвечаем)
  const dup = await env.DB.prepare('INSERT OR IGNORE INTO updates (id, ts) VALUES (?, ?)')
    .bind(update.update_id, Date.now()).run();
  if (!dup.meta.changes) return;

  if (update.callback_query) return onCallback(env, update.callback_query);
  const msg = update.message;
  if (!msg || msg.chat.type !== 'private' || !msg.from) return;
  const user = await upsertUser(env, msg.from);
  const chatId = msg.chat.id;

  if (msg.photo || (msg.document && (msg.document.mime_type || '').startsWith('image/'))) {
    return onImage(env, user, msg, ctx);
  }

  const text = (msg.text || '').trim();
  if (!text) return;

  // Кнопки постоянной клавиатуры внизу
  if ([BTN_TODAY, BTN_TOMORROW, BTN_REPL, BTN_MENU].includes(text)) {
    await setState(env, user.id, null);
    if (text === BTN_MENU) return showMenu(env, user, chatId);
    const g = await requireGroup(env, user.id, chatId);
    if (!g) return;
    if (text === BTN_REPL) return showReplacements(env, user, chatId, null);
    const isToday = text === BTN_TODAY;
    const day = isToday ? today(env) : addDays(today(env), 1);
    const body = await buildDay(env, g, day, isToday ? 'Расписание на сегодня' : 'Расписание на завтра', { live: true });
    return send(env, chatId, body || `📭 ${isToday ? 'Сегодня' : 'Завтра'} пар нет`,
      kb([[['📋 Неделя', 'wk:0'], ['🔔 Звонки', 'bells']]]));
  }
  await ensureReplyKb(env, user, chatId);

  if (text.startsWith('/')) {
    await setState(env, user.id, null);
    const [cmd, ...args] = text.split(/\s+/);
    const arg = args.join(' ');
    switch (cmd.split('@')[0]) {
      case '/r':
      case '/replacement':
      case '/zamena':
        // берём текст целиком, с переносами строк
        return startTextRepl(env, user, chatId, text.slice(cmd.length).trim());
      case '/start':
        if (arg.startsWith('invite_')) return joinGroup(env, user, chatId, arg.slice(7));
        if (!(await getGroup(env, user.id))) {
          return send(env, chatId,
            '👋 <b>Привет! Я бот расписания.</b>\n\n' +
            'Присылаю расписание с заменами утром и «что завтра» вечером, показываю звонки и неделю. ' +
            'Замены можно скинуть фото листа или текстом — остальное я сделаю сам.\n\n' + NO_GROUP_TEXT, noGroupKb());
        }
        await env.DB.prepare('UPDATE users SET kb_set=1 WHERE id=?').bind(user.id).run();
        await send(env, chatId, '⌨️ Кнопки внизу: <b>Сегодня · Завтра · Замены · Меню</b>', replyKb());
        return showMenu(env, user, chatId);
      case '/load_schedule':
      case '/load-schedule':
      case '/loadschedule': {
        const g = await requireGroup(env, user.id, chatId);
        if (!g) return;
        if (!isStaff(g)) {
          return send(env, chatId, '⚠️ Основное расписание загружает лидер, куратор или староста.\n' +
            'А замены можешь скинуть ты — фото листа или <code>/r</code> и текст.');
        }
        await setState(env, user.id, 'load_schedule');
        return send(env, chatId,
          `📅 <b>Загрузка основного расписания</b>\n${DIV}\n\n` +
          'Пришли <b>фото таблицы целиком</b> — можно обе недели (верхнюю и нижнюю) на одном листе.\n\n' +
          'Я покажу, что распознал, и ничего не сохраню, пока не нажмёшь ✅.\n' +
          '<i>Старое расписание группы заменится новым.</i>');
      }
      case '/announce': {
        const g = await requireGroup(env, user.id, chatId);
        if (!g) return;
        if (!isStaff(g)) return send(env, chatId, '⚠️ Объявления группе делают лидер, куратор и староста.');
        await setState(env, user.id, 'ann');
        return send(env, chatId, `📢 <b>Объявление группе</b>\n${DIV}\n\nНапиши текст одним сообщением — покажу предпросмотр и разошлю после подтверждения.`,
          kb([[['❌ Отмена', 'ann_cancel']]]));
      }
      case '/menu':
        return showMenu(env, user, chatId);
      case '/join':
        if (!arg) return send(env, chatId, 'ℹ️ Используй: <code>/join КОД</code>');
        return joinGroup(env, user, chatId, arg);
      case '/today': {
        const g = await requireGroup(env, user.id, chatId);
        if (!g) return;
        return send(env, chatId, (await buildDay(env, g, today(env), 'Расписание на сегодня', { live: true })) || '📭 Сегодня пар нет', backKb());
      }
      case '/tomorrow': {
        const g = await requireGroup(env, user.id, chatId);
        if (!g) return;
        return send(env, chatId, (await buildDay(env, g, addDays(today(env), 1), 'Расписание на завтра')) || '📭 Завтра пар нет', backKb());
      }
      default:
        return showMenu(env, user, chatId);
    }
  }

  if (user.state === 'group_name') return createGroup(env, user, chatId, text);

  if (user.state === 'repl_text') return startTextRepl(env, user, chatId, text);

  // ── объявление группе: текст → предпросмотр ──
  if (user.state === 'ann') {
    const g = await getGroup(env, user.id);
    if (!isStaff(g)) { await setState(env, user.id, null); return; }
    const body = text.slice(0, 1500);
    await setState(env, user.id, `annok:${body}`);
    const me = await memberName(env, user.id);
    return send(env, chatId,
      `👀 <b>Так увидят одногруппники:</b>\n${DIV}\n\n${annText(g, me, body)}`,
      kb([[['✅ Разослать всей группе', 'ann_send']], [['✏️ Написать заново', 'ann'], ['❌ Отмена', 'ann_cancel']]]));
  }

  if (user.state?.startsWith('kick:')) {
    const target = Number(user.state.slice(5));
    const g = await getGroup(env, user.id);
    const m = g && (await getMembers(env, g.id)).find((x) => x.user_id === target);
    if (!m || !canKick(g, user.id, m)) {
      await setState(env, user.id, null);
      return send(env, chatId, '❌ Этого человека уже нет в группе.');
    }
    const reason = text.replace(/\s+/g, ' ').trim().slice(0, 100);
    await setState(env, user.id, `kickok:${target}:${reason}`);
    const c = kickConfirm(m, reason);
    return send(env, chatId, c.text, c.markup);
  }

  if (user.state?.startsWith('rn:')) {
    const target = Number(user.state.slice(3));
    await setState(env, user.id, null);
    const g = await getGroup(env, user.id);
    if (!isStaff(g)) return;
    const name = text === '-' ? null : text.replace(/\s+/g, ' ').trim();
    if (name && (name.length < 2 || name.length > 60)) {
      await setState(env, user.id, `rn:${target}`);
      return send(env, chatId, '⚠️ От 2 до 60 символов. Например: <code>Иванов Иван</code>');
    }
    const res = await env.DB.prepare('UPDATE members SET real_name=? WHERE user_id=? AND group_id=?')
      .bind(name, target, g.id).run();
    if (!res.meta.changes) return send(env, chatId, '❌ Этот человек уже не в группе.');
    await send(env, chatId, name ? `✅ Подписал: <b>${esc(name)}</b>` : '✅ Подпись убрана');
    return showMembers(env, user, chatId);
  }

  if (user.state?.startsWith('fix:')) {
    const p = await getPending(env, Number(user.state.slice(4)), user.id);
    await setState(env, user.id, null);
    const g = await getGroup(env, user.id);
    if (!p || !g) return send(env, chatId, '⚠️ Черновик устарел, пришли замены заново.');
    if (p.file_id === TEXT_MARK) {
      const prev = JSON.parse(p.result);
      return runTextRepl(env, chatId, g, user.id, `${prev.text}\nУточнение: ${text}`,
        { pending: p, defaultDate: p.day });
    }
    return runRecognition(env, chatId, g, strToFiles(p.file_id), { pending: p, correction: text });
  }

  const tm = text.match(/^(\d{1,2})[:.](\d{2})$/);
  if (tm) {
    const kind = user.state === 'time_e' ? 'e' : 'm';
    await setState(env, user.id, null);
    const h = Number(tm[1]);
    const m = Number(tm[2]);
    if (h > 23 || m > 59) return send(env, chatId, '⚠️ Такого времени нет. Пример: <code>7:30</code>');
    const t = `${String(h).padStart(2, '0')}:${tm[2]}`;
    await setSendTime(env, user.id, kind, t);
    const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(user.id).first();
    return send(env, chatId, '✅ <b>Сохранил!</b>\n\n' + timeText(fresh).split('\n\n').slice(1, 2).join(''), timeKb(fresh));
  }

  if (['выкл', 'стоп', 'off'].includes(text.toLowerCase())) {
    await setSendTime(env, user.id, user.state === 'time_e' ? 'e' : 'm', null);
    await setState(env, user.id, null);
    return send(env, chatId, '🔕 Рассылка выключена.', mainKb(env));
  }

  // Не в группе и прислал код / ссылку-приглашение просто текстом
  if (!(await getGroup(env, user.id))) {
    const code = extractInviteCode(text);
    if (code && (await env.DB.prepare('SELECT 1 FROM groups WHERE invite_code=?').bind(code).first())) {
      return joinGroup(env, user, chatId, code);
    }
    return send(env, chatId, (code ? '❌ Такого кода нет. Проверь у старосты.\n\n' : '') + NO_GROUP_TEXT, noGroupKb());
  }

  // Похоже на замены, но без /r — не молчим, а переспрашиваем
  if (looksLikeReplacement(text)) {
    await setState(env, user.id, `mrepl:${text.slice(0, 1500)}`);
    return send(env, chatId,
      `🤔 <b>Это замены?</b>\n\n<i>${esc(text.slice(0, 300))}</i>\n\n` +
      'Если да — разберу и покажу, что поменялось, перед тем как сохранить.',
      kb([[['✅ Да, разобрать замены', 'mr_yes']], [['Нет, показать меню', 'mr_no']]]));
  }

  return showMenu(env, user, chatId);
}

/** «завтра 3 пара снята», «кабинет 213», «замена …» — похоже на замены */
function looksLikeReplacement(text) {
  const t = text.toLowerCase().replace(/ё/g, 'е');
  if (t.length < 5) return false;
  // \b в JS не работает с кириллицей — границы слова задаём явно
  return /(?<![а-я])пар[аыуе]?(?![а-я])|кабинет|(?<![а-я])каб(?![а-я])|(?<![а-я])ауд|снят|замен|отмен|не будет|вместо|перенес|поменял/.test(t);
}

function annText(g, author, body) {
  return `📢 <b>Объявление · ${esc(g.name)}</b>\n${DIV}\n\n${esc(body)}\n\n✍️ <i>${esc(author)}</i>`;
}

// ═════════════════════ кнопки ═════════════════════

async function onCallback(env, cq) {
  const user = await upsertUser(env, cq.from);
  const chatId = cq.message?.chat.id;
  const msgId = cq.message?.message_id;
  const data = cq.data || '';
  const [cmd, a, b] = data.split(':');
  if (!chatId) return answer(env, cq.id);

  // Фото-превью и проверку замен отвечаем отдельно (там бывают алерты)
  if (cmd.startsWith('ph_')) return onPhotoButton(env, cq, user, chatId, msgId, cmd, Number(a), b);
  if (cmd === 'ap_ok' || cmd === 'ap_no') return onApproval(env, cq, user, chatId, msgId, cmd === 'ap_ok', Number(a));
  await answer(env, cq.id);
  await ensureReplyKb(env, user, chatId);

  switch (cmd) {
    case 'noop':
      return;

    case 'menu':
      return showMenu(env, user, chatId, msgId);

    // ── неделя с датами и заменами ──
    case 'wk':
    case 'week': {
      const g = await requireGroup(env, user.id, chatId);
      if (!g) return;
      const offset = a === '1' || a === 'other' ? 1 : 0;
      return edit(env, chatId, msgId, await weekText(env, g, offset), await weekKb(env, g, offset));
    }

    case 'dd': {
      const g = await requireGroup(env, user.id, chatId);
      if (!g) return;
      const offset = Number(b) || 0;
      const body = await buildDay(env, g, a, `${DAYS[isoWeekday(a)]}, ${fmt(a)}`, { live: true });
      return edit(env, chatId, msgId, body || `📭 <b>${DAYS[isoWeekday(a)]}, ${fmt(a)}</b>\n\nПар нет`, await weekKb(env, g, offset));
    }

    // ── рассылка ──
    case 't': {
      if (b === 'custom') {
        await setState(env, user.id, a === 'e' ? 'time_e' : 'time_m');
        return edit(env, chatId, msgId,
          `✏️ Напиши время ${a === 'e' ? 'вечерней' : 'утренней'} рассылки, например <code>${a === 'e' ? '20:30' : '7:15'}</code>`,
          kb([[['◀️ Назад', 'time']]]));
      }
      const t = b === 'off' ? null : `${b.slice(0, 2)}:${b.slice(2)}`;
      await setSendTime(env, user.id, a, t);
      const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(user.id).first();
      return edit(env, chatId, msgId, timeText(fresh), timeKb(fresh));
    }

    // ── замены одного дня ──
    case 'rday':
      return showReplDay(env, user, chatId, msgId, a);

    case 'rdel': {
      const g = await getGroup(env, user.id);
      if (!isStaff(g)) return;
      await env.DB.prepare('DELETE FROM replacements WHERE group_id=? AND day=? AND n=?').bind(g.id, a, Number(b)).run();
      return showReplDay(env, user, chatId, msgId, a);
    }

    case 'nogroup':
      return edit(env, chatId, msgId, NO_GROUP_TEXT, noGroupKb());

    // ── «Это замены?» для текста без /r ──
    case 'mr_yes': {
      const st = user.state || '';
      if (!st.startsWith('mrepl:')) return edit(env, chatId, msgId, '⚠️ Уже неактуально — напиши замены ещё раз.');
      await setState(env, user.id, null);
      const g = await requireGroup(env, user.id, chatId);
      if (!g) return;
      return runTextRepl(env, chatId, g, user.id, st.slice(6), { msgId });
    }

    case 'mr_no':
      await setState(env, user.id, null);
      return showMenu(env, user, chatId, msgId);

    // ── объявление группе (лидер, куратор, староста) ──
    case 'ann': {
      const g = await getGroup(env, user.id);
      if (!isStaff(g)) return;
      await setState(env, user.id, 'ann');
      return edit(env, chatId, msgId,
        `📢 <b>Объявление группе</b>\n${DIV}\n\n` +
        'Напиши текст одним сообщением — я покажу, как он будет выглядеть, и разошлю всем после подтверждения.\n\n' +
        '<i>Например: «Завтра в 14:00 собрание в 213, явка обязательна»</i>',
        kb([[['❌ Отмена', 'ann_cancel']]]));
    }

    case 'ann_cancel':
      await setState(env, user.id, null);
      return edit(env, chatId, msgId, '↩️ Объявление отменено.', kb([[['◀️ Моя группа', 'group']]]));

    case 'ann_send': {
      const st = user.state || '';
      const g = await getGroup(env, user.id);
      if (!isStaff(g) || !st.startsWith('annok:')) {
        return edit(env, chatId, msgId, '⚠️ Уже неактуально — начни объявление заново.', kb([[['◀️ Моя группа', 'group']]]));
      }
      await setState(env, user.id, null); // сразу, чтобы двойное нажатие не разослало дважды
      const text = annText(g, await memberName(env, user.id), st.slice(6));
      let sent = 0;
      const members = (await getMembers(env, g.id)).filter((m) => m.user_id !== user.id).slice(0, 45);
      for (const m of members) if ((await send(env, m.user_id, text)).ok) sent++;
      return edit(env, chatId, msgId, `✅ <b>Объявление разослано.</b>\n📨 Получили: ${sent} из ${members.length}`,
        kb([[['◀️ Моя группа', 'group'], ['☰ Меню', 'menu']]]));
    }

    case 'create_group_ok':
      if (await getGroup(env, user.id)) return edit(env, chatId, msgId, '⚠️ Ты уже в группе. Сначала выйди из неё.', backKb());
      await setState(env, user.id, 'group_name');
      return edit(env, chatId, msgId, '✏️ <b>Напиши название группы</b> (2–30 символов), например <code>ИСП-24</code>');

    case 'today':
    case 'tomorrow': {
      const g = await requireGroup(env, user.id, chatId);
      if (!g) return;
      const day = cmd === 'today' ? today(env) : addDays(today(env), 1);
      const title = cmd === 'today' ? 'Расписание на сегодня' : 'Расписание на завтра';
      const text = await buildDay(env, g, day, title, { live: true });
      return edit(env, chatId, msgId, text || `📭 ${cmd === 'today' ? 'Сегодня' : 'Завтра'} пар нет`, backKb());
    }

    case 'd': { // старые кнопки «Пн/Вт…» без дат — открываем неделю с датами
      const g = await requireGroup(env, user.id, chatId);
      if (!g) return;
      return edit(env, chatId, msgId, await weekText(env, g, 0), await weekKb(env, g, 0));
    }

    case 'repl':
      return showReplacements(env, user, chatId, msgId);

    case 'repl_guide':
      return edit(env, chatId, msgId, REPL_GUIDE,
        kb([[['📋 Текущие замены', 'repl']], [['◀️ Меню', 'menu']]]));

    case 'bells': {
      const g = await requireGroup(env, user.id, chatId);
      if (!g) return;
      return edit(env, chatId, msgId, await bellsText(env, g), backKb());
    }

    case 'roles': {
      const g = await getGroup(env, user.id);
      if (g?.role !== 'leader') return;
      const others = (await getMembers(env, g.id)).filter((m) => m.user_id !== user.id);
      if (!others.length) {
        return edit(env, chatId, msgId,
          '👥 В группе пока никого нет. Пусть куратор и староста сначала зайдут по ссылке-приглашению.', groupKb(g.role));
      }
      return edit(env, chatId, msgId,
        `🎓 <b>Куратор и староста</b>\n${DIV}\n` +
        'Они могут загружать <b>основное расписание</b> (<code>/load_schedule</code>), удалять замены и переключать неделю.\n\n' +
        '1. Пусть зайдут в бота по ссылке-приглашению группы\n2. Выбери человека и назначь роль:',
        kb([...others.slice(0, 40).map((m) => [[`${ROLE_ICON[m.role] || '👤'} ${displayName(m)}`, `role_pick:${m.user_id}`]]),
          [['◀️ Назад', 'group']]]));
    }

    case 'role_pick': {
      const g = await getGroup(env, user.id);
      if (g?.role !== 'leader') return;
      const m = (await getMembers(env, g.id)).find((x) => x.user_id === Number(a));
      if (!m) return send(env, chatId, '❌ Этот человек уже не в группе.');
      return edit(env, chatId, msgId,
        `👤 <b>${esc(displayName(m))}</b>\nСейчас: ${ROLE_NAME[m.role] || ROLE_NAME.member}\n\nКакую роль дать?`,
        kb([[['🎓 Куратор', `role_set:${a}:curator`], ['⭐ Староста', `role_set:${a}:starosta`]],
          [['👤 Обычный участник', `role_set:${a}:member`]], [['◀️ Назад', 'roles']]]));
    }

    case 'role_set': {
      const g = await getGroup(env, user.id);
      if (g?.role !== 'leader' || !['curator', 'starosta', 'member'].includes(b)) return;
      const target = Number(a);
      const res = await env.DB.prepare(
        "UPDATE members SET role=? WHERE user_id=? AND group_id=? AND role != 'leader'"
      ).bind(b, target, g.id).run();
      if (!res.meta.changes) return send(env, chatId, '❌ Не получилось: человек не в группе или он лидер.');
      if (b !== 'member') {
        await send(env, target,
          `${ROLE_NAME[b]} — тебе выдали эту роль в группе <b>«${esc(g.name)}»</b>!\n\n` +
          '📅 Теперь ты можешь загружать основное расписание: <code>/load_schedule</code> и фото таблицы.\n' +
          '⚠️ Замены — просто фото листа (можно 2–3 фото альбомом) или <code>/r</code> и текст.');
      }
      return edit(env, chatId, msgId, `✅ Готово: теперь это ${ROLE_NAME[b]}.`, kb([[['◀️ К списку', 'roles']], [['🏠 Меню', 'menu']]]));
    }

    case 'repl_del': {
      const g = await getGroup(env, user.id);
      if (!isStaff(g)) return;
      await env.DB.prepare('DELETE FROM replacements WHERE group_id=? AND day=?').bind(g.id, a).run();
      return showReplacements(env, user, chatId, msgId);
    }

    case 'time':
      return edit(env, chatId, msgId, timeText(user), timeKb(user));

    case 'create_group':
      if (await getGroup(env, user.id)) return edit(env, chatId, msgId, '⚠️ Ты уже в группе. Сначала выйди из неё.', backKb());
      return edit(env, chatId, msgId,
        `➕ <b>Создать новую группу?</b>\n${DIV}\n\n` +
        'Создавай, только если <b>твоей группы ещё нет</b> в боте — обычно это делает староста.\n\n' +
        '⚠️ Если группа уже есть, а ты создашь новую, будешь в ней один и не увидишь ни расписания, ни замен. ' +
        'В этом случае попроси ссылку-приглашение у старосты или одногруппников.',
        kb([[['✅ Моей группы ещё нет — создать', 'create_group_ok']], [['◀️ Назад', 'nogroup']]]));

    case 'join_prompt':
      return edit(env, chatId, msgId,
        `🔑 <b>Как попасть в свою группу</b>\n${DIV}\n\n` +
        '1. Попроси у старосты или одногруппников <b>ссылку-приглашение</b> — она выглядит так:\n' +
        '<code>t.me/your_bot?start=invite_…</code>\n' +
        '2. Открой её — и ты сразу в группе.\n\n' +
        'Есть только <b>код</b>? Просто пришли его сюда сообщением.',
        kb([[['◀️ Назад', 'nogroup']]]));

    case 'group': {
      const g = await getGroup(env, user.id);
      if (!g) return edit(env, chatId, msgId, '👥 <b>Ты пока не в группе.</b>', noGroupKb());
      const cnt = (await env.DB.prepare('SELECT COUNT(*) c FROM members WHERE group_id=?').bind(g.id).first()).c;
      return edit(env, chatId, msgId,
        `👥 <b>Группа: ${esc(g.name)}</b>\n${DIV}\nРоль: ${ROLE_NAME[g.role] || ROLE_NAME.member}\nУчастников: <b>${cnt}</b>`,
        groupKb(g.role));
    }

    case 'invite': {
      const g = await getGroup(env, user.id);
      if (!g) return;
      return edit(env, chatId, msgId,
        `🔗 <b>Приглашение в «${esc(g.name)}»</b>\n\n${await inviteLink(env, g.invite_code)}\n\n` +
        `Или код: <code>${g.invite_code}</code> — его можно просто прислать боту.\n\n` +
        '<i>Перешли это сообщение одногруппникам.</i>', kb([[['◀️ Моя группа', 'group']]]));
    }

    case 'upload_hint':
      return edit(env, chatId, msgId,
        '📸 <b>Как загрузить</b>\n\n' +
        '• <b>Основное расписание</b> — <code>/load_schedule</code>, потом фото таблицы целиком (можно обе недели сразу).\n' +
        '• <b>Замены</b> — фото листа замен (можно 2–3 фото альбомом), даже если там все группы: я найду нашу.\n' +
        '• <b>Замены текстом</b> — <code>/r Замена 3 пары кабинет на 213</code>\n\n' +
        'Я покажу, что распознал. Нажми ✅ — и всё сохранится, а одногруппники получат замены сразу.\n' +
        'Если ошибся — жми ✏️ и напиши словами, что поправить.', kb([[['◀️ Моя группа', 'group']]]));

    case 'week_flip': {
      const g = await getGroup(env, user.id);
      if (!isStaff(g)) return;
      const shift = g.week_shift ? 0 : 1;
      await env.DB.prepare('UPDATE groups SET week_shift=? WHERE id=?').bind(shift, g.id).run();
      return edit(env, chatId, msgId,
        `🔁 Готово. Эта неделя теперь — <b>${weekName(weekType(today(env), shift))}</b>.
` +
        'Если опять не так — нажми кнопку ещё раз.', groupKb(g.role));
    }

    case 'regen': {
      const g = await getGroup(env, user.id);
      if (g?.role !== 'leader') return;
      const code = randomCode();
      await env.DB.prepare('UPDATE groups SET invite_code=? WHERE id=?').bind(code, g.id).run();
      return edit(env, chatId, msgId, `🔄 <b>Новая ссылка:</b>\n${await inviteLink(env, code)}\n\n<i>Старая больше не работает.</i>`,
        kb([[['◀️ Моя группа', 'group']]]));
    }

    case 'members':
      return showMembers(env, user, chatId, msgId);

    // ── карточка участника (для лидера, куратора, старосты) ──
    case 'mem': {
      const g = await getGroup(env, user.id);
      if (!isStaff(g)) return;
      const m = (await getMembers(env, g.id)).find((x) => x.user_id === Number(a));
      if (!m) return edit(env, chatId, msgId, '❌ Этот человек уже не в группе.', kb([[['👥 Участники', 'members']]]));
      const rows = [[['✏️ Подписать Фамилию и Имя', `rn:${a}`]]];
      if (canKick(g, user.id, m)) rows.push([['🚫 Исключить из группы', `kick:${a}`]]);
      rows.push([['◀️ Участники', 'members']]);
      return edit(env, chatId, msgId,
        `${ROLE_ICON[m.role] || '👤'} <b>${esc(m.real_name || shortName(m))}</b>\n${DIV}\n` +
        `Telegram: ${esc(shortName(m))}\nРоль: ${ROLE_NAME[m.role] || ROLE_NAME.member}\n` +
        `ФИО: ${m.real_name ? esc(m.real_name) : '<i>не подписан</i>'}`, kb(rows));
    }

    // ── исключение: причина → подтверждение → блок ──
    case 'kick': {
      const g = await getGroup(env, user.id);
      const m = g && (await getMembers(env, g.id)).find((x) => x.user_id === Number(a));
      if (!m || !canKick(g, user.id, m)) return send(env, chatId, '❌ Этого человека ты исключить не можешь.');
      await setState(env, user.id, `kick:${a}`);
      return edit(env, chatId, msgId,
        `🚫 <b>Исключить ${esc(displayName(m))}</b>\n${DIV}\n\n` +
        '📝 Напиши <b>причину</b> одним сообщением, например:\n' +
        '<code>отчислился</code>  ·  <code>перевёлся в другую группу</code>  ·  <code>не из нашей группы</code>',
        kb([[['Без причины', `kick_nr:${a}`]], [['❌ Отмена', 'kick_cancel']]]));
    }

    case 'kick_nr': {
      const g = await getGroup(env, user.id);
      const m = g && (await getMembers(env, g.id)).find((x) => x.user_id === Number(a));
      if (!m || !canKick(g, user.id, m)) return;
      await setState(env, user.id, `kickok:${a}:`);
      const c = kickConfirm(m, '');
      return edit(env, chatId, msgId, c.text, c.markup);
    }

    case 'kick_cancel':
      await setState(env, user.id, null);
      return edit(env, chatId, msgId, '↩️ Отменено, никого не исключил.', kb([[['👥 Участники', 'members']]]));

    case 'kick_do': {
      const st = user.state || '';
      const prefix = `kickok:${a}:`;
      if (!st.startsWith(prefix)) return edit(env, chatId, msgId, '⚠️ Подтверждение устарело, начни заново.', kb([[['👥 Участники', 'members']]]));
      const reason = st.slice(prefix.length);
      const g = await getGroup(env, user.id);
      const m = g && (await getMembers(env, g.id)).find((x) => x.user_id === Number(a));
      await setState(env, user.id, null);
      if (!m || !canKick(g, user.id, m)) return edit(env, chatId, msgId, '❌ Не получилось: человек уже не в группе или его нельзя исключить.');
      const me = await env.DB.prepare('SELECT real_name FROM members WHERE user_id=?').bind(user.id).first();
      const by = displayName({ ...user, user_id: user.id, real_name: me?.real_name });
      await env.DB.batch([
        env.DB.prepare('INSERT OR REPLACE INTO bans (group_id, user_id, name, reason, banned_by, ts) VALUES (?,?,?,?,?,?)')
          .bind(g.id, m.user_id, displayName(m), reason || null, by, Date.now()),
        env.DB.prepare('DELETE FROM members WHERE user_id=? AND group_id=?').bind(m.user_id, g.id),
        env.DB.prepare('DELETE FROM pending WHERE user_id=? AND group_id=?').bind(m.user_id, g.id),
      ]);
      await send(env, m.user_id, `🚫 Тебя исключили из группы <b>«${esc(g.name)}»</b>.` +
        (reason ? `\nПричина: <i>${esc(reason)}</i>` : ''));
      return edit(env, chatId, msgId,
        `🚫 <b>${esc(displayName(m))}</b> исключён(а) и заблокирован(а).` +
        (reason ? `\n📝 Причина: <i>${esc(reason)}</i>` : ''),
        kb([[['👥 Участники', 'members'], ['⛔ Заблокированные', 'bans']]]));
    }

    // ── заблокированные и разбан ──
    case 'bans':
      return showBans(env, user, chatId, msgId);

    case 'unban': {
      const g = await getGroup(env, user.id);
      if (!isStaff(g)) return;
      const b = await env.DB.prepare('SELECT name, reason FROM bans WHERE group_id=? AND user_id=?').bind(g.id, Number(a)).first();
      if (!b) return showBans(env, user, chatId, msgId);
      return edit(env, chatId, msgId,
        `🔓 <b>Разбанить ${esc(b.name || a)}?</b>\n` +
        (b.reason ? `Был(а) исключен(а): <i>${esc(b.reason)}</i>\n` : '') +
        '\nПосле этого человек сможет снова вступить по ссылке-приглашению.',
        kb([[['✅ Да, разбанить', `unban_do:${a}`], ['❌ Отмена', 'bans']]]));
    }

    case 'unban_do': {
      const g = await getGroup(env, user.id);
      if (!isStaff(g)) return;
      const res = await env.DB.prepare('DELETE FROM bans WHERE group_id=? AND user_id=?').bind(g.id, Number(a)).run();
      if (res.meta.changes) {
        await send(env, Number(a),
          `🔓 Тебя разблокировали в группе <b>«${esc(g.name)}»</b>.\nМожешь вернуться: ${await inviteLink(env, g.invite_code)}`);
      }
      return showBans(env, user, chatId, msgId);
    }

    case 'rn': {
      const g = await getGroup(env, user.id);
      if (!isStaff(g)) return;
      const m = (await getMembers(env, g.id)).find((x) => x.user_id === Number(a));
      if (!m) return send(env, chatId, '❌ Этот человек уже не в группе.');
      await setState(env, user.id, `rn:${a}`);
      return send(env, chatId,
        `✏️ Напиши <b>Фамилию и Имя</b> для ${esc(shortName(m))}` +
        (m.real_name ? `\nСейчас: <b>${esc(m.real_name)}</b>` : '') +
        '\n\nНапример: <code>Иванов Иван</code>\nЧтобы убрать подпись — отправь <code>-</code>');
    }

    case 'transfer': {
      const g = await getGroup(env, user.id);
      if (g?.role !== 'leader') return;
      const others = (await getMembers(env, g.id)).filter((m) => m.user_id !== user.id);
      if (!others.length) return edit(env, chatId, msgId, '👥 В группе больше никого нет.', kb([[['◀️ Моя группа', 'group']]]));
      return edit(env, chatId, msgId, '👑 <b>Кому передать роль лидера?</b>',
        kb([...others.slice(0, 40).map((m) => [[displayName(m), `transfer_to:${m.user_id}`]]), [['❌ Отмена', 'group']]]));
    }

    case 'transfer_to': {
      const g = await getGroup(env, user.id);
      const target = Number(a);
      if (g?.role !== 'leader') return;
      const t = await env.DB.prepare('SELECT user_id FROM members WHERE user_id=? AND group_id=?').bind(target, g.id).first();
      if (!t) return send(env, chatId, '❌ Этот человек уже не в группе.');
      await env.DB.batch([
        env.DB.prepare("UPDATE members SET role='member' WHERE user_id=?").bind(user.id),
        env.DB.prepare("UPDATE members SET role='leader' WHERE user_id=?").bind(target),
      ]);
      await send(env, target, `👑 Тебя назначили лидером группы <b>«${esc(g.name)}»</b>! Теперь ты загружаешь фото расписания и замен.`);
      return edit(env, chatId, msgId, '✅ Роль лидера передана.', backKb());
    }

    case 'leave': {
      const g = await getGroup(env, user.id);
      if (!g) return;
      return edit(env, chatId, msgId, `🚪 Точно выйти из группы <b>«${esc(g.name)}»</b>?`,
        kb([[['✅ Да, выйти', 'leave_do'], ['❌ Отмена', 'group']]]));
    }

    case 'leave_do': {
      const g = await getGroup(env, user.id);
      if (!g) return;
      const cnt = (await env.DB.prepare('SELECT COUNT(*) c FROM members WHERE group_id=?').bind(g.id).first()).c;
      if (g.role === 'leader' && cnt > 1) {
        return edit(env, chatId, msgId, '⚠️ Ты лидер, а в группе есть люди. Сначала передай роль лидера.', groupKb('leader'));
      }
      if (g.role === 'leader') {
        await deleteGroup(env, g.id);
        return edit(env, chatId, msgId, `🗑 Группа <b>«${esc(g.name)}»</b> удалена (ты был последним).`, noGroupKb());
      }
      await env.DB.prepare('DELETE FROM members WHERE user_id=?').bind(user.id).run();
      return edit(env, chatId, msgId, `✅ Ты вышел из группы <b>«${esc(g.name)}»</b>.`, noGroupKb());
    }
  }
}

async function onPhotoButton(env, cq, user, chatId, msgId, cmd, pid, extra) {
  const p = await getPending(env, pid, user.id);
  if (!p) return answer(env, cq.id, 'Это распознавание уже неактуально', true);
  if (p.submitted) return answer(env, cq.id, '📨 Эти замены уже на проверке у старших', true);
  const r = JSON.parse(p.result);

  // Замены текстом: смена даты = заново разобрать с расписанием этого дня
  if (p.file_id === TEXT_MARK) {
    if (cmd === 'ph_date') {
      await answer(env, cq.id);
      if (extra === r.date) return;
      const g = await getGroup(env, user.id);
      if (!g) return;
      return runTextRepl(env, chatId, g, user.id, r.text, { pending: p, forcedDate: extra, msgId });
    }
    if (cmd === 'ph_fix') {
      await setState(env, user.id, `fix:${pid}`);
      await answer(env, cq.id);
      return send(env, chatId, '✏️ <b>Напиши, что поправить.</b> Например:\n' +
        '<i>«не 3, а 4 пара»</i>\n<i>«это на четверг»</i>\n<i>«кабинет 213, а преподаватель тот же»</i>');
    }
    if (cmd === 'ph_save') {
      await answer(env, cq.id, 'Сохраняю…');
      return saveTextRepl(env, user, chatId, msgId, p);
    }
  }

  if (cmd === 'ph_more') {
    await setState(env, user.id, `more:${pid}`);
    await answer(env, cq.id);
    return send(env, chatId,
      '📸 <b>Пришли следующее фото листа замен.</b>\nЯ добавлю найденное к уже распознанному.\n\n' +
      '<i>Можно сразу 2–3 фото одним сообщением.</i>');
  }

  if (cmd === 'ph_date') {
    await env.DB.prepare('UPDATE pending SET day=? WHERE id=?').bind(extra, pid).run();
    await answer(env, cq.id);
    return edit(env, chatId, msgId, previewText(r, extra), previewKb(env, pid, r, extra));
  }
  if (cmd === 'ph_fix') {
    await setState(env, user.id, `fix:${pid}`);
    await answer(env, cq.id);
    return send(env, chatId,
      '✏️ <b>Напиши, что исправить.</b> Например:\n' +
      '<i>«во вторник 3 пара — Физра, а не Физика»</i>\n<i>«это замены на 12.11»</i>\n' +
      '<i>«моя группа в таблице записана как ИСП-24к»</i>');
  }
  if (cmd === 'ph_cancel') {
    await env.DB.prepare('DELETE FROM pending WHERE id=?').bind(pid).run();
    await answer(env, cq.id, 'Отменено');
    return edit(env, chatId, msgId, '❌ Отменено, ничего не сохранил.', backKb());
  }
  if (cmd === 'ph_save') {
    if (r.kind === 'replacements' && !p.day) return answer(env, cq.id, 'Сначала выбери дату', true);
    await answer(env, cq.id, 'Сохраняю…');
    return savePending(env, user, chatId, msgId, p);
  }
  return answer(env, cq.id);
}

// ═════════════════════ утренняя рассылка (cron) ═════════════════════

export async function runCron(env) {
  const day = today(env);
  const hm = nowHM(env);
  // за один запуск — не больше 15 человек (лимит подзапросов), остальные — через минуту
  const { results } = await env.DB.prepare(
    `SELECT u.id, g.id AS gid, g.name, g.week_shift FROM users u
     JOIN members m ON m.user_id = u.id JOIN groups g ON g.id = m.group_id
     WHERE u.blocked=0 AND u.send_time IS NOT NULL AND u.send_time <= ?
       AND (u.last_sent IS NULL OR u.last_sent < ?)
     LIMIT 15`
  ).bind(hm, day).all();

  const dayKb = kb([[['📋 Неделя', 'wk:0'], ['🔔 Звонки', 'bells']]]);
  for (const u of results) {
    await env.DB.prepare('UPDATE users SET last_sent=? WHERE id=?').bind(day, u.id).run();
    const text = await buildDay(env, { id: u.gid, name: u.name, week_shift: u.week_shift }, day, '☀️ Расписание на сегодня');
    if (!text) continue; // выходной
    const res = await send(env, u.id, text, dayKb);
    if (!res.ok && res.error_code === 403) {
      await env.DB.prepare('UPDATE users SET blocked=1 WHERE id=?').bind(u.id).run();
    }
  }

  // Вечерняя рассылка «что завтра» (по желанию)
  const tomorrow = addDays(day, 1);
  const { results: eve } = await env.DB.prepare(
    `SELECT u.id, g.id AS gid, g.name, g.week_shift FROM users u
     JOIN members m ON m.user_id = u.id JOIN groups g ON g.id = m.group_id
     WHERE u.blocked=0 AND u.evening_time IS NOT NULL AND u.evening_time <= ?
       AND (u.last_evening IS NULL OR u.last_evening < ?)
     LIMIT 15`
  ).bind(hm, day).all();
  for (const u of eve) {
    await env.DB.prepare('UPDATE users SET last_evening=? WHERE id=?').bind(day, u.id).run();
    const text = await buildDay(env, { id: u.gid, name: u.name, week_shift: u.week_shift }, tomorrow, '🌙 Завтра');
    if (!text) continue; // завтра выходной — не беспокоим
    const res = await send(env, u.id, text, dayKb);
    if (!res.ok && res.error_code === 403) {
      await env.DB.prepare('UPDATE users SET blocked=1 WHERE id=?').bind(u.id).run();
    }
  }

  // раз в час чистим служебные таблицы
  if (hm.endsWith(':00')) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM updates WHERE ts < ?').bind(Date.now() - 2 * 86400000),
      env.DB.prepare('DELETE FROM pending WHERE created_at < ?').bind(Date.now() - 3 * 86400000),
      env.DB.prepare('DELETE FROM album_parts WHERE ts < ?').bind(Date.now() - 3600000),
      env.DB.prepare('DELETE FROM notify_msgs WHERE ts < ?').bind(Date.now() - 2 * 86400000),
    ]);
  }
}
