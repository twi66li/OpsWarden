import asyncio
from types import SimpleNamespace

import pytest

from app.db.base import SessionLocal
from app.db.models import WebsiteProfile
from app.notify import site_webhook
from app.services import site_mcp
from tests.maintenance.test_managed_sites import master_key
from tests.maintenance.test_site_operations import _site


def test_external_operation_connectors_enforce_scope(client, monkeypatch):
    master_key(monkeypatch)
    site_id, root, owner, _ = _site(client, "operations-connectors")
    channel = root + "/notification-webhook"
    rejected = client.put(channel, headers=owner, json={"url": "http://127.0.0.1/notify"})
    assert rejected.status_code == 422
    saved = client.put(channel, headers=owner, json={"url": "https://notify.example.test", "token": "fake-authorization-token"})
    assert saved.json() == client.get(channel, headers=owner).json() == {"enabled": True}
    monkeypatch.setattr(site_webhook, "_resolve_host", lambda *_: {"127.0.0.1"})
    with SessionLocal() as db:
        tenant_id = db.get(WebsiteProfile, site_id).tenant_id
    with pytest.raises(ValueError, match="公网"):
        asyncio.run(site_webhook.send(tenant_id, site_id, {"event_id": "fixture"}))

    class Client:
        allowed = False

        async def list_tools(self):
            return SimpleNamespace(tools=[SimpleNamespace(name="status", annotations=SimpleNamespace(read_only_hint=self.allowed))])

        async def call_tool(self, name, args):
            assert name == "status" and args == {}
            return SimpleNamespace(is_error=False, structured_content={"healthy": True})

    mcp = Client()
    with pytest.raises(ValueError, match="只读"):
        asyncio.run(site_mcp.call_tool(mcp, "status"))
    mcp.allowed = True
    assert asyncio.run(site_mcp.call_tool(mcp, "status"))["text"] == '{"healthy": true}'
