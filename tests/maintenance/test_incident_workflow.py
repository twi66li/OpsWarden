import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect
from sqlalchemy.orm import sessionmaker

from app.config import get_settings
from app.db.base import Base, SessionLocal
from app.db.models import (
    ApprovalRequest,
    ApprovalTicket,
    Incident,
    IncidentEvidence,
    IncidentNotification,
    Tenant,
    WebsiteProfile,
    WorkspaceEvent,
    _now,
)
from app.services import incident_notifications, site_reports
from app.services.incident_evidence import window_logs
from tests.conftest import login_guest, register

MANAGED = "/api/managed"


def make_site(client, name):
    auth = register(client, name, "synthetic-password")
    site = client.post("/api/support/sites", headers=auth, json={"name": name, "url": "https://example.test/health"}).json()
    return auth, site["id"]


def test_pending_work_and_verified_case_recovery(client):
    owner, site_id = make_site(client, "workflow-recovery")
    outsider, _ = make_site(client, "workflow-recovery-other")
    case = client.post("/api/support/cases", headers=owner, json={"site_id": site_id, "title": "订单 503"}).json()
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        incident = Incident(tenant_id=site.tenant_id, site_id=site_id, case_id=case["id"], kind="application",
                            severity="P1", fingerprint="orders", status="awaiting_approval",
                            data={"classification": "订单异常"})
        db.add(incident)
        db.flush()
        ticket = ApprovalTicket(tenant_id=site.tenant_id, incident_id=incident.id, thread_id=incident.id,
                                action="repair", expected_state_hash="fixture", expires_at=_now() + timedelta(hours=1))
        draft = ApprovalRequest(tenant_id=site.tenant_id, session_id=case["id"], ticket_draft={"title": "订单跟进"})
        db.add_all([ticket, draft])
        db.commit()
        incident_id, ticket_id, draft_id = incident.id, ticket.id, draft.id

    pending = "/api/workspace/pending-work?q=订单"
    items = client.get(pending, headers=owner).json()["items"]
    assert {(item["kind"], item["id"]) for item in items} == {("repair", incident_id), ("draft", draft_id)}
    assert client.get(pending, headers=outsider).json()["total"] == 0
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id)
        incident.status, incident.resolved_at = "resolved", _now()
        db.get(ApprovalTicket, ticket_id).status = "succeeded"
        db.commit()

    assert [item["id"] for item in client.get(pending, headers=owner).json()["items"]] == [draft_id]
    detail = client.get("/api/support/cases/" + case["id"], headers=owner).json()
    assert detail["status"] == case["status"]
    assert detail["recovery"]["verified"] and detail["recovery"]["at"]
    assert detail["recovery"]["incident_id"] == incident_id
    for path in ("/api/workspace/cases", "/api/support/cases"):
        result = client.get(path, headers=owner).json()
        records = result["items"] if isinstance(result, dict) else result
        assert next(row for row in records if row["id"] == case["id"])["recovery"] == detail["recovery"]


def test_incident_workflow_migration(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'migration.db').as_posix()}")
    config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
    with engine.connect() as connection:
        config.attributes["connection"] = connection
        command.upgrade(config, "0009")
        command.upgrade(config, "0010")
        assert {"incident_notifications", "incident_evidence"}.issubset(inspect(connection).get_table_names())
        command.downgrade(config, "0009")
        assert "incidents" in inspect(connection).get_table_names()
        assert "incident_notifications" not in inspect(connection).get_table_names()
    engine.dispose()


def test_notice_queue_retries_without_replaying_delivered_phases(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'notices.db').as_posix()}")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    with factory() as db:
        db.add(Tenant(id="notice-tenant", name="fixture"))
        site = WebsiteProfile(id="notice-site", tenant_id="notice-tenant", user_id="fixture", data={"name": "fixture"})
        incident = Incident(id="notice-incident", site_id=site.id, tenant_id=site.tenant_id,
                            kind="application", severity="P1", fingerprint="fixture")
        db.add_all([site, incident])
        db.flush()
        for phase in ("initial", "analysis", "recovery"):
            incident_notifications.enqueue(db, incident, phase, phase)
        db.commit()
    with factory() as db:
        incident_notifications.enqueue(db, db.get(Incident, "notice-incident"), "initial", "duplicate")
        db.commit()
    attempts = []

    async def send(_tenant, subject, body):
        attempts.append((subject, body))
        if len(attempts) == 1:
            raise OSError("fixture offline")
        return True

    def dispatch():
        return asyncio.run(incident_notifications.dispatch_one(get_settings(), factory, send))

    assert dispatch()
    assert not dispatch()
    with factory() as db:
        initial = db.get(IncidentNotification, ("notice-incident", "initial"))
        assert initial.status == "retry" and initial.attempts == 1
        initial.next_at = _now()
        db.commit()
    assert all(dispatch() for _ in range(3))
    assert not dispatch()
    assert [subject.split()[0] for subject, _ in attempts] == ["站点告警", "站点告警", "研判更新", "站点恢复"]
    engine.dispose()


def test_incident_snapshot_uses_log_occurrence_time_and_read_scope(client, monkeypatch):
    owner, site_id = make_site(client, "workflow-evidence")
    outsider, outsider_id = make_site(client, "workflow-evidence-other")
    stamp = datetime(2026, 11, 29, 8, 0, tzinfo=timezone.utc)
    result = window_logs("nginx_access", {"text": "\n".join([
        '[29/Nov/2026:15:57:00 +0800] GET /health HTTP/1.1 502 token=synthetic-key-123',
        '[29/Nov/2026:15:30:00 +0800] GET /old HTTP/1.1 200',
        'timestamp missing',
    ])}, stamp - timedelta(minutes=10), stamp)
    assert len(result["lines"]) == 1 and result["lines"][0]["at"] == "2026-11-29T07:57:00Z"
    assert "synthetic-key-123" not in result["lines"][0]["text"]
    assert "无法确定" in result["reason"]
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        incident = Incident(tenant_id=site.tenant_id, site_id=site.id, kind="application", severity="P1",
                            fingerprint="snapshot", status="resolved")
        db.add(incident)
        db.flush()
        db.add(IncidentEvidence(incident_id=incident.id, data={"site_id":site_id,"incident_id":incident.id,
            "probes":[], "items":[], "logs":[result], "from":"2026-11-29T07:50:00Z", "until":"2026-11-29T08:00:00Z"}))
        db.commit()
        incident_id = incident.id
    path = f"{MANAGED}/incidents/{incident_id}/snapshot"
    assert client.get(path, headers=owner).json()["logs"] == [result]
    assert client.get(path, headers=outsider).status_code == 404
    assert client.get(path, headers=login_guest(client)).status_code == 404
    body = {"question":"解释故障", "incident_id":incident_id}
    assert client.post(f"{MANAGED}/sites/{outsider_id}/assist", headers=outsider, json=body).status_code == 404
    response = client.post(f"{MANAGED}/sites/{site_id}/assist", headers=owner, json=body)
    assert response.status_code == 200 and "故障快照" in response.text and "get_host_metrics" not in response.text


def test_setup_preview_uses_ingest_identity_without_creating_case(client, monkeypatch):
    from app.services import managed_setup

    owner, site_id = make_site(client, "workflow-setup")
    monkeypatch.setattr(managed_setup, "probe_url", lambda _url: {"state":"normal","http_status":200})
    root = f"{MANAGED}/sites/{site_id}"
    checks = client.post(root + "/checkup", headers=owner).json()
    assert checks["probe"]["status"] == "ok" and checks["heartbeat"]["status"] == "unconfigured"
    assert checks["nginx_access"]["status"] == "unavailable" and checks["smtp"]["status"] == "unconfigured"
    preview = root + "/webhook-preview"
    alert = {"title":"网关返回 502","endpoint":"/health","severity":"critical"}
    assert client.post(preview, headers=owner, json=alert).json()["action"] == "create"
    ingress = f"/api/maintenance/sites/{site_id}"
    token = client.post(ingress + "/webhook-token", headers=owner).json()["token"]
    received = client.post(ingress + "/webhook", headers={"X-OpsPilot-Webhook-Token":token}, json=alert).json()
    merged = client.post(preview, headers=owner, json=alert).json()
    assert received["created_case"] and merged["action"] == "merge" and merged["case_id"] == received["case_id"]
    assert client.post(preview, headers=login_guest(client), json=alert).status_code == 403


def test_verified_runbook_is_versioned_and_bound_at_publish(client, monkeypatch, tmp_path):
    owner, site_id = make_site(client, "workflow-runbook")
    monkeypatch.setattr(get_settings(), "kb_storage_path", str(tmp_path))
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        incident = Incident(tenant_id=site.tenant_id, site_id=site_id, kind="application", severity="P1", fingerprint="runbook")
        db.add(incident)
        db.commit()
        incident_id = incident.id
    path = f"{MANAGED}/incidents/{incident_id}/runbook"
    assert client.get(path, headers=owner).status_code == 409
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id)
        incident.status = "resolved"
        db.add(ApprovalTicket(tenant_id=incident.tenant_id, incident_id=incident.id, action="restart_container",
                              thread_id="fixture-runbook", expected_state_hash="fixture", expires_at=_now(), status="succeeded",
                              result={"trace":[{"phase":"retest","samples":[{"status":200},{"status":200}],"containers_healthy":True}]}))
        db.commit()
    draft = client.get(path, headers=owner).json()
    assert "200、200" in draft["markdown"]
    for _ in range(2):
        response = client.post(path, headers=owner, json=draft)
        assert response.status_code == 202, response.text
    uploaded = response.json()
    assert uploaded["duplicate"] and uploaded["number"] == 1
    assert client.get(f"/api/support/sites/{site_id}", headers=owner).json()["doc_ids"] == [uploaded["doc_id"]]


def test_reports_use_observed_samples_and_close_period_once(client):
    owner, site_id = make_site(client, "workflow-reports")
    now = _now()
    end = site_reports._period_end("daily", now)
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        site.created_at = end - timedelta(days=3)
        for hours, value in ((2, 250), (4, 150), (28, 100)):
            db.add(WorkspaceEvent(tenant_id=site.tenant_id, user_id=site.user_id, resource_type="site_observation", resource_id=site.id,
                                  kind=site_reports.SAMPLE_EVENT, detail={"state":"normal","elapsed_ms":value,"agent_online":True},
                                  created_at=end - timedelta(hours=hours)))
        db.add(Incident(tenant_id=site.tenant_id, site_id=site.id, kind="application", severity="P1", status="open",
                        fingerprint="report", opened_at=end - timedelta(hours=2)))
        db.commit()
    path = f"{MANAGED}/sites/{site_id}/reports"
    assert client.put(path + "/schedule", headers=owner, json={"period":"daily"}).status_code == 200
    site_reports.run_due_reports()
    site_reports.run_due_reports()
    rows = client.get(path, headers=owner).json()["items"]
    assert len(rows) == 1 and rows[0]["samples"] == 2 and rows[0]["new_count"] == rows[0]["open_count"] == 1
    assert rows[0]["p95_ms"] == 250 and rows[0]["previous_p95_ms"] == 100
    assert client.post(path + "/weekly", headers=owner).status_code == 200
