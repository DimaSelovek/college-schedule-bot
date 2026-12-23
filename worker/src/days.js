import { esc } from './telegram.js';

export const DAYS = ['', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
export const DIV = '─'.repeat(24);

// ---------- даты в часовом поясе колледжа ----------
const tz = (env) => Number(env.TZ_OFFSET || 480);
export const localNow = (env) => new Date(Date.now() + tz(env) * 60000);
export const today = (env) => localNow(env).toISOString().slice(0, 10);
export const nowHM = (env) => localNow(env).toISOString().slice(11, 16);
export function addDays(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const isoWeekday = (day) => ((new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7) + 1;
export const fmt = (day) => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** ISO-номер недели */
function isoWeek(day) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const y0 = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - y0) / 86400000 + 1) / 7);
}
/**
 * Нечётная ISO-неделя → верхняя (как на листе: «Неделя 1 не чётная (верхняя)»).
 * shift=1 у группы меняет местами — если в колледже считают иначе.
 */
export const weekType = (day, shift = 0) => ((isoWeek(day) + shift) % 2 === 1 ? 'upper' : 'lower');
export const weekName = (w) => (w === 'upper' ? 'верхняя' : 'нижняя');
export const otherWeek = (w) => (w === 'upper' ? 'lower' : 'upper');

// ---------- форматирование ----------
function details(teacher, room) {
  const p = [teacher, room ? `ауд. ${room}` : ''].filter(Boolean);
  return p.length ? ` <i>(${esc(p.join(', '))})</i>` : '';
}

export function changeLine(c) {
  if (c.cancelled) return `<b>${c.n}.</b> ❌ пара снята`;
  return `<b>${c.n}.</b> ${esc(c.subject)}${details(c.teacher, c.room)}`;
}

async function loadDay(env, groupId, week, weekday) {
  const { results } = await env.DB.prepare(
    'SELECT n, subject FROM schedule WHERE group_id=? AND week=? AND weekday=? ORDER BY n'
  ).bind(groupId, week, weekday).all();
  return Object.fromEntries(results.map((r) => [r.n, r.subject]));
}

/**
 * Дата из текста замен: «сегодня», «завтра», «послезавтра», день недели, «18.11», «18.11.2026».
 * Возвращает YYYY-MM-DD (ближайшая подходящая дата от сегодня) или null.
 */
export function detectDate(text, todayIso) {
  const t = text.toLowerCase().replace(/ё/g, 'е');
  if (/послезавтра/.test(t)) return addDays(todayIso, 2);
  if (/завтра/.test(t)) return addDays(todayIso, 1);
  if (/сегодня/.test(t)) return todayIso;
  const m = t.match(/(?<!\d)(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?(?!\d)/);
  if (m) {
    const [d, mo] = [Number(m[1]), Number(m[2])];
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) {
      let y = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : Number(todayIso.slice(0, 4));
      let iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (!m[3] && iso < addDays(todayIso, -30)) iso = `${y + 1}${iso.slice(4)}`; // «05.01» в декабре — следующий год
      return iso;
    }
  }
  const stems = [['понедельн', 1], ['вторн', 2], ['сред', 3], ['четверг', 4], ['пятниц', 5], ['суббот', 6], ['воскресен', 7]];
  for (const [stem, wd] of stems) {
    if (t.includes(stem)) {
      for (let i = 0; i < 7; i++) {
        const d = addDays(todayIso, i);
        if (isoWeekday(d) === wd) return d;
      }
    }
  }
  return null;
}

// Звонки по умолчанию (если у группы свои не загружены)
export const DEFAULT_BELLS = {
  1: ['8:15', '9:45'], 2: ['9:55', '11:25'], 3: ['12:05', '13:35'],
  4: ['13:45', '15:15'], 5: ['15:25', '16:55'], 6: ['17:05', '18:40'],
};

const trim0 = (t) => String(t || '').replace(/^0(\d)/, '$1');

/** {n: [start, end]} */
export async function loadBells(env, groupId) {
  const { results } = await env.DB.prepare(
    'SELECT n, start, end FROM lesson_times WHERE group_id=? ORDER BY n'
  ).bind(groupId).all();
  return results.length
    ? Object.fromEntries(results.map((r) => [r.n, [trim0(r.start), trim0(r.end)]]))
    : DEFAULT_BELLS;
}

/** {n: 'H:MM'} — только начало пары (для расписания на день) */
async function loadTimes(env, groupId) {
  const bells = await loadBells(env, groupId);
  return Object.fromEntries(Object.entries(bells).map(([n, [s]]) => [n, s]));
}

const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

/** Экран «Звонки и перерывы» */
export async function bellsText(env, group) {
  const bells = await loadBells(env, group.id);
  const ns = Object.keys(bells).map(Number).sort((a, b) => a - b);
  let t = `🔔 <b>Звонки и перерывы</b>\n${DIV}\n\n`;
  ns.forEach((n, i) => {
    const [s, e] = bells[n];
    t += `<b>${n} пара</b>   ${s} – ${e}\n`;
    const next = bells[ns[i + 1]];
    if (next && s && e && next[0]) {
      const br = toMin(next[0]) - toMin(e);
      if (br > 0) t += `      ${br >= 30 ? '🍽' : '☕'} <i>перерыв ${br} мин</i>\n`;
    }
  });
  return t.trim();
}

/**
 * Расписание дня с уже внесёнными заменами — для ИИ, разбирающего текст замен.
 * Возвращает {n: 'Предмет (Преподаватель, ауд. 39)' | '(снята)'}
 */
export async function effectiveDay(env, group, day) {
  const w = weekType(day, group.week_shift || 0);
  const [lessons, changes] = await Promise.all([
    loadDay(env, group.id, w, isoWeekday(day)), loadReplacements(env, group.id, day),
  ]);
  const out = { ...lessons };
  for (const [n, c] of Object.entries(changes)) {
    if (c.cancelled) out[n] = '(снята)';
    else {
      const p = [c.teacher, c.room ? `ауд. ${c.room}` : ''].filter(Boolean);
      out[n] = c.subject + (p.length ? ` (${p.join(', ')})` : '');
    }
  }
  return { lessons, changes, effective: out };
}

export async function loadReplacements(env, groupId, day) {
  const { results } = await env.DB.prepare(
    'SELECT n, subject, teacher, room, cancelled FROM replacements WHERE group_id=? AND day=? ORDER BY n'
  ).bind(groupId, day).all();
  return Object.fromEntries(results.map((r) => [r.n, { ...r, cancelled: !!r.cancelled }]));
}

const dur = (m) => (m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч${m % 60 ? ` ${m % 60} мин` : ''}`);

/**
 * live = {now: минуты от полуночи, bells: {n: [start, end]}} — только для «Сегодня»:
 * отмечаем идущую пару ▶️ и следующую ⏭.
 */
function renderLessons(lessons, changes, times, live = null) {
  const orders = [...new Set([...Object.keys(lessons), ...Object.keys(changes)].map(Number))].sort((a, b) => a - b);
  let curN = null;
  let nextN = null;
  let lastEnd = null;
  if (live) {
    for (const n of orders) {
      const b = live.bells[n];
      if (!b || changes[n]?.cancelled || !b[0] || !b[1]) continue;
      const s = toMin(b[0]);
      const e = toMin(b[1]);
      lastEnd = e;
      if (s <= live.now && live.now < e) curN = n;
      else if (s > live.now && nextN === null) nextN = n;
    }
  }
  let out = '';
  for (const n of orders) {
    const base = lessons[n];
    const ch = changes[n];
    let line;
    if (!ch) line = `<b>${n}.</b> ${esc(base)}`;
    else if (ch.cancelled) line = `<b>${n}.</b> ❌ <s>${esc(base || '—')}</s> — снята`;
    else {
      line = `<b>${n}.</b> 🔄 ${esc(ch.subject)}${details(ch.teacher, ch.room)}`;
      if (base) line += `\n    <i>было: ${esc(base)}</i>`;
    }
    out += line + '\n' + (times[n] ? `<i>  🕐 начало в ${times[n]}</i>\n` : '');
    if (n === curN) out += `  ▶️ <b>идёт сейчас</b>, до конца ${dur(toMin(live.bells[n][1]) - live.now)}\n`;
    if (n === nextN) out += `  ⏭ <b>следующая</b>, через ${dur(toMin(live.bells[n][0]) - live.now)}\n`;
    out += '\n';
  }
  if (live && lastEnd !== null && live.now >= lastEnd) out += '✅ <i>Пары на сегодня закончились</i>';
  return out.trim();
}

/** Конкретная дата: расписание + замены. null — если пар нет. */
export async function buildDay(env, group, day, title, opts = {}) {
  const wd = isoWeekday(day);
  const w = weekType(day, group.week_shift || 0);
  const [lessons, changes, bells] = await Promise.all([
    loadDay(env, group.id, w, wd), loadReplacements(env, group.id, day), loadBells(env, group.id),
  ]);
  const times = Object.fromEntries(Object.entries(bells).map(([n, [s]]) => [n, s]));
  // «идёт сейчас / следующая» — только когда смотрят расписание на сегодня прямо сейчас
  const live = opts.live && day === today(env) ? { now: toMin(nowHM(env)), bells } : null;
  if (!Object.keys(lessons).length && !Object.keys(changes).length) return null;
  const hasCh = Object.keys(changes).length > 0;
  return (
    `📚 <b>${title}</b>\n` +
    `📆 <b>${DAYS[wd]}</b> · ${fmt(day)}\n` +
    `🗓 ${weekName(w)} неделя · 👥 <b>${esc(group.name)}</b>\n` +
    (hasCh ? '⚠️ <b>Есть замены!</b>\n' : '') +
    `${DIV}\n\n` + renderLessons(lessons, changes, times, live)
  );
}

/** День недели без даты (из меню «Эта/Другая неделя») */
export async function buildWeekday(env, group, week, wd) {
  const [lessons, times] = await Promise.all([loadDay(env, group.id, week, wd), loadTimes(env, group.id)]);
  const head = `📚 <b>${DAYS[wd]}</b>\n🗓 ${weekName(week)} неделя\n${DIV}\n\n`;
  if (!Object.keys(lessons).length) return head + '📭 Пар нет';
  return head + renderLessons(lessons, {}, times);
}
