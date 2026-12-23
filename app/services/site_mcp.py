"""站点技能调用部署侧指定的受信只读 MCP 工具。"""

import asyncio
import json
import re
from urllib.parse import urlsplit

from app.config import get_settings
from app.db.base import SessionLocal
from app.services.credentials import read_credential
from app.services.support_evidence import redact

CREDENTIAL = "site_mcp"


def available(site_id):
    settings = get_settings()
    return bool(settings.operations_mcp_site_id == site_id and settings.operations_mcp_url
                and re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", settings.operations_mcp_tool))


def _token(tenant_id, site_id):
    with SessionLocal() as db:
        return (read_credential(db, tenant_id, CREDENTIAL, site_id) or {}).get("token", "")


async def call_tool(client, name):
    tool = next((item for item in (await client.list_tools()).tools if item.name == name), None)
    if tool is None or not tool.annotations or tool.annotations.read_only_hint is not True:
        raise ValueError("MCP 工具缺少已登记的只读能力")
    response = await client.call_tool(name, {})
    if response.is_error:
        raise ValueError("MCP 工具执行失败")
    output = response.structured_content
    if output is None:
        output = [item.text for item in response.content if item.type == "text"]
    text = redact(json.dumps(output, ensure_ascii=False)[:12_000])["text"]
    return {"tool": name, "text": text}


async def execute(tenant_id, site_id):
    import httpx2
    from mcp import Client
    from mcp.client.streamable_http import streamable_http_client

    settings = get_settings()
    if not available(site_id):
        raise ValueError("本站点未配置 MCP 来源")
    url = settings.operations_mcp_url
    parsed = urlsplit(url)
    local = settings.app_env == "development" and parsed.hostname in ("localhost", "127.0.0.1", "::1")
    if not parsed.hostname or parsed.username or parsed.password or parsed.fragment or (
        parsed.scheme != "https" and not (local and parsed.scheme == "http")
    ):
        raise ValueError("MCP 服务需要有效的 HTTPS 地址")
    token = await asyncio.to_thread(_token, tenant_id, site_id)
    headers = {"Authorization": "Bearer " + token} if token else {}
    async with asyncio.timeout(15):
        async with httpx2.AsyncClient(timeout=10, headers=headers, trust_env=False) as transport:
            async with Client(streamable_http_client(url, http_client=transport, max_sse_event_size=65536),
                              read_timeout_seconds=10) as client:
                return await call_tool(client, settings.operations_mcp_tool)
