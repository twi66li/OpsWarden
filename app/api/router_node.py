"""只接收从站点主动发起的 WebSocket。"""

import asyncio
import hashlib
import hmac
import json
import logging
from typing import Literal

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from redis.exceptions import RedisError
from sqlalchemy import or_, update

from app.db.base import SessionLocal
from app.db.models import WebsiteProfile, _now
from app.executor.wss import NodeConnection, executor
from app.services.cache import RedisCache, get_cache

router = APIRouter()
ONLINE_TTL = 30
_EVENTS_KEY = "opspilot:agent:events"
_EVENTS_LIMIT = 1024
_local_node_events: asyncio.Queue = asyncio.Queue(maxsize=256)
logger = logging.getLogger(__name__)


def _push_node_event(cache, entry):
    pipe = cache.client.pipeline()
    pipe.lpush(_EVENTS_KEY, json.dumps(entry))
    pipe.ltrim(_EVENTS_KEY, 0, _EVENTS_LIMIT - 1)
    pipe.execute()


async def enqueue_node_event(cache, tenant_id, site_id, event):
    entry = (tenant_id, site_id, event)
    if isinstance(cache, RedisCache):
        try:
            await asyncio.to_thread(_push_node_event, cache, entry)
            return
        except RedisError:
            logger.warning("node_event_redis_enqueue_failed")
    if not _local_node_events.full():
        _local_node_events.put_nowait(entry)


async def drain_node_events(cache):
    if isinstance(cache, RedisCache):
        for _ in range(_EVENTS_LIMIT):
            try:
                entry = await asyncio.to_thread(cache.client.rpop, _EVENTS_KEY)
            except RedisError:
                logger.warning("node_event_redis_drain_failed")
                break
            if entry is None:
                break
            yield tuple(json.loads(entry))
    while not _local_node_events.empty():
        yield _local_node_events.get_nowait()


class ContainerState(BaseModel):
    name: str = Field(max_length=128)
    status: str = Field(max_length=32)
    exit_code: int = 0
    oom_killed: bool = False
    restarts: int = 0
    instance_id: str | None = Field(default=None, max_length=64)
    image_id: str | None = Field(default=None, max_length=128)
    created_at: str | None = Field(default=None, max_length=64)
    addresses: list[str] | None = Field(default=None, max_length=32)


class Heartbeat(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    ts: int
    metrics: dict[Literal["cpu_pct", "mem_pct", "disk_pct"], float]
    containers: list[ContainerState] = Field(max_length=64)


class NodeEvent(BaseModel):
    event_id: str = Field(min_length=1, max_length=80)
    kind: Literal["container_exited", "container_oom", "disk_high", "nginx_error"]
    target: str = Field(max_length=128)
    detail: dict = Field(default_factory=dict)


def online_key(site_id):
    return f"opspilot:agent:online:{site_id}"


def _authenticate(site_id, digest):
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        if not site or site.deleted_at or not hmac.compare_digest(site.agent_token_hash or "", digest):
            return None
        return site.tenant_id


def _heartbeat(site_id, digest, heartbeat):
    current = _now()
    with SessionLocal() as db:
        updated = db.execute(
            update(WebsiteProfile).where(
                WebsiteProfile.id == site_id, WebsiteProfile.agent_token_hash == digest, WebsiteProfile.deleted_at.is_(None),
            ).values(last_heartbeat_at=current, agent_status="online")
        ).rowcount
        if updated:
            from app.services.site_history import record_metrics

            record_metrics(db, site_id, heartbeat.metrics, current,
                           containers=[row.model_dump(exclude_none=True) for row in heartbeat.containers])
            get_cache().set(online_key(site_id), heartbeat.model_dump_json(exclude_none=True), ttl=ONLINE_TTL)
        db.commit()
    return current if updated else None


def _offline(site_id, digest, last_seen_at):
    with SessionLocal() as db:
        updated = db.execute(
            update(WebsiteProfile).where(
                WebsiteProfile.id == site_id, WebsiteProfile.agent_token_hash == digest,
                or_(WebsiteProfile.last_heartbeat_at.is_(None), WebsiteProfile.last_heartbeat_at <= last_seen_at),
            )
            .values(agent_status="offline")
        ).rowcount
        if updated:
            get_cache().set(online_key(site_id), "", ttl=0)
        db.commit()


@router.websocket("/ws/agent/{site_id}", name="node_socket")
async def node_socket(websocket: WebSocket, site_id: str):
    scheme, _, token = websocket.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not 30 <= len(token) <= 128:
        await websocket.close(code=1008)
        return
    digest = hashlib.sha256(token.encode()).hexdigest()
    async with executor.registration_lock:
        tenant_id = await asyncio.to_thread(_authenticate, site_id, digest)
        if not tenant_id:
            await websocket.close(code=1008)
            return
        key = (tenant_id, site_id)
        await executor.disconnect(key, code=1012)
        await websocket.accept()
        node = NodeConnection(websocket)
        executor.attach(key, node)
    last_heartbeat = asyncio.get_running_loop().time()
    last_seen_at = _now()
    try:
        if not await executor.publish_owner(key, node, ONLINE_TTL + 5):
            await websocket.close(code=1012)
            return
        while True:
            remaining = last_heartbeat + ONLINE_TTL - asyncio.get_running_loop().time()
            raw = await asyncio.wait_for(websocket.receive_text(), remaining)
            if len(raw.encode()) > 96_000:
                await websocket.close(code=1009)
                return
            frame = json.loads(raw)
            if not isinstance(frame, dict):
                raise ValueError
            kind = frame.get("type")
            if kind == "heartbeat":
                heartbeat = Heartbeat.model_validate(frame)
                seen_at = await asyncio.to_thread(_heartbeat, site_id, digest, heartbeat)
                if seen_at is None:
                    await websocket.close(code=1008)
                    return
                last_seen_at = seen_at
                last_heartbeat = asyncio.get_running_loop().time()
                if not await executor.publish_owner(key, node, ONLINE_TTL + 5, refresh=True):
                    await websocket.close(code=1012)
                    return
            elif kind == "rpc_response":
                if not await asyncio.to_thread(_authenticate, site_id, digest):
                    await websocket.close(code=1008)
                    return
                node.received(frame)
            elif kind == "event":
                cache = await asyncio.to_thread(get_cache)
                if not isinstance(cache, RedisCache) and _local_node_events.full():
                    continue
                if not await asyncio.to_thread(_authenticate, site_id, digest):
                    await websocket.close(code=1008)
                    return
                event = NodeEvent.model_validate(frame).model_dump()
                await enqueue_node_event(cache, tenant_id, site_id, event)
    except (WebSocketDisconnect, RuntimeError):
        pass
    except (TimeoutError, ValueError, ValidationError):
        await websocket.close(code=1008)
    finally:
        if executor.detach(key, node) and await executor.release_owner(key):
            await asyncio.to_thread(_offline, site_id, digest, last_seen_at)
