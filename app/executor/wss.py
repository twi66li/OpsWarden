"""控制面的站点连接与限时 RPC。"""

import asyncio
import json
import uuid
from contextlib import suppress
from dataclasses import dataclass, field

from fastapi import WebSocket

from app.executor import NodeExecutor, NodeUnavailable
from app.services.managed_guardrails import check_dispatch

READ_ACTIONS = {
    "get_host_metrics", "list_containers", "tail_log", "inspect_site_topology",
    "query_nginx_slow_summary", "get_action_state",
    "collect_log_history", "list_log_sources",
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
        connection = self.nodes.pop(key, None)
        if connection:
            connection.disconnected()
            with suppress(RuntimeError, OSError):
                await connection.socket.close(code=code)

    def read_from_thread(self, tenant_id, site_id, action, params):
        connection = self.nodes.get((tenant_id, site_id))
        if connection is None:
            raise NodeUnavailable("站点 Agent 未连接到当前控制面")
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
            raise NodeUnavailable("站点 Agent 调用超时") from None

    async def _request(self, tenant_id, site_id, action, params, approval=None):
        node = self.nodes.get((tenant_id, site_id))
        if node is None:
            raise NodeUnavailable("站点 Agent 未连接到当前控制面")
        if len(node.pending) >= 16:
            raise NodeUnavailable("站点 Agent 正忙")
        request_id = uuid.uuid4().hex
        future = asyncio.get_running_loop().create_future()
        frame = {"type": "rpc_request", "req_id": request_id, "action": action, "params": params}
        if approval is not None:
            frame["approval"] = approval
        node.pending[request_id] = future
        try:
            timeout = max(self.timeout, 50) if action in ("restart_container", "rollback_container", "restore_snapshot") else self.timeout
            async with asyncio.timeout(timeout):
                async with node.send_lock:
                    if approval is not None:
                        await asyncio.to_thread(check_dispatch, tenant_id, site_id)
                    await node.socket.send_text(json.dumps(frame))
                frame = await future
        except TimeoutError:
            raise NodeUnavailable("站点 Agent 调用超时") from None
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
