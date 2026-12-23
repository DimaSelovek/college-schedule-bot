from apscheduler.schedulers.asyncio import AsyncIOScheduler
from datetime import datetime, date
from db import get_users, get_user_group
from day_view import build_day

scheduler = AsyncIOScheduler()


def start_scheduler(bot):
    if not scheduler.running:
        scheduler.add_job(send_all, "interval", minutes=1, args=[bot])
        scheduler.start()
        print("Планировщик запущен!")


async def send_all(bot):
    now = datetime.now().strftime("%H:%M")

    for user_id, time in get_users():
        if time != now:
            continue

        ug = get_user_group(user_id)
        if not ug:
            continue
        group_id, group_name = ug[0], ug[1]

        # Расписание на сегодня с уже применёнными заменами
        text = build_day(group_id, group_name, date.today(), "Расписание на сегодня")
        if not text:
            continue

        try:
            await bot.send_message(user_id, text, parse_mode="HTML")
        except Exception as e:
            print(f"Ошибка отправки расписания {user_id}: {e}")
