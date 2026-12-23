export async function tg(env, method, payload = {}) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({ ok: false }));
  if (!j.ok) console.error('TG', method, JSON.stringify(j).slice(0, 300));
  return j;
}

export const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function send(env, chat_id, text, extra = {}) {
  return tg(env, 'sendMessage', {
    chat_id,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...extra,
  });
}

export function edit(env, chat_id, message_id, text, extra = {}) {
  return tg(env, 'editMessageText', {
    chat_id,
    message_id,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...extra,
  });
}

/** Делит длинный текст по строкам на куски < 4000 символов; extra — к последнему. */
export async function sendLong(env, chat_id, text, extra = {}) {
  const parts = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if ((cur + '\n' + line).length > 3900) {
      parts.push(cur);
      cur = line;
    } else cur = cur ? cur + '\n' + line : line;
  }
  if (cur) parts.push(cur);
  let res;
  for (let i = 0; i < parts.length; i++) {
    res = await send(env, chat_id, parts[i], i === parts.length - 1 ? extra : {});
  }
  return res;
}

export const answer = (env, id, text, alert = false) =>
  tg(env, 'answerCallbackQuery', { callback_query_id: id, text, show_alert: alert });

export const action = (env, chat_id, act = 'typing') =>
  tg(env, 'sendChatAction', { chat_id, action: act });

/** Скачивает файл из Telegram, возвращает ArrayBuffer или null. */
export async function download(env, file_id) {
  const f = await tg(env, 'getFile', { file_id });
  if (!f.ok) return null;
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  return r.ok ? r.arrayBuffer() : null;
}

/** Инлайн-клавиатура из массива рядов [[text, data], ...] */
export const kb = (rows) => ({
  reply_markup: {
    inline_keyboard: rows.map((row) =>
      row.map(([text, data]) =>
        data.startsWith('http') ? { text, url: data } : { text, callback_data: data })),
  },
});
