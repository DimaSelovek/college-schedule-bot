"""
Распознавание расписания и замен с фотографии через Claude (vision + structured outputs).

Одна функция recognize() сама определяет, что на фото — расписание или замены —
и возвращает строго структурированный dict по схеме RESULT_SCHEMA.
"""
import base64
import json
import logging

import anthropic

from config import ANTHROPIC_API_KEY, CLAUDE_MODEL

log = logging.getLogger(__name__)

# Без ключа в config клиент сам возьмёт ANTHROPIC_API_KEY из окружения
client = anthropic.AsyncAnthropic(api_key=ANTHROPIC_API_KEY or None)


class VisionError(Exception):
    """Понятная пользователю ошибка распознавания."""


_LESSON = {
    "type": "object",
    "properties": {
        "order":   {"type": "integer", "description": "Номер пары"},
        "subject": {"type": "string",  "description": "Предмет, как написан на фото"},
        "teacher": {"type": "string",  "description": "Преподаватель или пустая строка"},
        "room":    {"type": "string",  "description": "Аудитория или пустая строка"},
    },
    "required": ["order", "subject", "teacher", "room"],
    "additionalProperties": False,
}

RESULT_SCHEMA = {
    "type": "object",
    "properties": {
        "kind": {
            "type": "string",
            "enum": ["schedule", "replacements", "other"],
            "description": "Что на фото: основное расписание, замены, или что-то другое",
        },
        "schedule": {
            "type": "object",
            "description": "Заполняй только если kind=schedule, иначе пустые массивы",
            "properties": {
                "weeks": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "week_type": {
                                "type": "string",
                                "enum": ["upper", "lower", "both"],
                                "description": "upper=верхняя/1/чётная, lower=нижняя/2/нечётная, "
                                               "both=если неделя не разделена",
                            },
                            "days": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "weekday": {"type": "integer", "description": "1=Пн … 6=Сб"},
                                        "lessons": {"type": "array", "items": _LESSON},
                                    },
                                    "required": ["weekday", "lessons"],
                                    "additionalProperties": False,
                                },
                            },
                        },
                        "required": ["week_type", "days"],
                        "additionalProperties": False,
                    },
                },
                "lesson_times": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "order": {"type": "integer"},
                            "start": {"type": "string", "description": "HH:MM"},
                            "end":   {"type": "string", "description": "HH:MM"},
                        },
                        "required": ["order", "start", "end"],
                        "additionalProperties": False,
                    },
                },
            },
            "required": ["weeks", "lesson_times"],
            "additionalProperties": False,
        },
        "replacements": {
            "type": "object",
            "description": "Заполняй только если kind=replacements, иначе пусто",
            "properties": {
                "date": {"type": "string", "description": "Дата замен YYYY-MM-DD или пустая строка, если не видно"},
                "group_found": {"type": "boolean", "description": "Нашлась ли на фото нужная группа"},
                "changes": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "order":     {"type": "integer", "description": "Номер пары"},
                            "subject":   {"type": "string",  "description": "Что теперь будет (пусто если пара отменена)"},
                            "teacher":   {"type": "string"},
                            "room":      {"type": "string"},
                            "cancelled": {"type": "boolean", "description": "Пара снята / отменена"},
                        },
                        "required": ["order", "subject", "teacher", "room", "cancelled"],
                        "additionalProperties": False,
                    },
                },
            },
            "required": ["date", "group_found", "changes"],
            "additionalProperties": False,
        },
        "warnings": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Что было плохо видно или неоднозначно (по-русски, коротко)",
        },
    },
    "required": ["kind", "schedule", "replacements", "warnings"],
    "additionalProperties": False,
}

SYSTEM_PROMPT = """Ты извлекаешь данные из фотографий расписания колледжа для Telegram-бота.

На фото может быть:
- основное расписание группы (таблица по дням недели, часто разделена на верхнюю/нижнюю неделю);
- лист замен (изменения на конкретную дату, обычно для многих групп сразу);
- что-то другое — тогда kind="other".

Правила:
- Переписывай названия предметов, ФИО и аудитории как на фото, не выдумывай.
- Если на листе несколько групп — бери ТОЛЬКО строки указанной группы. Если её нет, group_found=false.
- В заменах указывай только изменённые пары. Если пара снята — cancelled=true и пустой subject.
- Если ячейка нечитаема — пропусти её и напиши об этом в warnings.
- Дату замен приводи к YYYY-MM-DD; год, если не указан, — {year}.
"""


async def recognize(image: bytes, media_type: str, group_name: str, today_iso: str,
                    previous: dict | None = None, correction: str | None = None) -> dict:
    """
    Распознаёт фото. Если переданы previous+correction — просит модель поправить
    прошлый результат по комментарию пользователя.
    """
    content: list = [
        {"type": "image", "source": {
            "type": "base64", "media_type": media_type,
            "data": base64.standard_b64encode(image).decode(),
        }},
        {"type": "text", "text": f"Группа: {group_name}\nСегодня: {today_iso}"},
    ]
    if previous is not None and correction:
        content.append({"type": "text", "text":
            "Прошлый результат распознавания:\n"
            f"{json.dumps(previous, ensure_ascii=False)}\n\n"
            f"Пользователь просит исправить: {correction}\n"
            "Верни исправленный результат целиком."})

    try:
        response = await client.beta.messages.create(
            model=CLAUDE_MODEL,
            max_tokens=16000,
            system=SYSTEM_PROMPT.format(year=today_iso[:4]),
            messages=[{"role": "user", "content": content}],
            output_config={
                "effort": "medium",
                "format": {"type": "json_schema", "schema": RESULT_SCHEMA},
            },
            # При отказе модели запрос автоматически повторится на запасной модели
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        )
    except anthropic.AuthenticationError:
        raise VisionError("Неверный ANTHROPIC_API_KEY — проверь config.py")
    except anthropic.RateLimitError:
        raise VisionError("Слишком много запросов к ИИ, попробуй через минуту")
    except anthropic.APIConnectionError:
        raise VisionError("Нет связи с API распознавания")
    except anthropic.APIStatusError as e:
        log.exception("Claude API error")
        raise VisionError(f"Ошибка API распознавания ({e.status_code})")

    if response.stop_reason == "refusal":
        raise VisionError("Модель отказалась обрабатывать это фото")
    if response.stop_reason == "max_tokens":
        raise VisionError("Расписание слишком большое — попробуй обрезать фото")

    text = next((b.text for b in response.content if b.type == "text"), None)
    if not text:
        raise VisionError("Пустой ответ модели")
    return json.loads(text)
