// Распознавание фото расписания и замен через Claude (vision + structured outputs).
import Anthropic from '@anthropic-ai/sdk';
import { Buffer } from 'node:buffer';

const MODEL = 'claude-opus-5-5';

export class VisionError extends Error {}

const LESSON = {
  type: 'object',
  properties: {
    n: { type: 'integer', description: 'Номер пары' },
    subject: { type: 'string', description: 'Предмет, как на фото' },
    teacher: { type: 'string', description: 'Преподаватель или пустая строка' },
    room: { type: 'string', description: 'Аудитория или пустая строка' },
  },
  required: ['n', 'subject', 'teacher', 'room'],
  additionalProperties: false,
};

const SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['schedule', 'replacements', 'other'] },
    schedule: {
      type: 'object',
      description: 'Только для kind=schedule, иначе пустые массивы',
      properties: {
        weeks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              week: {
                type: 'string', enum: ['upper', 'lower', 'both'],
                description: 'upper=верхняя/1/чётная, lower=нижняя/2/нечётная, both=неделя не разделена',
              },
              days: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    day: { type: 'integer', description: '1=Пн … 6=Сб' },
                    lessons: { type: 'array', items: LESSON },
                  },
                  required: ['day', 'lessons'],
                  additionalProperties: false,
                },
              },
            },
            required: ['week', 'days'],
            additionalProperties: false,
          },
        },
        times: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              n: { type: 'integer' },
              start: { type: 'string', description: 'HH:MM' },
              end: { type: 'string', description: 'HH:MM' },
            },
            required: ['n', 'start', 'end'],
            additionalProperties: false,
          },
        },
      },
      required: ['weeks', 'times'],
      additionalProperties: false,
    },
    replacements: {
      type: 'object',
      description: 'Только для kind=replacements, иначе пусто',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD или пустая строка, если даты не видно' },
        found: { type: 'boolean', description: 'Нашлась ли нужная группа' },
        changes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              n: { type: 'integer', description: 'Номер пары' },
              subject: { type: 'string', description: 'Что теперь (пусто, если пара снята)' },
              teacher: { type: 'string' },
              room: { type: 'string' },
              cancelled: { type: 'boolean' },
            },
            required: ['n', 'subject', 'teacher', 'room', 'cancelled'],
            additionalProperties: false,
          },
        },
      },
      required: ['date', 'found', 'changes'],
      additionalProperties: false,
    },
    warnings: { type: 'array', items: { type: 'string' }, description: 'Что плохо видно (коротко, по-русски)' },
  },
  required: ['kind', 'schedule', 'replacements', 'warnings'],
  additionalProperties: false,
};

const SYSTEM = (year) => `Ты извлекаешь данные из фотографий расписания колледжа для Telegram-бота.

На фото может быть:
- основное расписание группы (таблица по дням недели, часто верхняя/нижняя неделя);
- лист замен на конкретную дату (обычно для многих групп сразу);
- что-то другое — тогда kind="other".

Правила:
- Переписывай предметы, ФИО и аудитории как на фото, ничего не выдумывай.
- Если на листе несколько групп — бери ТОЛЬКО строки указанной группы (название может быть записано чуть иначе: регистр, дефис, пробел). Если её нет — found=false.
- В заменах — только изменённые пары. Пара снята → cancelled=true и пустой subject.
- Нечитаемые ячейки пропускай и пиши о них в warnings.
- Дату замен приводи к YYYY-MM-DD; если год не указан — ${year}.`;


// ═════════════════════ Claude (платный, точнее) ═════════════════════

// Если у Claude кончились деньги — час не дёргаем его зря
let claudeOffUntil = 0;

async function viaClaude(env, b64, mediaType, intro, extra) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1 });
  const content = [
    { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } },
    { type: 'text', text: intro },
  ];
  if (extra) content.push({ type: 'text', text: extra });

  const res = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM(intro.match(/Сегодня: (\d{4})/)[1]),
    messages: [{ role: 'user', content }],
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    // при отказе модели запрос сам повторится на запасной модели
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  });
  if (res.stop_reason === 'refusal') throw new Error('Claude refusal');
  if (res.stop_reason === 'max_tokens') throw new Error('Claude max_tokens');
  const text = res.content.find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('Claude empty');
  return JSON.parse(text);
}

// ═════════════════════ Workers AI (бесплатный) ═════════════════════

const CF_MODELS = ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/mistralai/mistral-small-3.1-24b-instruct'];

const JSON_HINT = `
Ответь ТОЛЬКО одним JSON-объектом, без пояснений и без markdown. Формат:
{"kind":"schedule|replacements|other",
 "schedule":{"weeks":[{"week":"upper|lower|both","days":[{"day":1,"lessons":[{"n":1,"subject":"","teacher":"","room":""}]}]}],
             "times":[{"n":1,"start":"08:30","end":"10:00"}]},
 "replacements":{"date":"YYYY-MM-DD","found":true,
                 "changes":[{"n":2,"subject":"","teacher":"","room":"","cancelled":false}]},
 "warnings":["..."]}
day: 1=Понедельник … 6=Суббота. n — номер пары (целое число).
times — ТОЛЬКО если время звонков явно напечатано на фото цифрами. Нет времени на фото — "times":[]. Не придумывай.
Поля, которые не относятся к kind, оставь пустыми массивами / пустой строкой / false.`;

function parseJSON(x) {
  if (x && typeof x === 'object') return x;
  if (typeof x !== 'string') return null;
  const s = x.indexOf('{');
  const e = x.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(x.slice(s, e + 1)); } catch { return null; }
}

/** Один запрос к Workers AI: перебирает модели, пока не получит JSON, прошедший ok(obj). */
async function runCF(env, system, text, b64, mediaType, schema, ok) {
  const userContent = [
    { type: 'text', text },
    { type: 'image_url', image_url: { url: `data:${mediaType};base64,${b64}` } },
  ];
  let lastErr;
  for (const model of CF_MODELS) {
    for (const strict of schema ? [true, false] : [false]) {
      try {
        const input = {
          messages: [{ role: 'system', content: system }, { role: 'user', content: userContent }],
          max_tokens: 4096,
          temperature: 0.1,
        };
        if (strict) input.response_format = { type: 'json_schema', json_schema: schema };
        const r = await env.AI.run(model, input);
        const obj = parseJSON(r?.response);
        if (obj && ok(obj)) {
          console.log('vision via', model, strict ? 'json_schema' : 'free-form');
          return obj;
        }
        lastErr = new Error(`bad output from ${model}: ${String(JSON.stringify(r?.response)).slice(0, 200)}`);
      } catch (e) {
        lastErr = e;
      }
      console.error('Workers AI', model, strict, lastErr?.message);
    }
  }
  throw lastErr;
}

const WEEK_SCHEMA = {
  type: 'object',
  properties: {
    present: { type: 'boolean' },
    days: SCHEMA.properties.schedule.properties.weeks.items.properties.days,
  },
  required: ['present', 'days'],
  additionalProperties: false,
};

const WEEK_PROMPT = (which) => {
  const up = which === 'upper';
  return `Ты переписываешь фото расписания колледжа в JSON.

Расписание обычно разделено на ДВЕ недели: верхнюю (заголовок «верхняя», «Неделя 1», «I неделя») и нижнюю («нижняя», «Неделя 2», «II неделя»).
Чаще всего это два блока столбцов РЯДОМ: слева одна неделя, справа другая (в каждом блоке: дисциплина, преподаватель, кабинет). Иногда — две таблицы друг под другом.
Дни недели и номера пар подписаны слева и общие для обоих блоков.

Перепиши ТОЛЬКО ${up ? 'ВЕРХНЮЮ' : 'НИЖНЮЮ'} неделю — блок с заголовком, где написано «${up ? 'верхняя' : 'нижняя'}».
Правила:
- Для каждого дня и номера пары бери ячейки строго из этой строки и только из столбцов ${up ? 'верхней' : 'нижней'} недели. Столбцы другой недели НЕ смотри.
- Пустые ячейки пропускай — пары нет.
- Рукописные вставки внутри таблицы тоже учитывай.
- Всё, что под таблицей (экзамены, зачёты, заметки), игнорируй.
- Переписывай как на фото, ничего не выдумывай.
- day: 1=Понедельник, 2=Вторник, 3=Среда, 4=Четверг, 5=Пятница, 6=Суббота. n — номер пары.

Ответь ТОЛЬКО JSON без пояснений:
{"present":true,"days":[{"day":1,"lessons":[{"n":2,"subject":"Компьютерные сети","teacher":"Иванов И.И.","room":"33"}]}]}
present=false — если на фото нет отдельной ${up ? 'верхней' : 'нижней'} недели (расписание не делится на недели).`;
};

const okWeek = (o) => typeof o.present === 'boolean' && Array.isArray(o.days);

async function viaWorkersAI(env, b64, mediaType, intro, extra) {
  const year = intro.match(/Сегодня: (\d{4})/)[1];
  const text = intro + (extra ? '\n\n' + extra : '');
  // 1) что на фото (и замены целиком — они простые)
  const first = await runCF(env, SYSTEM(year) + '\n' + JSON_HINT, text, b64, mediaType, SCHEMA, (o) => !!o.kind);
  if (first.kind !== 'schedule' || extra) return first;

  // 2) расписание: каждую неделю отдельным запросом — так модель не путает столбцы
  const [up, low] = await Promise.all(['upper', 'lower'].map((w) =>
    runCF(env, WEEK_PROMPT(w), intro, b64, mediaType, WEEK_SCHEMA, okWeek).catch((e) => {
      console.error('week', w, e?.message);
      return null;
    })));
  const has = (w) => w && w.present && w.days.some((d) => d.lessons?.length);
  let weeks;
  if (has(up) && has(low)) weeks = [{ week: 'upper', days: up.days }, { week: 'lower', days: low.days }];
  else if (has(up) || has(low)) weeks = [{ week: 'both', days: (has(up) ? up : low).days }];
  else weeks = first.schedule?.weeks || [];
  return { ...first, schedule: { weeks, times: first.schedule?.times || [] } };
}

// ═════════════════════ общий вход ═════════════════════

/**
 * Сначала Claude (если есть ключ и на нём есть деньги), иначе бесплатный Workers AI.
 * @param image ArrayBuffer картинки
 * @param previous прошлый результат (для исправления)
 * @param correction текст пользователя «что исправить»
 */
export async function recognize(env, image, mediaType, groupName, todayIso, previous = null, correction = null) {
  const b64 = Buffer.from(image).toString('base64');
  const intro = `Группа: ${groupName}\nСегодня: ${todayIso}`;
  const extra = previous && correction
    ? `Прошлый результат распознавания:\n${JSON.stringify(previous)}\n\n` +
      `Пользователь просит исправить: ${correction}\nВерни исправленный результат целиком.`
    : null;

  if (env.ANTHROPIC_API_KEY && Date.now() > claudeOffUntil) {
    try {
      return await viaClaude(env, b64, mediaType, intro, extra);
    } catch (e) {
      console.error('Claude failed, fallback to Workers AI:', e?.status, e?.message);
      const noMoney = e instanceof Anthropic.BadRequestError && /credit balance/i.test(e.message);
      if (noMoney || e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
        claudeOffUntil = Date.now() + 3600_000;
      }
    }
  }

  try {
    return await viaWorkersAI(env, b64, mediaType, intro, extra);
  } catch (e) {
    console.error('Workers AI failed', e?.message);
    if (/neuron|quota|limit/i.test(String(e?.message))) {
      throw new VisionError('Бесплатный лимит ИИ на сегодня закончился, попробуй завтра');
    }
    throw new VisionError('ИИ не смог прочитать фото. Попробуй сфоткать ровнее и при хорошем свете');
  }
}

// ═════════════════════ замены текстом ═════════════════════

const TEXT_SCHEMA = {
  type: 'object',
  properties: {
    understood: { type: 'boolean', description: 'false — если в сообщении нет замен' },
    date: { type: 'string', description: 'Дата замен YYYY-MM-DD из списка дней' },
    changes: SCHEMA.properties.replacements.properties.changes,
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['understood', 'date', 'changes', 'warnings'],
  additionalProperties: false,
};

const TEXT_SYSTEM = `Ты помогаешь старосте вносить замены в расписание группы колледжа.
Тебе дают расписание группы на день замен и сообщение о заменах в свободной форме.
Для КАЖДОЙ пары, которую затрагивает сообщение, верни ИТОГОВУЮ пару целиком — какой она станет после замены.
Пары, о которых в сообщении ничего не сказано, НЕ включай.

Правила:
- Меняй только то, о чём сказано. «Замена 3 пары кабинет на 213» — предмет и преподаватель остаются как в расписании, меняется только room.
- Запись вида «22-213», «2-305» — это корпус-кабинет: в room пиши только номер кабинета после дефиса («213»).
- «снята», «отмена», «не будет», «нет пары» → cancelled=true, subject пустой.
- Новая пара там, где её не было, — обычная запись с этим номером.
- «поменять местами 2 и 3 пару» → две записи.
- «вместо X будет Y» — subject=Y; если преподаватель не назван, teacher пустой; кабинет оставь прежний, если не сказано иначе.
- subject — только название предмета, без преподавателя и кабинета. teacher — только ФИО. room — только номер.
- Дата уже определена — это день из расписания, верни её в поле date. Слова «завтра», «в среду» в сообщении просто указывают на этот день.
- «физра» = Физическая культура, «инглиш/англ» = Иностранный язык, сокращения предметов сопоставляй с расписанием.
- Если какая-то часть непонятна — опиши это коротко в warnings.
- Если в сообщении вообще нет замен — understood=false.`;

/**
 * Разбор замен, присланных текстом.
 * days: [{date:'YYYY-MM-DD', name:'Вторник', lessons:{n: 'строка'}}], defaultDate — если в тексте даты нет.
 */
export async function parseReplacementText(env, message, days, todayIso, defaultDate) {
  const sched = days.map((d) => {
    const ls = Object.entries(d.lessons).sort((a, b) => a[0] - b[0]).map(([n, s]) => `  ${n}. ${s}`);
    return `${d.date} (${d.name}):\n${ls.length ? ls.join('\n') : '  пар нет'}`;
  }).join('\n');
  const user = `Сегодня: ${todayIso}\nДата по умолчанию: ${defaultDate}\n\n` +
    `Расписание группы:\n${sched}\n\nСообщение о заменах:\n${message}`;
  const ok = (o) => typeof o.understood === 'boolean' && Array.isArray(o.changes);

  if (env.ANTHROPIC_API_KEY && Date.now() > claudeOffUntil) {
    try {
      const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1 });
      const res = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 8000,
        system: TEXT_SYSTEM,
        messages: [{ role: 'user', content: user }],
        output_config: { effort: 'low', format: { type: 'json_schema', schema: TEXT_SCHEMA } },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
      const text = res.stop_reason !== 'refusal' && res.content.find((b) => b.type === 'text')?.text;
      const obj = text && parseJSON(text);
      if (obj && ok(obj)) return obj;
    } catch (e) {
      console.error('Claude text failed, fallback to Workers AI:', e?.status, e?.message);
      const noMoney = e instanceof Anthropic.BadRequestError && /credit balance/i.test(e.message);
      if (noMoney || e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
        claudeOffUntil = Date.now() + 3600_000;
      }
    }
  }

  const hint = '\n\nОтветь ТОЛЬКО JSON без пояснений: ' +
    '{"understood":true,"date":"YYYY-MM-DD","changes":[{"n":3,"subject":"","teacher":"","room":"","cancelled":false}],"warnings":[]}';
  let lastErr;
  for (const model of TEXT_MODELS) {
    for (const strict of [false, true]) {
      try {
        const input = {
          messages: [{ role: 'system', content: TEXT_SYSTEM + hint }, { role: 'user', content: user }],
          max_tokens: 2048,
          temperature: 0.1,
        };
        if (strict) input.response_format = { type: 'json_schema', json_schema: TEXT_SCHEMA };
        const r = await env.AI.run(model, input);
        const obj = parseJSON(r?.response);
        if (obj && ok(obj)) {
          console.log('text replacements via', model, strict);
          return { ...obj, _model: `${model}${strict ? ' json' : ''}` };
        }
        lastErr = new Error(`bad output from ${model}`);
      } catch (e) {
        lastErr = e;
      }
      console.error('Workers AI text', model, strict, lastErr?.message);
    }
  }
  if (/neuron|quota|limit/i.test(String(lastErr?.message))) {
    throw new VisionError('Бесплатный лимит ИИ на сегодня закончился, попробуй завтра');
  }
  throw new VisionError('ИИ не смог разобрать замены. Попробуй написать проще: «3 пара — кабинет 213»');
}

const TEXT_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct-fast'];
