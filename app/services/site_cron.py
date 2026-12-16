"""标准五段 Cron，按指定时区解释并以 UTC 保存计划时间。"""

from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo


def _field(field, minimum, maximum):
    result = set()
    for fragment in field.split(","):
        span, separator, step = fragment.partition("/")
        stride = int(step) if separator else 1
        if stride < 1:
            raise ValueError("Cron 步长必须大于零")
        if span == "*":
            start, end = minimum, maximum
        elif "-" in span:
            start, end = (int(value) for value in span.split("-", 1))
        else:
            start = int(span)
            end = maximum if separator else start
        if not minimum <= start <= end <= maximum:
            raise ValueError("Cron 字段超出范围")
        result.update(range(start, end + 1, stride))
    return sorted(result)


def next_occurrence(expression, zone, after):
    fields = expression.split()
    if len(fields) != 5:
        raise ValueError("请输入五段 Cron（分 时 日 月 周）")
    minute, hour, day, month, weekday = (
        _field(value, *bounds) for value, bounds in zip(
            fields, ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7)), strict=True,
        )
    )
    week = {value % 7 for value in weekday}
    tz = ZoneInfo(zone)
    after = after.replace(tzinfo=timezone.utc)
    date = after.astimezone(tz).date()
    for offset in range(365 * 5):
        candidate = date + timedelta(days=offset)
        if candidate.month not in month:
            continue
        day_match = candidate.day in day
        week_match = (candidate.weekday() + 1) % 7 in week
        matches = day_match and week_match if len(day) == 31 or len(week) == 7 else day_match or week_match
        if not matches:
            continue
        times = []
        for h in hour:
            for m in minute:
                wall = datetime.combine(candidate, time(h, m))
                for fold in (0, 1):
                    utc = wall.replace(tzinfo=tz, fold=fold).astimezone(timezone.utc)
                    if utc > after and utc.astimezone(tz).replace(tzinfo=None) == wall:
                        times.append(utc)
        if times:
            return min(times).replace(tzinfo=None)
    raise ValueError("Cron 在未来五年没有有效运行时间")
