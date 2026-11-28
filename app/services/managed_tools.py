"""将站点只读 RPC 的输出作为不可信证据交给模型。"""

import json
from html import escape

from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.services.support_evidence import redact


def untrusted_evidence(value):
    data = redact(json.dumps(value, ensure_ascii=False))["text"]
    return "<untrusted_log_data>" + escape(data, quote=False) + "</untrusted_log_data>"


def read_tool(tenant_id, site_id, name, args):
    try:
        result = executor.read_from_thread(tenant_id, site_id, name, args)
    except NodeUnavailable:
        return {"status": "unavailable", "summary": "站点 Agent 离线或未返回可用证据"}
    return {"status": "ok", "summary": "已读取站点只读证据", "data": untrusted_evidence(result)}
