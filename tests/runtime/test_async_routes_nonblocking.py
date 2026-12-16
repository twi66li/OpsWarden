import asyncio
import json
import time
from contextvars import ContextVar
from itertools import pairwise
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import QueuePool

from app import container as container_module
from app.api import router_managed, router_site_operations
from app.auth.deps import AuthUser, authenticated_user, require_workspace_user
from app.db import base as db_base
from app.db.models import EncryptedCredential, WebsiteProfile
from app.services import managed_assist, managed_context, managed_setup
from app.services.cache import InMemoryCache

SLOW_IO = 0.25
MAX_LOOP_DELAY = 0.08
SITE_PATH = "/api/managed/sites/site"
SOURCE_PATH = SITE_PATH + "/operations/history/sources"


@pytest.fixture
def route_runtime(monkeypatch):
    engine = create_engine(
        "sqlite://", poolclass=QueuePool, pool_size=1, max_overflow=0, connect_args={"check_same_thread": False},
    )
    db_base.Base.metadata.create_all(engine, tables=[WebsiteProfile.__table__, EncryptedCredential.__table__])
    with Session(engine) as db:
        db.add(WebsiteProfile(id="site", tenant_id="tenant", user_id="owner", agent_token_hash="fixture",
                              data={"history": {"sources": ["nginx_access"]}}))
        db.commit()

    open_sessions = set()
    slow_queries = []
    slow_io_windows = []
    rpc_calls = []
    in_request = ContextVar("async_route_test_request", default=False)

    class TrackedSession(Session):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            open_sessions.add(self)

        def close(self):
            super().close()
            open_sessions.discard(self)

    factory = sessionmaker(engine, class_=TrackedSession)
    original_session = db_base.SessionLocal

    def session_for_request():
        return factory() if in_request.get() else original_session()

    for module in (db_base, router_managed, router_site_operations):
        monkeypatch.setattr(module, "SessionLocal", session_for_request)

    def delay_io():
        started = time.perf_counter()
        time.sleep(SLOW_IO)
        slow_io_windows.append((started, time.perf_counter()))

    @event.listens_for(engine, "before_cursor_execute")
    def slow_site_lookup(_conn, _cursor, statement, _params, _context, _many):
        if "FROM website_profiles" in statement:
            slow_queries.append(statement)
            delay_io()

    def assert_sessions_closed():
        assert not open_sessions
        assert engine.pool.checkedout() == 0

    async def execute_readonly(tenant_id, site_id, action, params):
        assert_sessions_closed()
        assert (tenant_id, site_id) == ("tenant", "site")
        rpc_calls.append((action, params))
        await asyncio.sleep(0.02)
        return {
            "inspect_site_topology": {"routes": [{"path": "/live"}]},
            "list_log_sources": {"sources": ["nginx_access", "nginx_error"]},
            "tail_log": {"text": "fixture"},
        }[action]

    executor = SimpleNamespace(execute_readonly=execute_readonly)
    for module in (router_managed, router_site_operations, managed_setup):
        monkeypatch.setattr(module, "executor", executor)

    cache = InMemoryCache()
    cache.set("opspilot:agent:online:site", json.dumps({"containers": [{"name": "app"}]}))
    original_cache = managed_context.get_cache
    monkeypatch.setattr(managed_context, "get_cache", lambda: cache if in_request.get() else original_cache())
    monkeypatch.setattr(managed_context, "query_metric_trend", lambda *_: {"series": {}})

    api = FastAPI()
    api.include_router(router_managed.router)
    api.include_router(router_site_operations.router)
    api.dependency_overrides[require_workspace_user] = lambda: AuthUser("owner", "owner", "tenant", "user")
    # 在计时前完成 FastAPI 的惰性路由解析。
    api.openapi()

    yield SimpleNamespace(api=api, in_request=in_request, slow_queries=slow_queries, rpc_calls=rpc_calls,
                          assert_sessions_closed=assert_sessions_closed, slow_io_windows=slow_io_windows, delay_io=delay_io)
    engine.dispose()


async def request_with_heartbeat(runtime, method, path, *, body=None):
    interval = 0.01
    stop = asyncio.Event()
    ticks = []

    async def heartbeat():
        ticks.append(time.perf_counter())
        while not stop.is_set():
            await asyncio.sleep(interval)
            ticks.append(time.perf_counter())

    async with AsyncClient(transport=ASGITransport(app=runtime.api), base_url="http://testserver") as client:
        heartbeat_task = asyncio.create_task(heartbeat())
        await asyncio.sleep(0)
        scope = runtime.in_request.set(True)
        try:
            response = await client.request(method, path, json=body)
        finally:
            runtime.in_request.reset(scope)
            stop.set()
            await heartbeat_task

    def max_delay(samples):
        return max((max(0.0, right - left - interval) for left, right in pairwise(samples)), default=0.0)

    assert runtime.slow_io_windows
    delay = max(max_delay([start, *(tick for tick in ticks if start < tick < end), end])
                for start, end in runtime.slow_io_windows)
    print(f"{method} {path} 慢 I/O 最大心跳延迟 {delay * 1000:.1f} ms，全请求 {max_delay(ticks) * 1000:.1f} ms")
    assert delay < MAX_LOOP_DELAY
    return response


@pytest.mark.parametrize(
    ("method", "path", "body", "field", "expected", "rpc_count"),
    [
        ("GET", SITE_PATH + "/inventory", None, "inventory_ready", True, 2),
        ("GET", SITE_PATH + "/logs?source_id=nginx_error", None, "text", "fixture", 1),
        ("POST", SITE_PATH + "/checkup", None, "nginx_error", "ok", 2),
        ("GET", SOURCE_PATH, None, "selected", ["nginx_access"], 1),
        ("PUT", SOURCE_PATH, {"sources": ["nginx_error"]}, "selected", ["nginx_error"], 1),
    ],
)
def test_slow_site_query_does_not_block_rpc_or_hold_database_session(
    route_runtime, method, path, body, field, expected, rpc_count,
):
    response = asyncio.run(request_with_heartbeat(route_runtime, method, path, body=body))
    assert response.status_code == 200, response.text
    result = response.json()[field]
    assert (result["status"] if field == "nginx_error" else result) == expected
    assert route_runtime.slow_queries and len(route_runtime.rpc_calls) == rpc_count
    route_runtime.assert_sessions_closed()


def test_guest_sse_releases_database_session_before_slow_redis_rate_limit(route_runtime, monkeypatch):
    rate_limit_keys = []

    def increment(key, ttl):
        route_runtime.assert_sessions_closed()
        rate_limit_keys.append(key)
        route_runtime.delay_io()
        return 1

    container = SimpleNamespace(cache=SimpleNamespace(incr_with_ttl=increment),
                                settings=SimpleNamespace(rate_limit_per_minute=30))
    original_container = container_module.get_container
    monkeypatch.setattr(container_module, "get_container",
                        lambda: container if route_runtime.in_request.get() else original_container())

    async def stream(*_args, **_kwargs):
        route_runtime.assert_sessions_closed()
        yield {"type": "token", "text": "你好"}
        yield {"type": "done"}

    monkeypatch.setattr(managed_assist, "stream", stream)
    route_runtime.api.dependency_overrides[authenticated_user] = lambda: AuthUser(
        "guest", "guest", "tenant", "guest", is_guest=True,
    )
    response = asyncio.run(request_with_heartbeat(route_runtime, "POST", "/api/managed/assist", body={"question": "你好"}))
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    frames = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert [frame["type"] for frame in frames] == ["token", "done"]
    assert len(rate_limit_keys) == 1 and rate_limit_keys[0].startswith("rl:guest-assist:guest:")
