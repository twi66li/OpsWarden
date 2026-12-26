"""控制面的站点连接与限时 RPC。"""

import asyncio
import json
import os
import uuid
from contextlib import suppress
from dataclasses import dataclass, field

from fastapi import WebSocket

from app.executor import NodeExecutor, NodeUnavailable
from app.executor.relay import NOT_CONNECTED, TIMED_OUT, RedisWSSRelay
from app.services.managed_guardrails import check_dispatch

READ_ACTIONS = {
    "get_host_metrics", "list_containers", "tail_log", "inspect_site_topology",
    "query_nginx_slow_summary", "get_action_state",
    "collect_log_history", "list_log_sources",
    "tail_container_logs", "get_container_stats", "inspect_recent_changes", "probe_upstream",
}
WRITE_ACTIONS = {"restart_container", "reload_nginx_safe", "rollback_container", "cleanup_temp_logs", "restore_snapshot"}


@dataclass
class NodeConnection:
    socket: WebSocket
    pending: dict[str, asyncio.Future] = field(default_factory=dict)
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    loop: asyncio.AbstractEventLoop = field(default_factory=asyncio.get_running_loop)

    def received(self, frame):
        request_id = frame.get("req_id")
        future = self.pending.get(request_id) if isinstance(request_id, str) else None
        if future is not None and not future.done():
            future.set_result(frame)

    def disconnected(self):
        for future in self.pending.values():
            if not future.done():
                future.set_exception(NodeUnavailable("站点连接已关闭"))


class WSSAgentExecutor(NodeExecutor):
    def __init__(self, timeout=15):
        self.timeout = timeout
        self.nodes: dict[tuple[str, str], NodeConnection] = {}
        self.registration_lock = asyncio.Lock()
        self._instance_token = uuid.uuid4().hex
        self._relay: RedisWSSRelay | None = None
        self._owner_lock = asyncio.Lock()

    @property
    def instance_id(self):
        return f"{os.getpid()}-{self._instance_token}"

    @property
    def relay_ready(self):
        relay = self._relay
        return relay is not None and (relay.consumer is None or not relay.consumer.done())

    async def start_relay(self, redis_url, *, consume=True, required=False):
        if self._relay is None:
            relay = RedisWSSRelay.from_url(self.instance_id, redis_url, self.timeout)
            if await relay.start(self._dispatch_relay if consume else None):
                self._relay = relay
            elif required:
                raise RuntimeError("当前部署要求 Redis 可用以启用跨进程 WSS 转发")

    async def stop_relay(self):
        relay, self._relay = self._relay, None
        if relay is not None:
            await relay.close()

    async def publish_owner(self, key, connection, ttl, *, refresh=False):
        relay = self._relay
        if relay is None:
            return True
        async with self._owner_lock:
            if self.nodes.get(key) is not connection:
                return False
            return await relay.publish_owner(key, ttl, refresh=refresh)

    async def release_owner(self, key):
        relay = self._relay
        if relay is None:
            return True
        async with self._owner_lock:
            if key in self.nodes:
                return False
            return await relay.release_owner(key)

    def attach(self, key, connection):
        old = self.nodes.get(key)
        self.nodes[key] = connection
        return old

    def detach(self, key, connection):
        connection.disconnected()
        if self.nodes.get(key) is connection:
            self.nodes.pop(key)
            return True
        return False

    async def disconnect(self, key, code=1008):
        if not await self._disconnect_local(key, code) and self._relay is not None:
            await self._relay.disconnect(key, code)

    async def _disconnect_local(self, key, code):
        connection = self.nodes.pop(key, None)
        if connection is None:
            return False
        connection.disconnected()
        await self.release_owner(key)
        with suppress(RuntimeError, OSError):
            await connection.socket.close(code=code)
        return True

    async def _dispatch_relay(self, request):
        key = (request["tenant_id"], request["site_id"])
        if request["op"] == "disconnect":
            await self._disconnect_local(key, request["code"])
            return
        if request["op"] != "rpc":
            raise ValueError("未知节点转发操作")
        if key not in self.nodes:
            raise NodeUnavailable(NOT_CONNECTED)
        action, params, approval = request["action"], request["params"], request["approval"]
        if approval is not None:
            return await self.execute_remediation(*key, action, params, approval)
        return await self.execute_readonly(*key, action, params)

    def read_from_thread(self, tenant_id, site_id, action, params):
        connection = self.nodes.get((tenant_id, site_id))
        if connection is None:
            relay = self._relay
            if relay is None:
                raise NodeUnavailable(NOT_CONNECTED)
            if action not in READ_ACTIONS:
                raise ValueError("未知只读动作")
            return relay.call_from_thread((tenant_id, site_id), action, params, self.timeout)
        request = self.execute_readonly(tenant_id, site_id, action, params)
        try:
            future = asyncio.run_coroutine_threadsafe(request, connection.loop)
        except RuntimeError:
            request.close()
            raise NodeUnavailable("控制面连接已关闭") from None
        try:
            return future.result(timeout=self.timeout + 1)
        except TimeoutError:
            future.cancel()
            raise NodeUnavailable(TIMED_OUT) from None

    def _action_timeout(self, action):
        return max(self.timeout, 50) if action in ("restart_container", "rollback_container", "restore_snapshot") else self.timeout

    async def _request(self, tenant_id, site_id, action, params, approval=None):
        node = self.nodes.get((tenant_id, site_id))
        if node is None:
            relay = self._relay
            if relay is None:
                raise NodeUnavailable(NOT_CONNECTED)
            return await relay.call((tenant_id, site_id), action, params, approval, self._action_timeout(action))
        if len(node.pending) >= 16:
            raise NodeUnavailable("站点 Agent 正忙")
        request_id = uuid.uuid4().hex
        future = asyncio.get_running_loop().create_future()
        frame = {"type": "rpc_request", "req_id": request_id, "action": action, "params": params}
        if approval is not None:
            frame["approval"] = approval
        node.pending[request_id] = future
        try:
            async with asyncio.timeout(self._action_timeout(action)):
                async with node.send_lock:
                    if approval is not None and action == "cleanup_temp_logs":
                        # 预检或转发期间可能撤销自动清理，持有发送锁后再核对。
                        await asyncio.to_thread(check_dispatch, tenant_id, site_id, approval["ticket_id"])
                    elif approval is not None:
                        await asyncio.to_thread(check_dispatch, tenant_id, site_id)
                    await node.socket.send_text(json.dumps(frame))
                frame = await future
        except TimeoutError:
            raise NodeUnavailable(TIMED_OUT) from None
        except (RuntimeError, OSError):
            raise NodeUnavailable("站点 Agent 已断开") from None
        finally:
            node.pending.pop(request_id, None)
            if future.done() and not future.cancelled():
                future.exception()
        if frame.get("ok") is not True or not isinstance(frame.get("data"), dict):
            raise NodeUnavailable("站点 Agent 拒绝了本次调用")
        return frame["data"]

    async def execute_readonly(self, tenant_id, site_id, action, params):
        if action not in READ_ACTIONS:
            raise ValueError("未知只读动作")
        return await self._request(tenant_id, site_id, action, params)

    async def execute_remediation(self, tenant_id, site_id, action, params, approval):
        if action not in WRITE_ACTIONS or not approval:
            raise ValueError("变更动作需要已签名的审批")
        return await self._request(tenant_id, site_id, action, params, approval)


executor = WSSAgentExecutor()
