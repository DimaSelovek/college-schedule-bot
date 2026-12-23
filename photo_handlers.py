"""
Загрузка расписания и замен по фото.

Лидер кидает фото → бот распознаёт через Claude → показывает, что понял →
лидер жмёт ✅ Сохранить / ✏️ Исправить / ❌ Отмена.
"""
import logging
from datetime import date, timedelta
from html import escape

from aiogram import Router, F, types
from aiogram.fsm.context import FSMContext
from aiogram.utils.keyboard import InlineKeyboardBuilder

from config import ADMINS
from db import (get_user_group, get_user_role, get_group_members,
                import_schedule, save_lesson_times, save_replacement_items)
from day_view import DAYS_NAMES, DIVIDER, format_change, build_day
from states import PhotoState
from vision import recognize, VisionError

log = logging.getLogger(__name__)
router = Router()

SUPPORTED_TYPES = {"image/jpeg", "image/png", "image/webp", "image/gif"}
MAX_IMAGE_BYTES = 5 * 1024 * 1024   # ограничение API на одно изображение
WEEK_NAMES = {"upper": "Верхняя неделя", "lower": "Нижняя неделя", "both": "Каждую неделю"}


def _is_leader(user_id: int, group_id: int) -> bool:
    return user_id in ADMINS or get_user_role(user_id, group_id) == "leader"


# ─────────────────────────── превью ───────────────────────────

def render_preview(result: dict, chosen_date: str | None) -> str:
    kind = result["kind"]
    warn = ""
    if result["warnings"]:
        warn = "\n\n⚠️ <b>Плохо видно:</b>\n" + "\n".join(f"• {escape(w)}" for w in result["warnings"])

    if kind == "schedule":
        sch = result["schedule"]
        total = sum(len(d["lessons"]) for w in sch["weeks"] for d in w["days"])
        text = f"📅 <b>Распознано расписание</b> ({total} пар)\n{DIVIDER}\n"
        for w in sch["weeks"]:
            text += f"\n<b>🗓 {WEEK_NAMES[w['week_type']]}</b>\n"
            for d in sorted(w["days"], key=lambda x: x["weekday"]):
                if not d["lessons"] or not 1 <= d["weekday"] <= 7:
                    continue
                text += f"\n<u>{DAYS_NAMES[d['weekday']]}</u>\n"
                for l in sorted(d["lessons"], key=lambda x: x["order"]):
                    text += format_change({**l, "cancelled": False}) + "\n"
        if sch["lesson_times"]:
            text += "\n🕐 <b>Звонки:</b> " + ", ".join(
                f"{t['order']}) {escape(t['start'])}–{escape(t['end'])}"
                for t in sorted(sch["lesson_times"], key=lambda x: x["order"]))
        return text + warn

    if kind == "replacements":
        rep = result["replacements"]
        if not rep["group_found"]:
            return ("🤷 На фото замен для твоей группы не нашлось.\n"
                    "Если она там есть — нажми ✏️ Исправить и подскажи, где искать." + warn)
        d = date.fromisoformat(chosen_date).strftime("%d.%m.%Y") if chosen_date else "❓ не определена"
        text = f"⚠️ <b>Распознаны замены</b>\n📅 Дата: <b>{d}</b>\n{DIVIDER}\n\n"
        if not rep["changes"]:
            text += "<i>Изменений по парам не найдено</i>\n"
        for c in sorted(rep["changes"], key=lambda x: x["order"]):
            text += format_change(c) + "\n"
        if not chosen_date:
            text += "\n👇 Выбери дату кнопкой ниже"
        return text + warn

    return "🤔 Не похоже на расписание или замены. Пришли более чёткое фото." + warn


def preview_kb(result: dict, chosen_date: str | None):
    b = InlineKeyboardBuilder()
    rows = []
    if result["kind"] == "replacements" and result["replacements"]["group_found"]:
        today = date.today()
        for label, d in (("Сегодня", today), ("Завтра", today + timedelta(days=1)),
                         ("Послезавтра", today + timedelta(days=2))):
            mark = "✅ " if d.isoformat() == chosen_date else ""
            b.button(text=f"{mark}{label}", callback_data=f"ph_date_{d.isoformat()}")
        rows.append(3)
    can_save = (result["kind"] == "schedule" and result["schedule"]["weeks"]) or (
        result["kind"] == "replacements" and result["replacements"]["group_found"] and chosen_date)
    if can_save:
        b.button(text="✅ Сохранить", callback_data="ph_save")
    b.button(text="✏️ Исправить", callback_data="ph_fix")
    b.button(text="❌ Отмена", callback_data="ph_cancel")
    rows.append(3 if can_save else 2)
    b.adjust(*rows)
    return b.as_markup()


async def send_preview(msg: types.Message, result: dict, chosen_date: str | None):
    text = render_preview(result, chosen_date)
    # Telegram режет сообщения на 4096 символов — длинное расписание шлём частями
    chunks = []
    while len(text) > 4000:
        cut = text.rfind("\n\n", 0, 4000)
        cut = cut if cut > 0 else 4000
        chunks.append(text[:cut])
        text = text[cut:].lstrip()
    for c in chunks:
        await msg.answer(c, parse_mode="HTML")
    await msg.answer(text, parse_mode="HTML", reply_markup=preview_kb(result, chosen_date))


# ─────────────────────────── распознавание ───────────────────────────

async def _run_recognition(msg: types.Message, state: FSMContext, group_name: str,
                           file_id: str, media_type: str,
                           previous: dict | None = None, correction: str | None = None):
    status = await msg.answer("🔍 Распознаю фото, это займёт до минуты…")
    try:
        buf = await msg.bot.download(file_id)
        result = await recognize(buf.read(), media_type, group_name, date.today().isoformat(),
                                 previous=previous, correction=correction)
    except VisionError as e:
        await status.edit_text(f"❌ {e}")
        return
    except Exception:
        log.exception("Ошибка распознавания")
        await status.edit_text("❌ Не получилось распознать фото. Попробуй ещё раз.")
        return
    await status.delete()

    chosen = None
    if result["kind"] == "replacements":
        rd = result["replacements"]["date"]
        try:
            chosen = date.fromisoformat(rd).isoformat() if rd else None
        except ValueError:
            chosen = None

    await state.set_state(PhotoState.confirm)
    await state.update_data(ph_file_id=file_id, ph_media=media_type,
                            ph_result=result, ph_date=chosen)
    await send_preview(msg, result, chosen)


@router.message(F.photo | (F.document & F.document.mime_type.startswith("image/")))
async def on_photo(msg: types.Message, state: FSMContext):
    ug = get_user_group(msg.from_user.id)
    if not ug:
        await msg.answer("👥 Сначала вступи в группу или создай её — /start")
        return
    gid, gname = ug[0], ug[1]
    if not _is_leader(msg.from_user.id, gid):
        await msg.answer("📸 Загружать расписание и замены по фото может только лидер группы.\n"
                         "Перешли фото ему.")
        return

    if msg.photo:
        ph = msg.photo[-1]                     # самое большое разрешение
        file_id, media_type, size = ph.file_id, "image/jpeg", ph.file_size or 0
    else:
        doc = msg.document
        file_id, media_type, size = doc.file_id, doc.mime_type, doc.file_size or 0
        if media_type not in SUPPORTED_TYPES:
            await msg.answer("⚠️ Этот формат картинки не подходит. Пришли JPG или PNG "
                             "(или просто как фото, не файлом).")
            return
    if size > MAX_IMAGE_BYTES:
        await msg.answer("⚠️ Файл больше 5 МБ. Отправь его как фото (не файлом) — Telegram сожмёт.")
        return

    await state.clear()
    await _run_recognition(msg, state, gname, file_id, media_type)


# ─────────────────────────── кнопки превью ───────────────────────────

@router.callback_query(PhotoState.confirm, F.data.startswith("ph_date_"))
async def on_date(cb: types.CallbackQuery, state: FSMContext):
    chosen = cb.data.removeprefix("ph_date_")
    await state.update_data(ph_date=chosen)
    data = await state.get_data()
    await cb.message.edit_text(render_preview(data["ph_result"], chosen), parse_mode="HTML",
                               reply_markup=preview_kb(data["ph_result"], chosen))
    await cb.answer()


@router.callback_query(PhotoState.confirm, F.data == "ph_fix")
async def on_fix(cb: types.CallbackQuery, state: FSMContext):
    await state.set_state(PhotoState.correction)
    await cb.message.answer(
        "✏️ Напиши, что исправить. Например:\n"
        "<i>«во вторник 3 пара — Физра, а не Физика»</i>\n"
        "<i>«это замены на 12.11»</i>\n"
        "<i>«моя группа в таблице записана как ИСП-24»</i>",
        parse_mode="HTML")
    await cb.answer()


@router.message(PhotoState.correction, F.text)
async def on_correction(msg: types.Message, state: FSMContext):
    data = await state.get_data()
    ug = get_user_group(msg.from_user.id)
    if not ug or "ph_result" not in data:
        await state.clear()
        await msg.answer("⚠️ Сессия распознавания устарела, пришли фото заново.")
        return
    await _run_recognition(msg, state, ug[1], data["ph_file_id"], data["ph_media"],
                           previous=data["ph_result"], correction=msg.text.strip())


@router.callback_query(F.data == "ph_cancel")
async def on_cancel(cb: types.CallbackQuery, state: FSMContext):
    await state.clear()
    await cb.message.edit_reply_markup(reply_markup=None)
    await cb.message.answer("❌ Отменено, ничего не сохранил.")
    await cb.answer()


@router.callback_query(PhotoState.confirm, F.data == "ph_save")
async def on_save(cb: types.CallbackQuery, state: FSMContext):
    data = await state.get_data()
    result, chosen = data.get("ph_result"), data.get("ph_date")
    ug = get_user_group(cb.from_user.id)
    if not ug or not _is_leader(cb.from_user.id, ug[0]) or not result:
        await cb.answer("❌ Нет доступа", show_alert=True)
        return
    gid, gname = ug[0], ug[1]

    if result["kind"] == "schedule":
        rows = []
        for w in result["schedule"]["weeks"]:
            week_types = ["upper", "lower"] if w["week_type"] == "both" else [w["week_type"]]
            for d in w["days"]:
                for l in d["lessons"]:
                    subj = l["subject"].strip()
                    extra = ", ".join(p for p in (l["teacher"].strip(),
                                                  f"ауд. {l['room'].strip()}" if l["room"].strip() else "") if p)
                    if extra:
                        subj += f" ({extra})"
                    for wt in week_types:
                        rows.append((wt, d["weekday"], l["order"], subj))
        import_schedule(rows, gid)
        times = {t["order"]: (t["start"], t["end"]) for t in result["schedule"]["lesson_times"]}
        if times:
            save_lesson_times(times, gid)
        await state.clear()
        await cb.message.edit_reply_markup(reply_markup=None)
        await cb.message.answer(f"✅ Расписание сохранено для <b>{escape(gname)}</b>: {len(rows)} записей.",
                                parse_mode="HTML")
        await cb.answer("Сохранено")
        return

    # замены
    if not chosen:
        await cb.answer("Сначала выбери дату", show_alert=True)
        return
    changes = result["replacements"]["changes"]
    summary = "\n".join(format_change(c) for c in sorted(changes, key=lambda x: x["order"])) \
        or "Изменений нет"
    save_replacement_items(chosen, changes, summary, gid)
    await state.clear()
    await cb.message.edit_reply_markup(reply_markup=None)
    pretty = date.fromisoformat(chosen).strftime("%d.%m.%Y")
    await cb.answer("Сохранено")

    # Рассылаем группе обновлённый день
    day_text = build_day(gid, gname, date.fromisoformat(chosen), f"Замены на {pretty}")
    sent = 0
    for uid, _ in get_group_members(gid):
        if uid == cb.from_user.id or not day_text:
            continue
        try:
            await cb.bot.send_message(uid, day_text, parse_mode="HTML")
            sent += 1
        except Exception:
            pass
    await cb.message.answer(f"✅ Замены на <b>{pretty}</b> сохранены. Уведомил участников: {sent}.",
                            parse_mode="HTML")
