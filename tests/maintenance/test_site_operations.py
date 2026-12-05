from datetime import datetime, timedelta
from pathlib import Path
from zipfile import ZipFile

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect

from app.config import get_settings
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
from app.services import backup_connectors, site_automation, site_backup, site_rules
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
