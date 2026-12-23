import { handleUpdate, runCron } from './bot.js';
import { tg } from './telegram.js';

export const BOT_DESCRIPTION =
  '📅 Расписание твоей группы колледжа прямо в Telegram.\n\n' +
  '☀️ Утром — пары на сегодня с заменами\n' +
  '🌙 Вечером — что завтра\n' +
  '📋 Неделя с датами, 🔔 звонки и перерывы\n' +
  '⚠️ Замены по фото листа или текстом — бот сам поймёт, что поменялось\n\n' +
  '👉 Попроси у старосты ссылку-приглашение и открой её — сразу окажешься в своей группе.';
export const BOT_SHORT = 'Расписание группы с заменами: утром на день, вечером на завтра. Замены — по фото или текстом.';
import { recognize, parseReplacementText } from './vision.js';
import { today, addDays, isoWeekday, effectiveDay, detectDate, DAYS } from './days.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Вебхук Telegram
    if (url.pathname === '/webhook' && request.method === 'POST') {
      if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const update = await request.json();
      // Обрабатываем синхронно: распознавание фото может идти дольше, чем живёт waitUntil.
      try {
        await handleUpdate(env, update, ctx);
      } catch (e) {
        console.error('update error', e?.stack || e);
      }
      return new Response('ok');
    }

    // Одноразовая настройка: вебхук и команды
    if (url.pathname === '/setup') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('key') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const out = {};
      out.webhook = await tg(env, 'setWebhook', {
        url: `${url.origin}/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: false,
      });
      out.commands = await tg(env, 'setMyCommands', {
        commands: [
          { command: 'menu', description: '📱 Главное меню' },
          { command: 'today', description: '📅 Расписание на сегодня' },
          { command: 'tomorrow', description: '📆 Расписание на завтра' },
          { command: 'r', description: '⚠️ Скинуть замены текстом' },
          { command: 'announce', description: '📢 Объявление группе (лидер, куратор, староста)' },
          { command: 'load_schedule', description: '📥 Загрузить основное расписание (лидер, куратор, староста)' },
        ],
      });
      // Что человек видит ещё до /start и в профиле бота
      out.description = await tg(env, 'setMyDescription', { description: BOT_DESCRIPTION });
      out.short = await tg(env, 'setMyShortDescription', { short_description: BOT_SHORT });
      out.me = await tg(env, 'getMe');
      return Response.json(out);
    }

    // Проверка распознавания без Telegram: POST картинку, получить JSON.
    // /debug/vision?key=<WEBHOOK_SECRET>&group=ИСП-24[&engine=cf]
    if (url.pathname === '/debug/vision' && request.method === 'POST') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('key') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const e = url.searchParams.get('engine') === 'cf' ? { ...env, ANTHROPIC_API_KEY: '' } : env;
      const t0 = Date.now();
      try {
        const result = await recognize(e, await request.arrayBuffer(),
          request.headers.get('content-type') || 'image/jpeg',
          url.searchParams.get('group') || 'ИСП-24', today(env));
        return Response.json({ ms: Date.now() - t0, result });
      } catch (err) {
        return Response.json({ ms: Date.now() - t0, error: String(err?.message || err) }, { status: 500 });
      }
    }

    // Проверка разбора текстовых замен (ничего не сохраняет):
    // /debug/repl?key=<WEBHOOK_SECRET>&group_id=2&text=...
    if (url.pathname === '/debug/repl') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('key') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const g = await env.DB.prepare('SELECT id, name, week_shift FROM groups WHERE id=?')
        .bind(Number(url.searchParams.get('group_id'))).first();
      if (!g) return new Response('no group', { status: 404 });
      const td = today(env);
      const text = url.searchParams.get('text') || '';
      const def = isoWeekday(addDays(td, 1)) === 7 ? addDays(td, 2) : addDays(td, 1);
      const date = detectDate(text, td) || def;
      const before = (await effectiveDay(env, g, date)).effective;
      const t0 = Date.now();
      try {
        const result = await parseReplacementText(env, text,
          [{ date, name: DAYS[isoWeekday(date)], lessons: before }], td, date);
        result.date = date;
        return Response.json({ ms: Date.now() - t0, result, before });
      } catch (err) {
        return Response.json({ error: String(err?.message || err) }, { status: 500 });
      }
    }

    return new Response('college-schedule-bot');
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env));
  },
};
