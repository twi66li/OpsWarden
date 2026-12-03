"""检查站点接入的各条链路。"""

import asyncio
from datetime import datetime, timezone

from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.services.http_probe import probe_url


async def checks(tenant_id, site_id, url, node, smtp_configured):
    async def probe():
        if not url:
            return {"status": "unconfigured", "detail": "请先登记健康探针网址"}
        try:
            result = await asyncio.to_thread(probe_url, url)
        except (ValueError, OSError):
            return {"status": "failed", "detail": "探针地址不可用或未取得响应"}
        return {"status": "ok" if result.get("state") == "normal" else "failed",
                "detail": f"HTTP {result['http_status']}" if result.get("http_status") else "未取得有效 HTTP 响应"}

    async def log(source):
        if not node["online"]:
            return {"status": "unavailable", "detail": "Agent 离线或尚未接入"}
        try:
            result = await executor.execute_readonly(tenant_id, site_id, "tail_log", {"source_id": source, "lines": 1})
        except NodeUnavailable:
            return {"status": "failed", "detail": "请检查 Agent 日志白名单和文件读取权限"}
        return {"status": "ok", "at": datetime.now(timezone.utc).isoformat(),
                "detail": "可读取" if result.get("text") else "可读取，日志为空"}

    probe_result, access, error = await asyncio.gather(probe(), log("nginx_access"), log("nginx_error"))
    return {
        "probe": probe_result,
        "heartbeat": {"status": "ok" if node["online"] else "failed" if node["provisioned"] else "unconfigured",
                      "detail": node.get("last_heartbeat_at") or "未收到心跳"},
        "nginx_access": access, "nginx_error": error,
        "smtp": {"status": "configured" if smtp_configured else "unconfigured",
                 "detail": "已配置，点击发送测试邮件验证" if smtp_configured else "当前租户尚未配置 SMTP"},
    }
