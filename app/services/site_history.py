"""纳管日志、指标的有界历史，以及 Agent 批次确认。"""

import asyncio
import hashlib
import json
import logging
import re
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete, select, tuple_

from app.config import get_settings
from app.db.base import SessionLocal
from app.db.models import SiteObservation, WebsiteProfile, _now
from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.services.cache import get_cache
from app.services.incident_service import lock_site
from app.services.maintenance_timeline import _utc_event_time, event_at
from app.services.support_evidence import redact

SOURCE = r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$"
ACCESS = re.compile(r'\b[A-Z]+ (/[^ \t"]*) HTTP/[\d.]+[" ]+(\d{3})\b')
NGINX_TIME = re.compile(r"\[(\d{2}/[A-Za-z]{3}/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4})\]")
SYSLOG_TIME = re.compile(r"^<\d{1,3}>\d+ (\S+)")
ELAPSED = re.compile(r"\belapsed=([\d.]+)s\b")
UPSTREAM_ADDR = re.compile(r'\bupstream_addr=(?:"([^"]*)"|(\S+))')
METRICS = ("cpu_pct", "mem_pct", "disk_pct")
RETENTION_DAYS = 7
COLLECT_PERIOD = 8
PURGE_PERIOD = 600
logger = logging.getLogger(__name__)


def _number(value, maximum):
    return value if type(value) in (int, float) and 0 <= value <= maximum else None


def _stamp(value):
    stamp = _utc_event_time(value)
    return stamp.replace(tzinfo=None) if stamp else None


def log_fields(text, received):
    value = {}
    if text.startswith("{"):
        try:
            parsed = json.loads(text)
            value = parsed if isinstance(parsed, dict) else {}
        except ValueError:
            pass
    path = value.get("path", "")
    status = value.get("status")
    duration = value.get("elapsed_ms")
    stamp = _stamp(value.get("timestamp") or value.get("@timestamp") or text.split(" ", 1)[0])
    if not stamp and (match := SYSLOG_TIME.match(text)):
        stamp = _stamp(match[1])
    if match := ACCESS.search(text):
        path, status = match[1], int(match[2])
    if not stamp and (match := NGINX_TIME.search(text)):
        try:
            stamp = datetime.strptime(match[1], "%d/%b/%Y:%H:%M:%S %z").astimezone(timezone.utc).replace(tzinfo=None)
        except ValueError:
            pass
    if match := ELAPSED.search(text):
        try:
            duration = float(match[1]) * 1000
        except ValueError:
            pass
    if stamp and stamp > received + timedelta(minutes=1):
        stamp = None
    path = path.split("?", 1)[0][:512] if isinstance(path, str) and path.startswith("/") else ""
    upstream = value.get("upstream_addr")
    if not upstream and (match := UPSTREAM_ADDR.search(text)):
        upstream = match[1] or match[2]
    return {
        "at": stamp or received, "path": redact(path)["text"],
        "status": status if type(status) is int and 100 <= status <= 599 else None,
        "elapsed_ms": _number(duration, 86_400_000),
        "data": {"clock": "log" if stamp else "received",
                 **({"upstream_addr": upstream[:256]} if isinstance(upstream, str) and upstream else {})},
    }


def append_batch(db, site, source, batch, records, *, agent=False):
    """调用方持有站点锁。提交日志与确认标记后，节点才能丢弃旧批次。"""
    config = site.data.get("history") or {}
    checkpoints = config.get("checkpoints", {})
    if agent and checkpoints.get(source) == batch:
        return 0
    now = _now()
    ids = [hashlib.sha256(f"{source}:{batch}:{index}".encode()).hexdigest() for index in range(len(records))]
    existing = set(db.scalars(select(SiteObservation.id).where(
        SiteObservation.site_id == site.id, SiteObservation.id.in_(ids),
    )))
    added = 0
    for row_id, row in zip(ids, records, strict=True):
        if row_id in existing:
            continue
        gap = row.get("gap")
        raw = gap or row.get("text", "")
        if not isinstance(raw, str) or not raw:
            continue
        text = redact(raw[:2048])["text"]
        fields = {"at": now} if gap else log_fields(text, now)
        if not gap and fields["at"] < now - timedelta(days=RETENTION_DAYS):
            continue
        db.add(SiteObservation(site_id=site.id, id=row_id, source=source, kind="gap" if gap else "log",
                               text=text, **fields))
        added += 1
    if agent:
        site.data = {**site.data, "history": {**config, "checkpoints": {**checkpoints, source: batch}}}
    db.commit()
    return added


def record_metrics(db, site_id, metrics, now, *, containers=()):
    bucket = now.replace(second=0, microsecond=0)
    key = "metric:" + bucket.isoformat()
    row = db.get(SiteObservation, (site_id, key))
    if row is None:
        values = {name: _number(metrics.get(name), 100) for name in METRICS}
        row = SiteObservation(site_id=site_id, id=key, kind="metric", source="host", at=now, data=values)
        db.add(row)
    observed = [entry for entry in containers if entry.get("instance_id") and entry.get("image_id")]
    samples = row.data.get("container_samples", [])
    if observed:
        row.data = {**row.data, "container_samples": [*samples, {"at": event_at(None, now), "containers": observed}][-12:]}


def observation_dict(row):
    return {"id": row.id, "kind": row.kind, "source": row.source, "at": event_at(None, row.at),
            "path": row.path, "status": row.status, "elapsed_ms": row.elapsed_ms, "text": row.text, "data": row.data}


def query(db, site_id, start, end, *, kind=None, source="", path="", status=None, keyword=""):
    rows = db.query(SiteObservation).filter(
        SiteObservation.site_id == site_id, SiteObservation.at >= start, SiteObservation.at < end,
    )
    if kind:
        rows = rows.filter(SiteObservation.kind == kind)
    if source:
        rows = rows.filter(SiteObservation.source == source)
    if path:
        rows = rows.filter(SiteObservation.path == path)
    if status is not None:
        rows = rows.filter(SiteObservation.status == status)
    if keyword:
        rows = rows.filter(SiteObservation.text.icontains(keyword, autoescape=True))
    return rows


def _save_poll(site_id, tenant_id, credential, source, previous, payload):
    with SessionLocal() as db:
        site = lock_site(db, site_id)
        if not site or site.tenant_id != tenant_id or site.deleted_at or credential != site.agent_token_hash:
            return
        config = site.data.get("history", {})
        if source not in config.get("sources", []) or config.get("checkpoints", {}).get(source) != previous:
            return
        unavailable = config.get("unavailable", {})
        if source in unavailable:
            site.data = {**site.data, "history": {**config, "unavailable": {
                key: value for key, value in unavailable.items() if key != source
            }}}
        records, batch = payload.get("records"), payload.get("batch")
        if (isinstance(batch, str) and re.fullmatch(r"[0-9a-f]{32}", batch)
                and isinstance(records, list) and 0 < len(records) <= 772 and all(isinstance(row, dict) for row in records)):
            append_batch(db, site, source, batch, records, agent=True)
            return batch
        if source in unavailable:
            db.commit()


def _record_gap(site_id, tenant_id, credential, source):
    with SessionLocal() as db:
        site = lock_site(db, site_id)
        if not site or site.tenant_id != tenant_id or site.deleted_at or credential != site.agent_token_hash:
            return
        config = site.data.get("history", {})
        unavailable = config.get("unavailable", {})
        if source not in config.get("sources", []) or source in unavailable:
            return
        from app.db.models import _uuid

        now = _now()
        stamp = event_at(None, now)
        site.data = {**site.data, "history": {**config, "unavailable": {**unavailable, source: stamp}}}
        db.add(SiteObservation(site_id=site_id, id=_uuid(), kind="gap", source=source, at=now,
                               text="Agent 未能读取此日志源，等待节点重连或文件恢复"))
        db.commit()


def _active_collectors():
    with SessionLocal() as db:
        return [(site.id, site.tenant_id, site.agent_token_hash, config)
                for site in db.query(WebsiteProfile).filter(
                    WebsiteProfile.agent_token_hash.is_not(None), WebsiteProfile.deleted_at.is_(None),
                    WebsiteProfile.data["history"].is_not(None),
                ) if (config := site.data.get("history")) and config.get("sources")]


async def collect_enabled():
    limit = asyncio.Semaphore(8)
    settings = get_settings()
    cache = get_cache(settings) if settings.needs_wss_relay else None

    async def collect(site_id, tenant_id, credential, config):
        async with limit:
            if cache is not None and not await asyncio.to_thread(
                cache.begin_window, f"opspilot:history:collect:{site_id}", COLLECT_PERIOD - 1,
            ):
                return
            for source in config["sources"]:
                previous = config.get("checkpoints", {}).get(source)
                for _ in range(3):
                    try:
                        result = await executor.execute_readonly(
                            tenant_id, site_id, "collect_log_history", {"source_id": source, "acknowledgement": previous},
                        )
                    except NodeUnavailable:
                        await asyncio.to_thread(_record_gap, site_id, tenant_id, credential, source)
                        break
                    accepted = await asyncio.to_thread(_save_poll, site_id, tenant_id, credential, source, previous, result)
                    if not accepted or accepted == previous:
                        break
                    previous = accepted

    await asyncio.gather(*(collect(*values) for values in await asyncio.to_thread(_active_collectors)))


def purge_expired():
    with SessionLocal() as db:
        cutoff = _now() - timedelta(days=RETENTION_DAYS)
        keys = select(SiteObservation.site_id, SiteObservation.id).where(SiteObservation.at < cutoff).limit(5000)
        db.execute(delete(SiteObservation).where(tuple_(SiteObservation.site_id, SiteObservation.id).in_(keys)))
        db.commit()


async def collect_forever():
    settings = get_settings()
    cache = get_cache(settings) if settings.needs_wss_relay else None
    next_purge = 0.0
    while True:
        try:
            await collect_enabled()
            if time.monotonic() >= next_purge:
                if cache is None or await asyncio.to_thread(cache.begin_window, "opspilot:history:purge", PURGE_PERIOD - 1):
                    await asyncio.to_thread(purge_expired)
                next_purge = time.monotonic() + PURGE_PERIOD
        except Exception:
            logger.exception("site_history_tick_failed")
        await asyncio.sleep(COLLECT_PERIOD)
