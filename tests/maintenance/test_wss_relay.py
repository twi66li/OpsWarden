import asyncio
import json
import threading
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from redis.exceptions import ConnectionError as RedisConnectionError

from app.api import router_node
from app.executor import NodeUnavailable, relay, wss
from app.executor.relay import RedisWSSRelay, owner_key
from app.services.cache import InMemoryCache, RedisCache

SITE = ("tenant-a", "site-a")
OWNER_TTL = router_node.ONLINE_TTL + 5


class Pipeline:
    def __init__(self, redis):
        self.redis = redis
        self.commands = []

    def __getattr__(self, name):
        def queue(*args):
            self.commands.append((name, args))

        return queue

    def execute(self):
        with self.redis.ready:
            self.redis.ping()
            for name, args in self.commands:
                getattr(self.redis, name)(*args)
            self.redis.ready.notify_all()


class MemoryRedis:
    def __init__(self):
        self.ready = threading.Condition()
        self.values = {}
        self.lists = defaultdict(deque)
        self.ttls = {}
        self.sync_pops = []
        self.available = True

    def ping(self):
        if not self.available:
            raise RedisConnectionError("fixture Redis unavailable")
        return True

    def close(self):
        pass

    def get(self, key):
        with self.ready:
            self.ping()
            return self.values.get(key)

    def set(self, key, value, *, ex):
        with self.ready:
            self.ping()
            self.values[key] = value
            self.ttls[key] = ex
            return True

    def eval(self, script, key_count, key, instance_id, *args):
        assert key_count == 1 and "redis.call('GET', KEYS[1])" in script
        assert "return 1" in script and script.strip().endswith("return 0")
        with self.ready:
            owner = self.get(key)
            if "redis.call('DEL'" in script:
                assert "if owner == ARGV[1] then" in script
                if owner == instance_id:
                    del self.values[key]
                    del self.ttls[key]
                return int(owner is None or owner == instance_id)
            assert "if not owner or owner == ARGV[1] then" in script
            if owner is None or owner == instance_id:
                self.set(key, instance_id, ex=args[0])
                return 1
            return 0

    def pipeline(self):
        return Pipeline(self)

    def rpush(self, key, value):
        self.lists[key].append(value)

    def lpush(self, key, value):
        self.lists[key].appendleft(value)

    def ltrim(self, key, start, end):
        self.lists[key] = deque(list(self.lists[key])[start:end + 1])

    def expire(self, key, ttl):
        self.ttls[key] = ttl

    def rpop(self, key):
        with self.ready:
            self.ping()
            return self.lists[key].pop() if self.lists[key] else None

    def _pop_request(self, key):
        with self.ready:
            self.ping()
            return (key, self.lists[key].popleft()) if self.lists[key] else None

    def blpop(self, key, timeout):
        with self.ready:
            self.sync_pops.append((key, threading.get_ident()))
            self.ready.wait_for(lambda: self.lists[key], timeout=timeout)
            return self._pop_request(key)

    def async_client(self):
        async def blpop(key, timeout):
            try:
                async with asyncio.timeout(timeout):
                    while True:
                        if item := self._pop_request(key):
                            return item
                        await asyncio.sleep(0.001)
            except TimeoutError:
                return None

        def pipeline():
            pipe = self.pipeline()
            return SimpleNamespace(rpush=pipe.rpush, expire=pipe.expire, execute=AsyncMock(side_effect=pipe.execute))

        return SimpleNamespace(
            ping=AsyncMock(side_effect=self.ping), aclose=AsyncMock(), get=AsyncMock(side_effect=self.get),
            set=AsyncMock(side_effect=self.set), eval=AsyncMock(side_effect=self.eval), blpop=blpop, pipeline=pipeline,
        )


class Socket:
    def __init__(self, *, respond=True):
        self.respond = respond
        self.frames = []
        self.sent = asyncio.Event()
        self.closed = asyncio.Event()
        self.close_code = None
        self.connection = wss.NodeConnection(self)

    async def send_text(self, raw):
        frame = json.loads(raw)
        self.frames.append(frame)
        self.sent.set()
        if self.respond is not None:
            self.connection.received({"req_id": frame["req_id"], "ok": self.respond, "data": frame["params"]})

    async def close(self, code):
        self.close_code = code
        self.closed.set()


@asynccontextmanager
async def relay_pair(monkeypatch, *, timeout=1):
    redis = MemoryRedis()
    monkeypatch.setattr(
        RedisWSSRelay, "from_url", lambda instance_id, url, timeout: RedisWSSRelay(instance_id, redis.async_client(), redis),
    )
    owner = wss.WSSAgentExecutor(timeout=timeout)
    caller = wss.WSSAgentExecutor(timeout=timeout)
    await owner.start_relay("redis://fixture")
    await caller.start_relay("redis://fixture", consume=False)
    try:
        yield redis, owner, caller
    finally:
        await caller.stop_relay()
        await owner.stop_relay()


async def attach(executor, socket):
    executor.attach(SITE, socket.connection)
    assert await executor.publish_owner(SITE, socket.connection, OWNER_TTL)


def test_relay_routes_readonly_and_preserves_remediation_checks(monkeypatch):
    async def exercise():
        async with relay_pair(monkeypatch) as (redis, owner, caller):
            socket = Socket()
            await attach(owner, socket)
            assert owner.instance_id != caller.instance_id
            assert redis.get(owner_key(*SITE)) == owner.instance_id
            redis.ttls[owner_key(*SITE)] = 1
            assert await owner.publish_owner(SITE, socket.connection, OWNER_TTL, refresh=True)
            assert redis.ttls[owner_key(*SITE)] == OWNER_TTL

            checked = []
            monkeypatch.setattr(wss, "check_dispatch", lambda *key: checked.append(key))
            assert await caller.execute_readonly(*SITE, "tail_log", {"lines": 5}) == {"lines": 5}
            approval = {"signature": "fixture-only", "id": "approval-1"}
            args = {"target": "app"}
            assert await caller.execute_remediation(*SITE, "restart_container", args, approval) == args
            assert socket.frames[1]["approval"] == approval
            assert checked == [SITE]
            assert [ttl for key, ttl in redis.ttls.items() if key.startswith("opspilot:wss:reply:")] == [30, 30]
            assert redis.ttls[f"opspilot:wss:req:{owner.instance_id}"] == 60
            with pytest.raises(NodeUnavailable, match="未连接"):
                await caller.execute_readonly("tenant-b", SITE[1], "tail_log", {})
            with pytest.raises(ValueError, match="审批"):
                await caller.execute_remediation(*SITE, "restart_container", args, None)

            def blocked(*_):
                raise HTTPException(423, "全局只读急停")

            monkeypatch.setattr(wss, "check_dispatch", blocked)
            with pytest.raises(HTTPException) as exc:
                await caller.execute_remediation(*SITE, "restart_container", args, approval)
            assert (exc.value.status_code, exc.value.detail) == (423, "全局只读急停")
            assert len(socket.frames) == 2

            redis.available = False
            assert await owner.execute_readonly(*SITE, "tail_log", {}) == {}
            with pytest.raises(NodeUnavailable, match="转发不可用"):
                await caller.execute_readonly(*SITE, "tail_log", {})

    asyncio.run(exercise())


@pytest.mark.parametrize("response, message", [(False, "拒绝"), (None, "超时")])
def test_relay_reports_rejection_and_timeout(monkeypatch, response, message):
    async def exercise():
        socket = Socket(respond=response)
        async with relay_pair(monkeypatch, timeout=0.25) as (_, owner, caller):
            await attach(owner, socket)
            with pytest.raises(NodeUnavailable, match=message):
                await caller.execute_readonly(*SITE, "tail_log", {})
        assert socket.frames and not socket.connection.pending

    asyncio.run(exercise())


def test_relay_reports_remote_disconnect_during_rpc(monkeypatch):
    async def exercise():
        async with relay_pair(monkeypatch) as (_, owner, caller):
            socket = Socket(respond=None)
            await attach(owner, socket)
            result = asyncio.create_task(caller.execute_readonly(*SITE, "tail_log", {}))
            await asyncio.wait_for(socket.sent.wait(), timeout=1)
            await owner.disconnect(SITE)
            with pytest.raises(NodeUnavailable, match="断开"):
                await result
            assert not socket.connection.pending

    asyncio.run(exercise())


def test_reply_timeout_never_sends_zero_to_redis(monkeypatch):
    monkeypatch.setattr(relay, "time", SimpleNamespace(time=lambda: 100))
    assert relay._reply_timeout({"deadline": 100.0001}) == 0.05
    assert relay._reply_timeout({"deadline": 100.1234}) == 0.123
    with pytest.raises(NodeUnavailable, match="超时"):
        relay._reply_timeout({"deadline": 100})


def test_worker_thread_calls_remote_agent_with_sync_redis(monkeypatch):
    async def exercise():
        async with relay_pair(monkeypatch) as (redis, owner, worker):
            await attach(owner, Socket())
            args = {"lines": 3}
            assert await asyncio.to_thread(worker.read_from_thread, *SITE, "tail_log", args) == args
            [(key, thread)] = redis.sync_pops
            assert key.startswith("opspilot:wss:reply:") and thread != threading.get_ident()
            assert not worker.nodes

    asyncio.run(exercise())


@pytest.mark.parametrize("reconnect", [False, True])
def test_remote_disconnect_only_releases_its_own_route(monkeypatch, reconnect):
    async def exercise():
        async with relay_pair(monkeypatch) as (redis, owner, caller):
            old = Socket()
            await attach(owner, old)
            await caller.disconnect(SITE, code=1012)
            if reconnect:
                await attach(caller, Socket())
                assert not await owner.publish_owner(SITE, old.connection, OWNER_TTL, refresh=True)
            await asyncio.wait_for(old.closed.wait(), timeout=1)
            assert old.close_code == 1012 and SITE not in owner.nodes
            assert redis.get(owner_key(*SITE)) == (caller.instance_id if reconnect else None)

    asyncio.run(exercise())


def test_shared_node_events_are_bounded_fifo_with_local_fallback(monkeypatch):
    async def exercise():
        redis = MemoryRedis()
        writer, reader = RedisCache.__new__(RedisCache), RedisCache.__new__(RedisCache)
        writer.client = reader.client = redis
        for index in range(1025):
            await router_node.enqueue_node_event(writer, *SITE, {"event_id": str(index)})
        monkeypatch.setattr(router_node, "_local_node_events", asyncio.Queue(maxsize=256))
        events = [entry async for entry in router_node.drain_node_events(reader)]
        assert events == [(*SITE, {"event_id": str(index)}) for index in range(1, 1025)]
        assert not [entry async for entry in router_node.drain_node_events(writer)]

        redis.available = False
        await router_node.enqueue_node_event(writer, *SITE, {"event_id": "local"})
        assert [entry async for entry in router_node.drain_node_events(InMemoryCache())] == [
            (*SITE, {"event_id": "local"}),
        ]

    asyncio.run(exercise())
