"""通过 Redis 把限时 RPC 交给持有站点 WebSocket 的进程。"""

import asyncio
import json
import logging
import time
import uuid

import redis
from fastapi import HTTPException
from redis import asyncio as async_redis
from redis.asyncio.retry import Retry as AsyncRetry
from redis.backoff import NoBackoff
from redis.exceptions import RedisError
from redis.retry import Retry

from app.executor import NodeUnavailable

logger = logging.getLogger(__name__)
NOT_CONNECTED = "站点 Agent 未连接到当前控制面"
TIMED_OUT = "站点 Agent 调用超时"
RELAY_UNAVAILABLE = "站点 Agent 转发不可用"
_OWNER_IO_TIMEOUT = 2
_REQUEST_TTL = 60
_REPLY_TTL = 30
_MAX_IN_FLIGHT = 64

_REFRESH_OWNER = """
local owner = redis.call('GET', KEYS[1])
if not owner or owner == ARGV[1] then
    redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
    return 1
end
return 0
"""
_RELEASE_OWNER = """
local owner = redis.call('GET', KEYS[1])
if owner == ARGV[1] then
    redis.call('DEL', KEYS[1])
    return 1
end
if not owner then
    return 1
end
return 0
"""


def owner_key(tenant_id, site_id):
    return f"opspilot:agent:owner:{tenant_id}:{site_id}"


def _request_key(instance_id):
    return f"opspilot:wss:req:{instance_id}"


def _push(client, key, message, ttl):
    pipe = client.pipeline()
    pipe.rpush(key, json.dumps(message))
    pipe.expire(key, ttl)
    return pipe


def _rpc(key, action, params, approval, timeout):
    return {
        "op": "rpc", "tenant_id": key[0], "site_id": key[1], "action": action,
        "params": params, "approval": approval, "deadline": time.time() + timeout,
        "reply_key": f"opspilot:wss:reply:{uuid.uuid4().hex}",
    }


def _reply_timeout(message):
    remaining = message["deadline"] - time.time()
    if remaining <= 0:
        raise NodeUnavailable(TIMED_OUT)
    # BLPOP 将 0 解释为无限等待。
    return max(0.05, round(remaining, 3))


def _result(reply):
    if reply is None:
        raise NodeUnavailable(TIMED_OUT)
    message = json.loads(reply[1])
    if message.get("status_code") is not None:
        raise HTTPException(message["status_code"], message["detail"], message.get("headers"))
    if "error" in message:
        raise NodeUnavailable(message["error"])
    return message["data"]


class RedisWSSRelay:
    def __init__(self, instance_id, client, sync_client):
        self.instance_id = instance_id
        self.client = client
        self.sync_client = sync_client
        self.consumer = None

    @classmethod
    def from_url(cls, instance_id, url, timeout):
        options = {"decode_responses": True, "socket_connect_timeout": _OWNER_IO_TIMEOUT}
        # 连接丢失时不重发可能已经入队的变更指令。
        client = async_redis.Redis.from_url(
            url, **options, socket_timeout=max(timeout, 50) + 2, retry=AsyncRetry(NoBackoff(), 0),
        )
        sync_client = redis.Redis.from_url(url, **options, socket_timeout=timeout + 2, retry=Retry(NoBackoff(), 0))
        return cls(instance_id, client, sync_client)

    async def start(self, dispatch):
        try:
            async with asyncio.timeout(_OWNER_IO_TIMEOUT):
                await self.client.ping()
        except (RedisError, TimeoutError):
            logger.warning("wss_relay_redis_unavailable")
            await self.close()
            return False
        if dispatch is not None:
            self.consumer = asyncio.create_task(self._consume(dispatch), name="wss-redis-relay")
        return True

    async def close(self):
        if self.consumer is not None:
            self.consumer.cancel()
            await asyncio.gather(self.consumer, return_exceptions=True)
        await self.client.aclose()
        await asyncio.to_thread(self.sync_client.close)

    async def publish_owner(self, key, ttl, *, refresh):
        try:
            async with asyncio.timeout(_OWNER_IO_TIMEOUT):
                if refresh:
                    return bool(await self.client.eval(_REFRESH_OWNER, 1, owner_key(*key), self.instance_id, ttl))
                await self.client.set(owner_key(*key), self.instance_id, ex=ttl)
        except (RedisError, TimeoutError):
            logger.warning("wss_relay_owner_publish_failed")
        return True

    async def release_owner(self, key):
        try:
            async with asyncio.timeout(_OWNER_IO_TIMEOUT):
                return bool(await self.client.eval(_RELEASE_OWNER, 1, owner_key(*key), self.instance_id))
        except (RedisError, TimeoutError):
            logger.warning("wss_relay_owner_release_failed")
            return True

    def _remote_queue(self, owner):
        if not owner or owner == self.instance_id:
            raise NodeUnavailable(NOT_CONNECTED)
        return _request_key(owner)

    async def call(self, key, action, params, approval, timeout):
        message = _rpc(key, action, params, approval, timeout)
        try:
            async with asyncio.timeout(timeout + 0.5):
                queue = self._remote_queue(await self.client.get(owner_key(*key)))
                await _push(self.client, queue, message, _REQUEST_TTL).execute()
                reply = await self.client.blpop(message["reply_key"], timeout=_reply_timeout(message))
        except TimeoutError:
            raise NodeUnavailable(TIMED_OUT) from None
        except RedisError:
            raise NodeUnavailable(RELAY_UNAVAILABLE) from None
        return _result(reply)

    def call_from_thread(self, key, action, params, timeout):
        message = _rpc(key, action, params, None, timeout)
        try:
            queue = self._remote_queue(self.sync_client.get(owner_key(*key)))
            _push(self.sync_client, queue, message, _REQUEST_TTL).execute()
            reply = self.sync_client.blpop(message["reply_key"], timeout=_reply_timeout(message))
        except RedisError:
            raise NodeUnavailable(RELAY_UNAVAILABLE) from None
        return _result(reply)

    async def disconnect(self, key, code):
        try:
            async with asyncio.timeout(_OWNER_IO_TIMEOUT):
                owner = await self.client.get(owner_key(*key))
                if owner and owner != self.instance_id:
                    message = {"op": "disconnect", "tenant_id": key[0], "site_id": key[1], "code": code,
                               "deadline": time.time() + 5}
                    await _push(self.client, _request_key(owner), message, _REQUEST_TTL).execute()
        except (RedisError, TimeoutError):
            logger.warning("wss_relay_disconnect_failed")

    async def _consume(self, dispatch):
        pending = set()
        try:
            while True:
                if len(pending) >= _MAX_IN_FLIGHT:
                    await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                try:
                    item = await self.client.blpop(_request_key(self.instance_id), timeout=1)
                except RedisError:
                    logger.warning("wss_relay_consumer_redis_unavailable")
                    await asyncio.sleep(1)
                    continue
                if item is not None:
                    task = asyncio.create_task(self._handle(item[1], dispatch))
                    pending.add(task)
                    task.add_done_callback(pending.discard)
        finally:
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

    async def _handle(self, raw, dispatch):
        try:
            request = json.loads(raw)
            remaining = request["deadline"] - time.time()
        except (ValueError, KeyError, TypeError):
            logger.warning("wss_relay_invalid_request")
            return
        try:
            if remaining <= 0:
                raise TimeoutError
            async with asyncio.timeout(remaining):
                if request["op"] == "rpc":
                    owner = await self.client.get(owner_key(request["tenant_id"], request["site_id"]))
                    if owner != self.instance_id:
                        raise NodeUnavailable(NOT_CONNECTED)
                result = {"data": await dispatch(request)}
        except TimeoutError:
            result = {"error": TIMED_OUT}
        except NodeUnavailable as exc:
            result = {"error": str(exc)}
        except HTTPException as exc:
            result = {"status_code": exc.status_code, "detail": exc.detail, "headers": exc.headers}
        except Exception as exc:
            logger.warning("wss_relay_dispatch_failed type=%s", type(exc).__name__)
            result = {"error": RELAY_UNAVAILABLE}
        if reply_key := request.get("reply_key"):
            try:
                async with asyncio.timeout(_OWNER_IO_TIMEOUT):
                    await _push(self.client, reply_key, result, _REPLY_TTL).execute()
            except (RedisError, TimeoutError):
                logger.warning("wss_relay_reply_failed")
