"""
Сборка сообщения «расписание на день» с учётом замен.

Если на дату есть замены по парам (из фото) — показываем обычное расписание,
а изменённые пары помечаем. Если есть только старая текстовая замена — показываем её текст.
"""
from datetime import date as date_cls
from html import escape

from db import get_schedule, get_replacement, get_replacement_items, get_lesson_times
from utils import get_week_type, get_week_name

DAYS_NAMES = ["", "Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"]
DIVIDER = "─" * 28


def _details(teacher: str, room: str) -> str:
    parts = [p for p in (teacher, f"ауд. {room}" if room else "") if p]
    return f" <i>({escape(', '.join(parts))})</i>" if parts else ""


def format_change(c: dict) -> str:
    """Одна строка замены для превью/списка."""
    if c["cancelled"]:
        return f"<b>{c['order']}.</b> ❌ пара снята"
    return f"<b>{c['order']}.</b> {escape(c['subject'])}{_details(c['teacher'], c['room'])}"


def build_day(group_id: int, group_name: str, day: date_cls, title: str) -> str | None:
    """
    Возвращает HTML-текст на день или None, если ни пар, ни замен нет.
    title — например «Расписание на сегодня».
    """
    d_iso = day.isoformat()
    wd = day.isoweekday()
    wt = get_week_type(day)
    lessons = dict(get_schedule(wt, wd, group_id))
    items = get_replacement_items(d_iso, group_id)
    old_text = None if items else get_replacement(d_iso, group_id)
    times = get_lesson_times(group_id)

    if not lessons and not items and not old_text:
        return None

    head = (
        f"📚 <b>{title}</b>\n"
        f"📆 <b>{DAYS_NAMES[wd]}</b> · {day.strftime('%d.%m.%Y')}\n"
        f"🗓 {get_week_name(wt).capitalize()} неделя · 👥 <b>{escape(group_name)}</b>\n"
    )
    if items:
        head += "⚠️ <b>Есть замены!</b>\n"
    text = head + f"{DIVIDER}\n\n"

    if old_text:
        # старый формат замен (текстом) — показываем как раньше
        return text + f"⚠️ <b>Замены:</b>\n{old_text}"

    for order in sorted(set(lessons) | set(items)):
        t = times.get(order, "")
        time_str = f"<i>  🕐 {t}</i>\n" if t else ""
        base = lessons.get(order)
        ch = items.get(order)
        if ch is None:
            line = f"<b>{order}.</b> {escape(base)}"
        elif ch["cancelled"]:
            line = f"<b>{order}.</b> ❌ <s>{escape(base or '—')}</s> — снята"
        else:
            new = f"{escape(ch['subject'])}{_details(ch['teacher'], ch['room'])}"
            line = f"<b>{order}.</b> 🔄 {new}"
            if base:
                line += f"\n    <i>было: {escape(base)}</i>"
        text += f"{line}\n{time_str}\n"

    return text.strip()
