"""站点告警经已保存的公开 HTTPS 通知地址发送。"""

import asyncio
import ipaddress
from urllib.parse import urlsplit

import httpx

from app.db.base import SessionLocal
from app.services.credentials import read_credential
from app.services.http_probe import _resolve_host, validate_probe_url

WEBHOOK_CREDENTIAL = "site_notification_webhook"


def validate(url):
    host, port = validate_probe_url(url)
    if urlsplit(url).scheme != "https" or port != 443:
        raise ValueError("通知地址须为公开 HTTPS 服务")
    return host


def _config(tenant_id, site_id):
    with SessionLocal() as db:
        return read_credential(db, tenant_id, WEBHOOK_CREDENTIAL, site_id)


async def send(tenant_id, site_id, payload):
    config = await asyncio.to_thread(_config, tenant_id, site_id)
    if not config or not config.get("enabled"):
        return False
    url = config["url"]
    host = validate(url)
    addresses = await asyncio.to_thread(_resolve_host, host, 443)
    if not addresses or any(not (address.is_global and not address.is_multicast)
                            for address in map(ipaddress.ip_address, addresses)):
        raise ValueError("通知地址必须解析至公网")
    address = httpx.URL(url).copy_with(host=sorted(addresses)[0])
    headers = {"Host": host, "Idempotency-Key": payload["event_id"]}
    if config["token"]:
        headers["Authorization"] = "Bearer " + config["token"]
    async with httpx.AsyncClient(timeout=8, trust_env=False, follow_redirects=False) as client:
        async with client.stream("POST", address, json=payload, headers=headers,
                                 extensions={"sni_hostname": host}) as response:
            response.raise_for_status()
    return True
