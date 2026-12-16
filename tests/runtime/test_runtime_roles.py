import asyncio
import json
import os
from contextlib import nullcontext
from contextvars import ContextVar
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app import container as container_module
from app import main, worker
from app.api import router_health
from app.config import Settings
from app.db.base import Base
from app.db.models import ChatSession, Document, DocumentVersion, Tenant, User
from app.executor import wss
from app.executor.relay import RedisWSSRelay
from app.services import (
    background_runs,
    incident_notifications,
    ingestion_service,
    managed_approval,
    managed_monitor,
    official_library,
    site_automation,
    site_history,
    website_monitor,
)
from app.services import (
    cache as cache_module,
)
from app.services.cache import InMemoryCache


def track_background(monkeypatch, calls):
    for service in (ingestion_service, background_runs, website_monitor):
        name = service.__name__.rsplit(".", 1)[-1]
        monkeypatch.setattr(service, "start_worker", lambda *args, name=name: calls.append(("start", name)))
        monkeypatch.setattr(service, "stop_worker", lambda name=name: calls.append(("stop", name)))

    def tracked_loop(name):
        async def run(*_):
            calls.append(("run", name))
            try:
                await asyncio.Event().wait()
            finally:
                calls.append(("cancel", name))

        return run

    for service, name in (
        (managed_monitor, "run_monitor"),
        (managed_approval, "run_approvals"),
        (incident_notifications, "run_notifications"),
        (site_history, "collect_forever"),
        (site_automation, "run_operations"),
    ):
        monkeypatch.setattr(service, name, tracked_loop(name))


def test_api_role_starts_only_web_and_reports_worker_heartbeat(monkeypatch):
    settings = Settings(_env_file=None, runtime_role="api", visitor_enabled=False)
    cache = InMemoryCache()
    cache.client = SimpleNamespace(ping=lambda: True)
    vector = SimpleNamespace(count=lambda: 0, health=lambda: "memory")
    container = SimpleNamespace(settings=settings, cache=cache, vector_store=vector)
    db = MagicMock()
    calls = []
    track_background(monkeypatch, calls)
    relay = SimpleNamespace(start_relay=AsyncMock(), stop_relay=AsyncMock(), relay_ready=True)

    monkeypatch.setattr(main, "get_settings", lambda: settings)
    monkeypatch.setattr(main, "init_db", Mock())
    monkeypatch.setattr(main, "postgres_lock", Mock(return_value=nullcontext()))
    monkeypatch.setattr(main, "SessionLocal", lambda: nullcontext(db))
    monkeypatch.setattr(main, "_build_container", lambda: container)
    monkeypatch.setattr(main.kb_service, "warm_indexes", Mock())
    monkeypatch.setattr(official_library, "ensure_library", Mock())
    monkeypatch.setattr(container_module, "reset_container", Mock())
    monkeypatch.setattr(wss, "executor", relay)
    monkeypatch.setattr(router_health, "executor", relay)
    monkeypatch.setattr(router_health, "get_settings", lambda: settings)
    monkeypatch.setattr(router_health, "get_container", lambda: container)

    with TestClient(main.app) as api:
        response = api.get("/ready")
        assert response.status_code == 200
        checks = response.json()["checks"]
        assert checks["worker"] == "degraded" and checks["wss_relay"] == "ok"
        assert "ingestion_worker" not in checks
        cache.set(worker.WORKER_HEARTBEAT_KEY, "{}", ttl=30)
        assert api.get("/ready").json()["checks"]["worker"] == "ok"
        relay.relay_ready = False
        assert api.get("/ready").status_code == 503

    main.init_db.assert_called_once()
    main.postgres_lock.assert_called_once_with("opspilot:bootstrap")
    db.query.assert_not_called()
    relay.start_relay.assert_awaited_once_with(settings.redis_url, consume=True, required=True)
    relay.stop_relay.assert_awaited_once()
    assert calls == []


def test_worker_heartbeat_and_orderly_shutdown(monkeypatch):
    async def exercise():
        settings = Settings(_env_file=None, runtime_role="worker")
        alive = asyncio.Event()
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        calls = []
        heartbeat = {}

        def write_heartbeat(key, value, *, ttl):
            heartbeat.update(key=key, value=json.loads(value), ttl=ttl)
            loop.call_soon_threadsafe(alive.set)

        container = SimpleNamespace(settings=settings, cache=SimpleNamespace(set=write_heartbeat))
        relay = SimpleNamespace(start_relay=AsyncMock(), stop_relay=AsyncMock(side_effect=lambda: calls.append("relay")))
        track_background(monkeypatch, calls)
        monkeypatch.setattr(worker, "get_settings", lambda: settings)
        monkeypatch.setattr(main, "initialize_runtime", Mock())
        monkeypatch.setattr(container_module, "get_container", lambda: container)
        monkeypatch.setattr(container_module, "reset_container", lambda: calls.append("container"))
        monkeypatch.setattr(wss, "executor", relay)

        task = asyncio.create_task(worker.run_worker(stop))
        try:
            await asyncio.wait_for(alive.wait(), timeout=3)
        finally:
            stop.set()
            await asyncio.wait_for(task, timeout=3)

        assert heartbeat["key"] == worker.WORKER_HEARTBEAT_KEY and heartbeat["ttl"] == 30
        assert heartbeat["value"]["pid"] == os.getpid() and heartbeat["value"]["timestamp"] > 0
        main.initialize_runtime.assert_called_once_with(settings)
        relay.start_relay.assert_awaited_once_with(settings.redis_url, consume=False, required=True)
        started = ["ingestion_service", "background_runs", "website_monitor"]
        loops = ["run_monitor", "run_approvals", "run_notifications", "collect_forever", "run_operations"]
        assert calls[:3] == [("start", name) for name in started]
        assert calls[3:8] == [("run", name) for name in loops]
        assert set(calls[8:13]) == {("cancel", name) for name in loops}
        assert calls[13:] == [("stop", name) for name in reversed(started)] + ["relay", "container"]

    asyncio.run(exercise())


def test_workers_skip_occupied_monitor_and_history_windows(monkeypatch):
    settings = Settings(_env_file=None, runtime_role="worker")
    cache = InMemoryCache()
    container = SimpleNamespace(settings=settings, cache=cache)
    keys = (
        "opspilot:monitor:probe:site",
        "opspilot:monitor:incident:incident",
        "opspilot:monitor:reports",
        "opspilot:history:collect:site",
        "opspilot:history:purge",
    )
    for key in keys:
        assert cache.begin_window(key, 30)
    checked_windows = Mock(wraps=cache.begin_window)
    monkeypatch.setattr(cache, "begin_window", checked_windows)
    test_tick = ContextVar("test_tick", default=False)

    def patch_tick(module, name, replacement):
        original = getattr(module, name)

        def scoped(*args, **kwargs):
            return (replacement if test_tick.get() else original)(*args, **kwargs)

        monkeypatch.setattr(module, name, scoped)

    async def stop_after_tick(delay):
        if test_tick.get():
            raise asyncio.CancelledError
        await asyncio.sleep(delay)

    async_calls = SimpleNamespace(Semaphore=asyncio.Semaphore, to_thread=asyncio.to_thread,
                                  gather=asyncio.gather, sleep=stop_after_tick)
    monkeypatch.setattr(managed_monitor, "asyncio", async_calls)
    monkeypatch.setattr(site_history, "asyncio", async_calls)
    patch_tick(managed_monitor, "_target_urls", lambda: [("site", "https://site.test")])
    patch_tick(managed_monitor, "_sites_with_work", lambda after: [("incident", "site", "tenant", "站点", "rule")])
    patch_tick(site_history, "get_settings", lambda: settings)
    patch_tick(site_history, "get_cache", lambda _: cache)
    patch_tick(site_history, "_active_collectors", lambda: [("site", "tenant", "fixture", {"sources": ["nginx"]})])
    blocked = [Mock(), AsyncMock(), Mock(), AsyncMock(), Mock()]
    patch_tick(managed_monitor, "probe_url", blocked[0])
    patch_tick(managed_monitor, "_advance", blocked[1])
    patch_tick(managed_monitor, "run_due_reports", blocked[2])
    patch_tick(wss.executor, "execute_readonly", blocked[3])
    patch_tick(site_history, "purge_expired", blocked[4])

    async def exercise():
        test_tick.set(True)
        with pytest.raises(asyncio.CancelledError):
            await managed_monitor.run_monitor(container)
        with pytest.raises(asyncio.CancelledError):
            await site_history.collect_forever()

    asyncio.run(exercise())
    assert [call.args[0] for call in checked_windows.call_args_list] == list(keys)
    for action in blocked:
        action.assert_not_called()


def test_required_relay_fails_when_redis_is_unavailable(monkeypatch):
    client = SimpleNamespace(ping=AsyncMock(side_effect=RedisConnectionError), aclose=AsyncMock())
    sync_client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(RedisWSSRelay, "from_url", lambda instance_id, *_: RedisWSSRelay(instance_id, client, sync_client))

    async def exercise():
        executor = wss.WSSAgentExecutor()
        with pytest.raises(RuntimeError, match="当前部署要求 Redis 可用以启用跨进程 WSS 转发"):
            await executor.start_relay("redis://fixture", required=True)
        assert not executor.relay_ready

    asyncio.run(exercise())
    client.aclose.assert_awaited_once()
    sync_client.close.assert_called_once()


def test_split_role_requires_shared_storage_in_production_and_redis(monkeypatch):
    monkeypatch.delenv("RUNTIME_ROLE", raising=False)
    assert not Settings(_env_file=None).needs_wss_relay
    monkeypatch.setenv("RUNTIME_ROLE", "worker")
    settings = Settings(_env_file=None)
    assert settings.runtime_role == "worker" and settings.needs_wss_relay
    with pytest.raises(ValidationError, match="共享 PostgreSQL"):
        Settings(_env_file=None, app_env="production", database_url="sqlite://")

    monkeypatch.setattr(cache_module, "_cache_instance", InMemoryCache())
    monkeypatch.setattr(cache_module.RedisCache, "__init__", Mock(side_effect=RedisConnectionError))
    with pytest.raises(RuntimeError, match="要求 Redis 可用"):
        cache_module.get_cache(settings)


def test_api_enqueues_work_for_remote_worker_without_local_threads(monkeypatch):
    engine = create_engine("sqlite://")
    try:
        Base.metadata.create_all(engine)
        factory = sessionmaker(engine)
        with factory.begin() as db:
            db.add_all([
                Tenant(id="tenant", name="租户"),
                User(id="user", tenant_id="tenant", username="user", password_hash="fixture"),
                ChatSession(id="session", tenant_id="tenant", user_id="user"),
                Document(id="doc", tenant_id="tenant", title="说明", content=""),
                DocumentVersion(id="version", tenant_id="tenant", doc_id="doc", number=1,
                                filename="manual.pdf", content_hash="fixture", original_path="/data/manual.pdf"),
            ])
        settings = Settings(_env_file=None, runtime_role="api")
        container = SimpleNamespace(settings=settings)
        body = SimpleNamespace(session_id="session", message="检查服务", request_id="role-request", workflow="auto")
        user = SimpleNamespace(tenant_id="tenant")
        monkeypatch.setattr(background_runs, "_worker", None)
        monkeypatch.setattr(background_runs, "_resolve_session_factory", lambda session_factory=None: session_factory or factory)
        monkeypatch.setattr(ingestion_service, "_worker", None)

        run_id = background_runs.enqueue(container, user, body)
        assert background_runs.enqueue(container, user, body) == run_id
        assert ingestion_service.enqueue("version", container, session_factory=factory) == "version"
        assert background_runs.claim_run_by_id(run_id, "remote", session_factory=factory) is not None
        assert ingestion_service.claim_version_by_id("version", "remote", session_factory=factory) is not None
    finally:
        engine.dispose()
