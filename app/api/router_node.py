"""只接收从站点主动发起的 WebSocket。"""

import asyncio
import hashlib
import hmac
import json
from typing import Literal

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import update

from app.db.base import SessionLocal
from app.db.models import WebsiteProfile, _now
from app.executor.wss import NodeConnection, executor
from app.services.cache import get_cache

router = APIRouter()
ONLINE_TTL = 30
node_events: asyncio.Queue = asyncio.Queue(maxsize=256)


class ContainerState(BaseModel):
    name: str = Field(max_length=128)
    status: str = Field(max_length=32)
    exit_code: int = 0
    oom_killed: bool = False
    restarts: int = 0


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

            record_metrics(db, site_id, heartbeat.metrics, current)
            get_cache().set(online_key(site_id), heartbeat.model_dump_json(), ttl=ONLINE_TTL)
        db.commit()
    return bool(updated)


def _offline(site_id, digest):
    with SessionLocal() as db:
        updated = db.execute(
            update(WebsiteProfile).where(WebsiteProfile.id == site_id, WebsiteProfile.agent_token_hash == digest)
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
    try:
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
                if not await asyncio.to_thread(_heartbeat, site_id, digest, heartbeat):
                    await websocket.close(code=1008)
                    return
                last_heartbeat = asyncio.get_running_loop().time()
            elif kind == "rpc_response":
                if not await asyncio.to_thread(_authenticate, site_id, digest):
                    await websocket.close(code=1008)
                    return
                node.received(frame)
            elif kind == "event" and not node_events.full():
                if not await asyncio.to_thread(_authenticate, site_id, digest):
                    await websocket.close(code=1008)
                    return
                event = NodeEvent.model_validate(frame).model_dump()
                node_events.put_nowait((tenant_id, site_id, event))
    except (WebSocketDisconnect, RuntimeError):
        pass
    except (TimeoutError, ValueError, ValidationError):
        await websocket.close(code=1008)
    finally:
        if executor.detach(key, node):
            await asyncio.to_thread(_offline, site_id, digest)
