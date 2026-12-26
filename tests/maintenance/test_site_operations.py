import asyncio
import json
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from zipfile import ZipFile

import pytest
from alembic import command
from alembic.config import Config
from fastapi import HTTPException
from sqlalchemy import create_engine, inspect

from app.config import get_settings
from app.container import get_container
from app.db.base import SessionLocal
from app.db.models import (
    Incident,
    IncidentNotification,
    SiteAlertRule,
    SiteObservation,
    SiteOperationRun,
    SiteSchedule,
    WebsiteProfile,
    _now,
)
from app.executor.wss import NodeConnection, WSSAgentExecutor
from app.services import backup_connectors, managed_approval, site_automation, site_backup, site_rules
from app.services.site_cron import next_occurrence
from tests.conftest import login_guest, register
from tests.maintenance.test_managed_sites import master_key


def test_memory_recovery_waits_for_later_observation(client):
    auth = register(client, "memory-recovery-window", "synthetic-password")
    site_id = client.post("/api/support/sites", headers=auth,
                          json={"name": "内存恢复", "url": "https://example.test/health"}).json()["id"]
    now = _now()
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        rule = SiteAlertRule(site_id=site_id, enabled=True, data={"name": "内存水位", "metric": "mem_pct",
                             "threshold": 80, "recover_below": 65, "window_minutes": 1, "min_samples": 1})
        db.add(rule)
        db.flush()
        def sample(second, percent):
            at = now + timedelta(seconds=second)
            db.add(SiteObservation(site_id=site_id, id=str(second), kind="metric", source="agent",
                                   at=at - timedelta(seconds=1), data={"mem_pct": percent}))
            db.flush()
            site_rules._advance_rule(db, site, rule, at)
            db.flush()
        sample(0, 90)
        alert = db.query(Incident).filter_by(site_id=site_id, kind="rule").one()
        sample(65, 50)
        assert alert.status == "open"
        site_rules._advance_rule(db, site, rule, now + timedelta(seconds=73))
        assert alert.status == "open"
        sample(98, 55)
        sample(126, 58)
        assert alert.status == "resolved"


def test_operations_migration(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'operations.db').as_posix()}")
    config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
    with engine.connect() as connection:
        config.attributes["connection"] = connection
        command.upgrade(config, "0011")
        names = {"site_alert_rules", "site_observations", "site_schedules", "site_operation_runs"}
        assert names.issubset(inspect(connection).get_table_names())
        command.downgrade(config, "0010")
        assert names.isdisjoint(inspect(connection).get_table_names())
    engine.dispose()


def _site(client, name):
    auth = register(client, name, "synthetic-password")
    site_id = client.post("/api/support/sites", headers=auth, json={"name": name, "url": "https://example.test/health"}).json()["id"]
    root = f"/api/managed/sites/{site_id}"
    token = client.post(root + "/agent-token", headers=auth).json()["site_token"]
    return site_id, root + "/operations", auth, {"Authorization": "Bearer " + token}


def test_log_ingest_and_rule_shared_evaluation(client, monkeypatch):
    master_key(monkeypatch)
    site_id, root, owner, node = _site(client, "operations-history")
    outsider, _, foreign, _ = _site(client, "operations-history-other")
    payload = {"source": "nginx_access", "batch": "first", "lines": [
        "GET /orders HTTP/1.1 502 elapsed=2.4s token=synthetic-token",
        "GET /orders HTTP/1.1 503 elapsed=1.8s",
        "GET /health HTTP/1.1 200 elapsed=0.1s",
    ]}
    ingest = root + "/history/ingest"
    assert client.post(ingest, headers=owner, json=payload).status_code == 401
    assert client.post(ingest, headers=node, json=payload).json() == {"inserted": 3}
    assert client.post(ingest, headers=node, json=payload).json() == {"inserted": 0}
    assert client.get(root + "/history", headers=foreign).status_code == 404
    assert client.get(root + "/history", headers=login_guest(client)).status_code == 403
    assert client.get(f"/api/managed/sites/{outsider}/operations/history", headers=foreign).json()["total"] == 0
    history = client.get(root + "/history?path=/orders&status=502", headers=owner).json()
    assert history["total"] == 1
    assert history["items"][0]["elapsed_ms"] == 2400
    assert "synthetic-token" not in history["items"][0]["text"]
    rule = {"name": "订单 5xx", "metric": "http_5xx", "path": "/orders", "threshold": 50,
            "recover_below": 10, "min_samples": 2, "window_minutes": 2, "enabled": False}
    preview = client.post(root + "/rules/preview", headers=owner, json=rule)
    assert preview.status_code == 200, preview.text
    assert (preview.json()["status"], preview.json()["value"], preview.json()["samples"]) == ("firing", 100, 2)
    p95 = client.post(root + "/rules/preview", headers=owner,
                      json={**rule, "metric": "latency_p95", "threshold": 2000})
    assert p95.json()["value"] == 2400
    save = client.post(root + "/rules", headers=owner, json=rule)
    assert save.status_code == 200, save.text
    rule_id = save.json()["id"]
    with SessionLocal() as db:
        row, site = db.get(SiteAlertRule, rule_id), db.get(WebsiteProfile, site_id)
        now = _now()
        site_rules._advance_rule(db, site, row, now)
        db.commit()
        site_rules._advance_rule(db, site, row, now + timedelta(seconds=1))
        db.commit()
        fault = db.query(Incident).filter_by(site_id=site_id, kind="rule").one()
        assert fault.data["endpoint"] == "/orders"
        assert db.get(IncidentNotification, (fault.id, "initial"))
        recovered_at = now + timedelta(minutes=4)
        for index in range(2):
            db.add(SiteObservation(site_id=site_id, id=f"healthy-{index}", kind="log", source="nginx_access",
                                   at=recovered_at - timedelta(seconds=3), path="/orders", status=200))
        db.flush()
        site_rules._advance_rule(db, site, row, recovered_at)
        db.commit()
        assert fault.status == "resolved"
        assert db.get(IncidentNotification, (fault.id, "recovery"))


def test_rule_condition_is_locked_until_original_route_recovers(client, monkeypatch):
    master_key(monkeypatch)
    site_id, root, owner, node = _site(client, "rule-edit")
    assert client.post(root + "/history/ingest", headers=node, json={
        "source": "nginx_access", "batch": "first", "lines": ["GET /orders HTTP/1.1 503", "GET /health HTTP/1.1 200"],
    }).is_success
    rule = {"name": "订单 5xx", "metric": "http_5xx", "path": "/orders", "threshold": 50,
            "recover_below": 10, "min_samples": 1, "window_minutes": 2}
    rule_id = client.post(root + "/rules", headers=owner, json=rule).json()["id"]
    path = root + "/rules/" + rule_id
    site_rules.run_due_rules()
    for change in ({"path": "/health"}, {"metric": "latency_p95"}, {"threshold": 80},
                   {"recover_below": 15}, {"min_samples": 3}, {"window_minutes": 1}):
        assert client.put(path, headers=owner, json={**rule, **change}).status_code == 409
    assert client.put(path, headers=owner, json={**rule, "name": "订单", "enabled": False,
                                                "muted_until": "2030-01-01T00:00:00Z"}).is_success
    assert client.put(path, headers=owner, json=rule).is_success
    with SessionLocal() as db:
        row = db.get(SiteAlertRule, rule_id)
        incident = db.query(Incident).filter_by(site_id=site_id, kind="rule").one()
        assert row.data["path"] == "/orders" and incident.status == "open"
        now = _now() + timedelta(minutes=3)
        db.add(SiteObservation(site_id=site_id, id="healthy", kind="log", source="nginx_access",
                               at=now - timedelta(seconds=1), path="/orders", status=200))
        db.flush()
        site_rules._advance_rule(db, db.get(WebsiteProfile, site_id), row, now)
        db.commit()
        assert incident.status == "resolved"
    assert client.put(path, headers=owner, json={**rule, "path": "/health"}).is_success


@pytest.mark.parametrize("awaiting_metric", [False, True])
def test_legacy_rule_drift_allows_only_original_condition(client, monkeypatch, awaiting_metric):
    from app.db.models import ApprovalTicket

    master_key(monkeypatch)
    site_id, root, owner, _ = _site(client, f"legacy-rule-{int(awaiting_metric)}")
    original = {"name": "订单延迟", "metric": "latency_p95", "path": "/orders", "threshold": 500,
                "recover_below": 200, "min_samples": 1, "window_minutes": 2}
    rule_id = client.post(root + "/rules", headers=owner, json=original).json()["id"]
    path = root + "/rules/" + rule_id
    now = _now()
    with SessionLocal() as db:
        site, rule = db.get(WebsiteProfile, site_id), db.get(SiteAlertRule, rule_id)
        for route, elapsed in (("/orders", 900), ("/health", 10)):
            db.add(SiteObservation(site_id=site_id, id=route, kind="log", source="nginx_access",
                                   at=now - timedelta(seconds=1), path=route, elapsed_ms=elapsed))
        db.flush()
        site_rules._advance_rule(db, site, rule, now)
        incident = db.query(Incident).filter_by(site_id=site_id, kind="rule").one()
        incident_id = incident.id
        if awaiting_metric:
            incident.status = "needs_review"
            db.add(ApprovalTicket(tenant_id=site.tenant_id, incident_id=incident_id, thread_id=incident_id,
                                  action="restart_container", expected_state_hash="before", status="awaiting_metric",
                                  expires_at=now + timedelta(hours=1),
                                  result={"trace": [{"phase": "execution", "at": now.isoformat() + "Z"}]}))
        # 模拟旧版允许在故障未恢复时修改告警路径。
        rule.data = {**rule.data, "path": "/health"}
        db.flush()
        site_rules._advance_rule(db, site, rule, now)
        db.commit()
        assert incident.resolved_at is None
        assert not db.get(IncidentNotification, (incident_id, "recovery"))

    assert client.put(path, headers=owner, json={**original, "path": "/health", "name": "改名"}).is_success
    assert client.put(path, headers=owner, json={**original, "threshold": 600}).status_code == 409
    assert client.put(path, headers=owner, json=original).is_success
    with SessionLocal() as db:
        later = now + timedelta(minutes=3)
        db.add(SiteObservation(site_id=site_id, id="recovered", kind="log", source="nginx_access",
                               at=later - timedelta(seconds=1), path="/orders", elapsed_ms=50))
        db.flush()
        site_rules._advance_rule(db, db.get(WebsiteProfile, site_id), db.get(SiteAlertRule, rule_id), later)
        db.commit()
        assert db.get(Incident, incident_id).status == "resolved"
        if awaiting_metric:
            assert db.query(ApprovalTicket).filter_by(incident_id=incident_id).one().status == "succeeded"


@pytest.mark.parametrize("change", ["during_diagnosis", "queued", "skill_removed", "after_claim", "unchanged"])
def test_automatic_cleanup_requires_current_rule(client, monkeypatch, change):
    master_key(monkeypatch)
    monkeypatch.setattr(managed_approval, "_pending", lambda: [])
    monkeypatch.setattr(managed_approval.executor, "execute_readonly", AsyncMock(return_value={"state_hash": "same"}))
    site_id, root, owner, node = _site(client, "cleanup-" + change)
    assert client.put(f"/api/managed/sites/{site_id}/guardrails", headers=owner, json={"autonomy_level": "L3"}).is_success
    assert client.post(root + "/history/ingest", headers=node, json={
        "source": "nginx_access", "batch": "error", "lines": ["GET /orders HTTP/1.1 503"],
    }).is_success
    rule = {"name": "订单 5xx", "metric": "http_5xx", "path": "/orders", "threshold": 50,
            "recover_below": 10, "min_samples": 1, "skill": "cleanup_temp_logs"}
    rule_id = client.post(root + "/rules", headers=owner, json=rule).json()["id"]
    path = root + "/rules/" + rule_id
    site_rules.run_due_rules()
    with SessionLocal() as db:
        incident = db.query(Incident).filter_by(site_id=site_id, kind="rule").one()
    if change == "during_diagnosis":
        assert client.put(path, headers=owner, json={**rule, "enabled": False}).is_success
    ticket = asyncio.run(site_automation.run_rule_skill(
        get_container(), incident.id, incident.tenant_id, site_id, incident.data,
    ))
    if change == "during_diagnosis":
        assert ticket is None
        return
    assert ticket["status"] == "queued"
    if change in ("unchanged", "after_claim"):
        claimed = managed_approval._claim(ticket["id"])
        assert claimed["action"] == "cleanup_temp_logs"
        if change == "after_claim":
            assert client.put(path, headers=owner, json={**rule, "enabled": False}).is_success

        async def dispatch():
            async def send(frame):
                connection.received({"req_id": json.loads(frame)["req_id"], "ok": True, "data": {"sent": True}})

            executor = WSSAgentExecutor()
            connection = NodeConnection(SimpleNamespace(send_text=send))
            executor.attach((incident.tenant_id, site_id), connection)
            return await executor.execute_remediation(incident.tenant_id, site_id, claimed["action"], {},
                                                      {"ticket_id": ticket["id"]})

        if change == "after_claim":
            with pytest.raises(HTTPException) as blocked:
                asyncio.run(dispatch())
            assert blocked.value.status_code == 423
        else:
            assert asyncio.run(dispatch()) == {"sent": True}
        return
    update = {"enabled": False} if change == "queued" else {"skill": None}
    assert client.put(path, headers=owner, json={**rule, **update}).is_success
    assert managed_approval._claim(ticket["id"]) is None
    assert managed_approval._find(incident.id)["status"] == "blocked"


def test_cron_single_occurrence_and_site_backup_restore(client, tmp_path, monkeypatch):
    master_key(monkeypatch)
    assert next_occurrence("0 2 * * 1", "Asia/Shanghai", datetime(2026, 11, 29, 16)) == datetime(2026, 11, 29, 18)
    site_id, root, owner, node = _site(client, "operations-backup")
    monkeypatch.setattr(get_settings(), "operations_backup_path", str(tmp_path))
    client.post(root + "/history/ingest", headers=node, json={
        "source": "app", "batch": "seed", "lines": ['{"path":"/orders","status":502,"elapsed_ms":80}'],
    })
    now = _now()
    with SessionLocal() as db:
        schedule = SiteSchedule(site_id=site_id, next_at=now, data={
            "name": "分钟备份", "skill": "backup", "expression": "* * * * *", "timezone": "UTC", "enabled": True,
        })
        db.add(schedule)
        db.commit()
        schedule_id = schedule.id
    site_automation._schedule_due()
    site_automation._schedule_due()
    with SessionLocal() as db:
        row = db.query(SiteOperationRun).filter_by(schedule_id=schedule_id).one()
        backup_id = row.id
    result = site_backup.export_site(site_id, backup_id)
    with SessionLocal() as db:
        row = db.get(SiteOperationRun, backup_id)
        row.status, row.result = "succeeded", result
        db.commit()
    assert result["counts"]["observations"] == 1
    downloaded = client.get(root + f"/backups/{backup_id}/download", headers=owner)
    assert downloaded.status_code == 200 and downloaded.content[:2] == b"PK"
    restored = site_backup.rehearse(site_id, backup_id, "isolated-test")
    assert restored["verified"] and restored["counts"] == result["counts"]
    assert client.get(root + "/history", headers=owner).json()["total"] == 1


def test_optional_backup_connectors_are_scoped(tmp_path, monkeypatch):
    calls = []
    options = tmp_path / "mysql.cnf"
    options.write_text("[client]\n", encoding="utf-8")
    settings = get_settings()
    monkeypatch.setattr(settings, "operations_mysql_site_id", "site-a")
    monkeypatch.setattr(settings, "operations_mysql_database", "orders")
    monkeypatch.setattr(settings, "operations_mysql_option_file", str(options))
    monkeypatch.setattr(settings, "operations_oss_site_id", "site-a")
    monkeypatch.setattr(settings, "operations_oss_prefix", "oss://fixture-bucket/backup")

    def run(tool, *args, **kwargs):
        calls.append((tool, args))
        if tool == "mysqldump":
            kwargs["stdout"].write(b"CREATE TABLE orders (id INT);")

    monkeypatch.setattr(backup_connectors, "_run", run)
    archive = tmp_path / "fixture.zip"
    with ZipFile(archive, "w") as bundle:
        assert backup_connectors.export_mysql("other-site", bundle) is None
        mysql = backup_connectors.export_mysql("site-a", bundle)
    assert mysql["bytes"] > 0 and mysql["entry"] == "mysql.sql"
    assert backup_connectors.archive_oss("other-site", archive) is None
    assert backup_connectors.archive_oss("site-a", archive) == "uploaded"
    assert calls[0][1][-1] == "orders"
    assert calls[1][1][-4:] == ("oss://fixture-bucket/backup/site-a/fixture.zip", "--acl", "private", "--force")
