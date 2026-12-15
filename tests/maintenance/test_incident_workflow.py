import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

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
    SiteObservation,
    SiteTopology,
    SupportCase,
    Tenant,
    WebsiteProfile,
    WorkspaceEvent,
    _now,
)
from app.services import incident_notifications, site_reports
from app.services.incident_evidence import window_logs
from app.services.maintenance_timeline import _utc_event_time, event_at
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


def test_http_alert_replay_keeps_diagnosis_on_old_instance_and_window(client, monkeypatch):
    from app.container import get_container
    from app.services import custom_model, incident_evidence, managed_assist, managed_monitor, support_diagnosis
    from app.services.site_history import record_metrics
    from app.services.support_evidence import context_for_session

    owner, site_id = make_site(client, "workflow-scoped-http")
    start = (_now() - timedelta(hours=2)).replace(second=0, microsecond=0)
    end = start + timedelta(minutes=5)
    old_id, new_id = "a" * 64, "b" * 64
    old_image, new_image = "sha256:" + "c" * 64, "sha256:" + "d" * 64
    window = {"from": event_at(None, start), "until": event_at(None, end)}
    old_state = {"name": "checkout-api", "instance_id": old_id, "image_id": old_image,
                 "created_at": event_at(None, start - timedelta(days=1)), "addresses": ["172.20.0.10"],
                 "status": "running", "oom_killed": False, "exit_code": 0}
    new_state = {**old_state, "instance_id": new_id, "image_id": new_image,
                 "created_at": event_at(None, end + timedelta(minutes=1))}
    historical_gateway = [
        (start + timedelta(minutes=1), 502, "172.20.0.10:8000"),
        (start + timedelta(minutes=1, milliseconds=500), 504, "172.20.0.10:8000"),
        (start + timedelta(minutes=2, seconds=2), 200, "172.20.0.20:8000"),
        (end, 504, "172.20.0.10:8000"),
        (end + timedelta(minutes=2), 504, "172.20.0.10:8000"),
    ]
    monkeypatch.setattr(managed_monitor, "_poll_site", lambda *_: asyncio.sleep(0))
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        site.agent_token_hash = "local-fixture"
        site.data = {**site.data, "versions": new_image}
        tenant_id, user_id = site.tenant_id, site.user_id
        db.add(SiteTopology(site_id=site_id, tenant_id=tenant_id, data={"containers": [new_state]}))
        incident = Incident(tenant_id=site.tenant_id, site_id=site_id, kind="rule",
                            severity="P1", fingerprint="scoped-checkout", status="resolved", opened_at=end,
                            data={"analysis_complete": True,
                                  "rule_result": {**window, "path": "/checkout", "metric": "http_5xx",
                                                  "value": 2, "samples": 3}})
        db.add(incident)
        for idx, (at, status, addr) in enumerate(historical_gateway):
            raw = f'{event_at(None, at)} GET /checkout HTTP/1.1 {status} elapsed=3s upstream_addr="{addr}"'
            db.add(SiteObservation(site_id=site_id, id=f"http-gateway-{idx}", kind="log", source="nginx_access",
                                   at=at, path="/checkout", status=status, elapsed_ms=3000, text=raw,
                                   data={"clock": "log"}))
        for at, state in [(start + timedelta(minutes=4), old_state),
                          (start + timedelta(minutes=4, seconds=10), old_state),
                          (end + timedelta(minutes=2), new_state)]:
            record_metrics(db, site_id, {}, at, containers=[state])
            db.flush()
        db.flush()
        incident_id = incident.id
        db.commit()

    async def node_read(_tenant, _site, action, args):
        assert action == "tail_container_logs"
        assert args["instance_id"] == old_id and args["window"] == window
        return {"instance_id": old_id, "image_id": old_image, "text": "\n".join([
            f"{event_at(None, start + timedelta(minutes=2))} OLD_QUEUEPOOL_TIMEOUT",
            f"{event_at(None, end + timedelta(minutes=2))} NEW_RELEASE_MARKER",
        ])}

    monkeypatch.setattr(incident_evidence.executor, "execute_readonly", node_read)
    asyncio.run(incident_evidence.capture(incident_id))
    snapshot = client.get(f"{MANAGED}/incidents/{incident_id}/snapshot", headers=owner).json()
    assert new_image not in json.dumps(snapshot)
    scoped = snapshot["http_evidence"]
    assert scoped["window"] == window and scoped["path"] == "/checkout"
    assert scoped["instance"]["instance_id"] == old_id and scoped["instance"]["image_id"] == old_image
    for name, count in (("gateway", 2), ("application", 1), ("containers", 2)):
        evidence = scoped[name]
        assert evidence["instance_id"] == old_id and evidence["samples"] == count
        first, last = (_utc_event_time(evidence[key]) for key in ("from", "until"))
        assert _utc_event_time(start) <= first <= last < _utc_event_time(end)
        assert evidence["gaps"]
    assert scoped["gateway"]["status_codes"] == {"502": 1, "504": 1}
    assert scoped["gateway"]["from"] == event_at(None, historical_gateway[0][0])
    assert scoped["gateway"]["until"] == event_at(None, historical_gateway[1][0])
    assert "OLD_QUEUEPOOL_TIMEOUT" in json.dumps(snapshot) and "NEW_RELEASE_MARKER" not in json.dumps(snapshot)

    async def no_live_read(*_):
        raise AssertionError("历史告警复盘不得查询当前节点")

    def model_turn(messages, tools, **_kwargs):
        context = messages[0]["content"]
        assert old_image in context and "OLD_QUEUEPOOL_TIMEOUT" in context
        assert new_image not in context and "NEW_RELEASE_MARKER" not in context
        assert {item["function"]["name"] for item in tools} == {"search_runbook"}
        return {"role": "assistant", "content": "请检查故障窗口内的连接池记录。"}

    monkeypatch.setattr(incident_evidence.executor, "execute_readonly", no_live_read)
    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(
        _api=SimpleNamespace(tool_turn=model_turn),
    ))
    response = client.post(f"{MANAGED}/sites/{site_id}/assist", headers=owner, json={
        "question": "复盘这次 502/504 告警", "incident_id": incident_id, "evidence": "NEW_RELEASE_MARKER",
    })
    trace = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert response.is_success and trace[-1]["summary"]["status"] == "completed"
    assert old_image in response.text and new_image not in response.text and "NEW_RELEASE_MARKER" not in response.text

    def report_turn(messages, tools, **_kwargs):
        assert old_image in messages[0]["content"] and "OLD_QUEUEPOOL_TIMEOUT" in messages[0]["content"]
        assert new_image not in json.dumps(messages) and "NEW_RELEASE_MARKER" not in json.dumps(messages)
        assert {tool["function"]["name"] for tool in tools} == {"search_runbook"}
        return {"role": "assistant", "content": json.dumps({"summary": "旧实例连接池超时，DB 侧原因待确认"})}

    monkeypatch.setattr(custom_model, "active_llm", lambda _: SimpleNamespace(
        _api=SimpleNamespace(tool_turn=report_turn),
    ))
    managed_monitor._attach_case(incident_id)
    with SessionLocal() as db:
        case_id = db.get(Incident, incident_id).case_id
        context = context_for_session(db, case_id, tenant_id, user_id)
    result = support_diagnosis.run_personal(get_container(), {
        "session_id": case_id, "tenant_id": tenant_id, "user_id": user_id, "support_context": context,
        "support_workflow": "diagnose", "question": "排查本次 502/504",
        "history": [{"role": "assistant", "content": "NEW_RELEASE_MARKER"}],
    })
    assert result["end_reason"] == "answered"
    assert result["support_report"]["evidence_scope"]["http_evidence"] == scoped

    # 复核只合并本次确认后的结果，原告警窗口和实例保持不变。
    from app.services.support_report import case_dict

    with SessionLocal() as db:
        case = db.get(SupportCase, case_id)
        initial = case.data["evidence"]
        plan = {"revision": 2, "evidence_ids": [item["id"] for item in initial], "steps": []}
        old = {"id": "old", "kind": "check_result", "plan_revision": 1, "text": "QueuePool timeout"}
        for path, code, expected in (("/checkout", 200, "sample_recovered"), ("/checkout", 502, "still_failing"),
                                     ("/other", 200, "inconclusive")):
            fresh = {"id": "fresh", "kind": "check_result", "plan_revision": 2, "text": "\n".join(
                f"{event_at(None, end + timedelta(seconds=i))} GET {path} HTTP/1.1 {code}" for i in (1, 2, 3)
            )}
            case.data = {**case.data, "plan": plan, "evidence": [*initial, old, fresh]}
            review = context_for_session(db, case_id, tenant_id, user_id)
            assert review["http_evidence"] == scoped
            assert [item["id"] for item in review["evidence"] if item["kind"] == "check_result"] == ["fresh"]
            assert support_diagnosis.choose_workflow("核对复测结果", review) == "review"
            checks = support_diagnosis.analyze_samples(review)["verification"]
            assert checks == case_dict(case)["sample_checks"]["verification"]
            assert checks["verdict"] == expected


def test_metric_snapshot_ignores_unrelated_http_probe():
    from app.services.incident_evidence import snapshot_view

    window = {"from": "2026-12-10T08:00:00Z", "until": "2026-12-10T08:05:00Z"}
    probe = {"http_status": 502, "source_url": "https://example.test/health"}
    for metric in ("mem_pct", "disk_pct", "latency_p95"):
        snapshot = {**window, "rule": {**window, "metric": metric, "path": "/checkout"},
                    "probes": [probe], "logs": [{"source": "application", "lines": [{"text": "busy"}]}]}
        assert snapshot_view(snapshot, {"opening_probe": probe}) == snapshot
    legacy = {**window, "probes": [probe], "logs": [{"source": "application", "lines": [{"text": "busy"}]}]}
    assert snapshot_view(legacy, {"opening_probe": {"state": "normal", "http_status": 200}}) == legacy
    assert snapshot_view(legacy, {}, kind="agent_offline") == legacy
    assert "http_evidence" in snapshot_view(legacy, {})


def test_old_http_snapshot_without_instance_labels_evidence_gap(client):
    owner, site_id = make_site(client, "workflow-legacy-http")
    end = _now() - timedelta(hours=1)
    window = {"from": event_at(None, end - timedelta(minutes=5)), "until": event_at(None, end)}
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        rule = {**window, "path": "/health", "metric": "latency_p95", "value": 3000, "samples": 2}
        incident = Incident(tenant_id=site.tenant_id, site_id=site_id, kind="rule", severity="P1",
                            fingerprint="legacy-checkout", status="resolved", opened_at=end,
                            data={"rule_result": rule, "analysis_complete": True})
        db.add(incident)
        db.flush()
        incident_id = incident.id
        db.add(IncidentEvidence(incident_id=incident_id, data={
            **window, "site_id": site_id, "items": [], "probes": [], "rule": rule,
            "route_runtime": {"target": "checkout", "image": "unknown-live-version"},
            "logs": [{"source": "nginx_access", "lines": [{
                "text": f'{window["from"]} GET /health HTTP/1.1 504 elapsed=3s',
            }]}],
        }))
        db.commit()
    snapshot = client.get(f"{MANAGED}/incidents/{incident_id}/snapshot", headers=owner).json()
    scope = snapshot["http_evidence"]
    assert scope["window"] == window and scope["instance"] is None
    assert all(scope[name]["samples"] == 0 and scope[name]["gaps"] for name in ("gateway", "application", "containers"))
    assert snapshot["logs"] == [] and "route_runtime" not in snapshot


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


def test_chart_fallback_excludes_expired_and_future_probes(client):
    owner, site_id = make_site(client, "workflow-fallback-window")
    now = _now()
    url = f"{MANAGED}/sites/{site_id}/metrics-series"
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        probes = [{"state": "abnormal", "http_status": 502, "elapsed_ms": 100,
                   "collected_at": event_at(None, now + timedelta(hours=hours))} for hours in (-48, -2, 1)]
        site.data = {**site.data, "managed_probe_history": probes}
        db.commit()
    day = client.get(url, headers=owner, params={"range": "24h"}).json()["panels"]["latency"]["series"][0]
    assert day["points"] == [[probes[1]["collected_at"], 100]]
    assert [item["at"] for item in day["anomalies"]] == [probes[1]["collected_at"]]
    hour = client.get(url, headers=owner, params={"range": "1h"}).json()["panels"]["latency"]["series"][0]
    assert hour["points"] == hour["anomalies"] == []
    week = client.get(url, headers=owner, params={"range": "7d"}).json()["panels"]
    assert week["latency"]["series"][0]["points"] == [[p["collected_at"], 100] for p in probes[:2]]
    assert not week["cpu"]["series"][0]["points"]


def test_full_day_chart_keeps_latest_peak_and_abnormal_samples(client):
    from app.services.managed_context import query_metric_trend

    owner, site_id = make_site(client, "workflow-full-day")
    now = _now()
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        tenant = site.tenant_id
        for i in range(1440):
            db.add(SiteObservation(site_id=site_id, id=str(i), kind="metric", source="host",
                                   at=now - timedelta(minutes=1439 - i),
                                   data={"cpu_pct": {0: 5, 701: 99, 1439: 76}.get(i, 10)}))
        for i in range(1, 288):
            db.add(WorkspaceEvent(tenant_id=tenant, user_id=site.user_id, resource_type="site_observation",
                                  resource_id=site_id, kind=site_reports.SAMPLE_EVENT,
                                  detail={"state": "normal", "elapsed_ms": 50}, created_at=now - timedelta(minutes=5 * i)))
        site_reports.record_sample(db, site, {"state": "abnormal", "elapsed_ms": 850, "http_status": 502}, True)
        db.commit()
        samples = site_reports._samples(db, site, now - timedelta(minutes=6), _now() + timedelta(seconds=1))
        assert len(samples) == 2 and site_reports._p95(samples) == 50
    panels = client.get(f"{MANAGED}/sites/{site_id}/metrics-series?range=24h", headers=owner).json()["panels"]
    cpu = panels["cpu"]["series"][0]["points"]
    trend = query_metric_trend(tenant, site_id, "24h", chart=True)["series"]["cpu_pct"]
    assert cpu == trend["points"]
    assert panels["cpu"]["series"][0]["samples"] == 1440 > len(cpu)
    assert panels["cpu"]["series"][0]["mean"] == trend["mean"] == 10.1
    assert (cpu[0][1], max(value for _, value in cpu), cpu[-1][1]) == (5, 99, 76)
    latency = panels["latency"]["series"][0]
    anomaly, = latency["anomalies"]
    assert anomaly["label"] == "HTTP 502" and [anomaly["at"], 850] in latency["points"]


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
