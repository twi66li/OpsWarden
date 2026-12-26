import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from threading import Barrier
from time import monotonic, sleep

from fastapi import HTTPException

from app.container import get_container
from app.db.base import SessionLocal
from app.db.models import AgentRun, _now
from app.services import background_runs, incident_service, website_monitor
from tests.conftest import admin_create_user, register


def _kuma_webhook(client, admin_headers):
    site = client.post("/api/support/sites", headers=admin_headers,
                       json={"name": "商城监控", "url": "https://shop.example.test/health"}).json()
    base = f"/api/maintenance/sites/{site['id']}"
    preview = f"/api/managed/sites/{site['id']}/webhook-preview"
    token = client.post(base + "/webhook-token", headers=admin_headers).json()["token"]

    def notify(monitor, recovered=False, action="create", case_id=None, **heartbeat):
        payload = {"monitor": monitor, "heartbeat": {
            "status": int(recovered), "msg": "200 OK" if recovered else "502 Bad Gateway", **heartbeat,
        }}
        plan = client.post(preview, headers=admin_headers, json=payload).json()
        assert (plan["action"], plan["case_id"]) == (action, case_id)
        result = client.post(base + "/webhook", headers={"X-OpsPilot-Webhook-Token": token}, json=payload).json()
        assert result["created_case"] == (action == "create")
        if action != "create":
            assert result["case_id"] == case_id
        return result["case_id"]

    return notify


def test_kuma_recovery_matches_monitor_and_endpoint_before_reopening(client, admin_headers):
    notify = _kuma_webhook(client, admin_headers)
    monitor = {"id": 7, "name": "结账", "url": "https://shop.example.test/checkout"}
    first = notify(monitor)
    notify({**monitor, "id": 8}, True, "no_active_case")
    notify({**monitor, "url": "https://shop.example.test/cart"}, True, "no_active_case")
    notify({**monitor, "name": "结账新版"}, True, "recover", first)
    assert notify(monitor) != first

    named = {"name": "购物车", "url": "https://shop.example.test/cart"}
    cart = notify(named)
    backup = {**named, "name": "购物车备用"}
    notify(backup, True, "no_active_case")
    notify(backup, False, "merge", cart)
    notify(named, True, "recover", cart)
    notify(named, True, "no_active_case")
    notify(backup, True, "recover", cart)


def test_kuma_changed_failure_code_keeps_the_same_monitor_case(client, admin_headers):
    notify = _kuma_webhook(client, admin_headers)
    monitor = {"id": 7, "url": "https://shop.example.test/checkout"}
    backup = {**monitor, "id": 8}
    first = notify(monitor)
    other = notify(backup, msg="503 Service Unavailable")
    notify(monitor, False, "merge", first, msg="503 Service Unavailable")
    notify(monitor, True, "recover", first)
    notify(backup, True, "recover", other)
    assert notify(monitor) != first


def test_kuma_repeated_payload_after_recovery_updates_monitor_membership(client, admin_headers):
    notify = _kuma_webhook(client, admin_headers)
    monitor = {"id": 7, "url": "https://shop.example.test/cart"}
    backup = {**monitor, "id": 8}
    case_id = notify(monitor)
    notify(backup, False, "merge", case_id)
    notify(monitor, True, "recover", case_id)
    notify(monitor, False, "merge", case_id)
    notify(monitor, False, "merge", case_id)
    notify(backup, True, "recover", case_id)
    notify(monitor, True, "recover", case_id)
    case = client.get(f"/api/support/cases/{case_id}", headers=admin_headers).json()
    assert not case["incident_open"]
    assert len(case["evidence"]) == len({item["id"] for item in case["evidence"]}) == 4


def test_kuma_replayed_timestamped_heartbeat_does_not_revert_state(client, admin_headers):
    notify = _kuma_webhook(client, admin_headers)
    monitor = {"id": 7, "url": "https://shop.example.test/cart"}
    backup = {**monitor, "id": 8}
    case_id = notify(monitor, time="2026-12-20 01:00:00")
    notify(backup, False, "merge", case_id)
    notify(monitor, True, "recover", case_id, time="2026-12-20 01:01:00")
    notify(monitor, False, "merge", case_id, time="2026-12-20 01:00:00")
    notify(monitor, True, "no_active_case")
    notify(monitor, False, "merge", case_id, time="2026-12-20 01:02:00")
    notify(monitor, True, "recover", case_id, time="2026-12-20 01:01:00")
    notify(backup, True, "recover", case_id)
    notify(monitor, True, "recover", case_id, time="2026-12-20 01:03:00")


def test_probe_and_webhook_share_one_automatic_diagnosis(client, admin_headers, monkeypatch):
    site = client.post("/api/support/sites", headers=admin_headers,
                       json={"name": "自动诊断站点", "url": "https://alerts.example.test/checkout"}).json()
    base = f"/api/maintenance/sites/{site['id']}"
    token = client.post(base + "/webhook-token", headers=admin_headers).json()["token"]
    webhook_headers = {"X-OpsPilot-Webhook-Token": token}
    now = _now()
    payload = {"title": "结账 502", "endpoint": "/checkout", "summary": "HTTP 502 password=webhook-secret",
               "occurred_at": now.isoformat() + "Z"}

    monkeypatch.setattr(website_monitor, "_now", lambda: now)
    monkeypatch.setattr(website_monitor, "probe_url", lambda _: {
        "state": "abnormal", "http_status": 502, "collected_at": now.isoformat() + "Z",
    })
    assert client.put(base + "/http-monitor", headers=admin_headers,
                      json={"enabled": True, "interval_minutes": 5}).is_success
    for _ in range(2):
        website_monitor.run_due_checks()
        now += timedelta(minutes=5)

    barrier = Barrier(2, timeout=5)

    def push_webhook():
        barrier.wait()
        return client.post(base + "/webhook", headers=webhook_headers, json=payload)

    with ThreadPoolExecutor(max_workers=1) as pool:
        webhook = pool.submit(push_webhook)
        barrier.wait()
        website_monitor.run_due_checks()
        received = webhook.result(timeout=10)
    assert received.is_success, received.text
    case_id = received.json()["case_id"]
    site_path = f"/api/support/sites/{site['id']}"
    detail = client.get(site_path, headers=admin_headers).json()
    assert len(detail["cases"]) == 1
    assert detail["http_monitor"]["case_id"] == case_id

    repeated = client.post(base + "/webhook", headers=webhook_headers, json=payload).json()
    assert not repeated["created_case"] and repeated["case_id"] == case_id
    case_path = f"/api/support/cases/{case_id}"
    case = client.get(case_path, headers=admin_headers).json()
    assert len(case["evidence"]) == 2
    assert {item["source_kind"] for item in case["evidence"]} == {"webhook_alert", "scheduled_http_probe"}
    assert "webhook-secret" not in json.dumps(case) and "webhook" not in case["profile"]

    summary = "巡检和外部告警均观察到结账接口异常，根因待确认。"
    model_calls = []

    class Model:
        def tool_turn(self, messages, tools, **kwargs):
            if case["evidence"][0]["id"] not in json.dumps(messages):
                return {"role": "assistant", "content": '{"summary":"先前问题的诊断。"}'}
            model_calls.append(messages)
            return {"role": "assistant", "content": json.dumps({
                "summary": summary,
                "observations": [{"evidence_id": item["id"], "line_start": 1, "line_end": 1, "meaning": "异常观测"}
                                 for item in case["evidence"]],
            })}

    container = get_container()
    monkeypatch.setattr(container.llm, "_api", Model(), raising=False)
    monkeypatch.setattr(incident_service, "_now", lambda: _now() + timedelta(minutes=1))

    refused = []

    def at_capacity(_container, _user, body):
        if body.session_id == case_id:
            refused.append(body.session_id)
            raise HTTPException(429)

    with monkeypatch.context() as temporary:
        temporary.setattr(background_runs, "enqueue", at_capacity)
        incident_service.dispatch_pending_diagnoses(container)
    assert refused == [case_id]
    assert client.get(case_path, headers=admin_headers).json()["report"] is None

    deadline = monotonic() + 10
    while monotonic() < deadline:
        incident_service.dispatch_pending_diagnoses(container)
        saved = client.get(case_path, headers=admin_headers).json()
        if saved["report"]:
            break
        sleep(0.05)
    incident_service.dispatch_pending_diagnoses(container)
    assert saved["report"]["summary"] == summary
    assert len(saved["report"]["observations"]) == 2
    assert len(model_calls) == 1
    with SessionLocal() as db:
        runs = db.query(AgentRun).filter_by(session_id=case_id).all()
        assert [run.request_id for run in runs] == [incident_service.AUTO_DIAGNOSIS_REQUEST_ID]

    for other in ({**payload, "endpoint": "/cart"}, {**payload, "title": "数据库连接告警", "summary": "连接数耗尽"}):
        independent = client.post(base + "/webhook", headers=webhook_headers, json=other).json()
        assert independent["created_case"] and independent["case_id"] != case_id
    assert len(client.get(site_path, headers=admin_headers).json()["cases"]) == 3
    assert client.put(base + "/http-monitor", headers=admin_headers, json={"enabled": False}).is_success


def test_monitor_opens_one_case_and_keeps_it_for_manual_review(client, admin_headers, monkeypatch):
    created = client.post("/api/support/sites", headers=admin_headers,
                          json={"name": "结算巡检", "url": "https://shop.example.test/orders?secret=do-not-send"})
    site_id = created.json()["id"]
    path = f"/api/maintenance/sites/{site_id}/http-monitor"
    now = datetime(2026, 11, 18, 1)
    states = iter([502, 502, 502, 502, 200, 503, 503, 503])

    def probe(url):
        assert url == "https://shop.example.test/orders"
        status = next(states)
        return {"state": "normal" if status == 200 else "abnormal", "http_status": status,
                "collected_at": now.isoformat() + "Z", "source_url": url}

    monkeypatch.setattr(website_monitor, "_now", lambda: now)
    monkeypatch.setattr(website_monitor, "probe_url", probe)
    enabled = client.put(path, headers=admin_headers, json={"enabled": True, "interval_minutes": 5})
    assert enabled.status_code == 200, enabled.text
    other = register(client, "monitor-other-workspace", "monitor-other-secret")
    assert client.put(path, headers=other, json={"enabled": False}).status_code == 404

    def run_checks(count):
        nonlocal now
        for _ in range(count):
            website_monitor.run_due_checks()
            now += timedelta(minutes=5)
        return client.get(f"/api/support/sites/{site_id}", headers=admin_headers).json()

    assert run_checks(2)["cases"] == []
    first = run_checks(2)
    assert len(first["cases"]) == 1
    case_id = first["http_monitor"]["case_id"]
    case = client.get(f"/api/support/cases/{case_id}", headers=admin_headers).json()
    assert case["status"] == "evidence_submitted"
    assert case["evidence"][0]["source_kind"] == "scheduled_http_probe"
    assert case["evidence"][0]["text"].count("502") == 3
    activities = client.get("/api/maintenance/activity", headers=admin_headers).json()["events"]
    assert any(row["kind"] == "http_incident" and row["case_id"] == case_id for row in activities)
    recovered = run_checks(1)
    assert recovered["http_monitor"]["case_id"] is None
    assert recovered["cases"][0]["status"] == "evidence_submitted"
    again = run_checks(3)
    assert len(again["cases"]) == 2
    assert again["http_monitor"]["case_id"] != case_id
    assert client.put(path, headers=admin_headers, json={"enabled": False}).is_success


def test_handoff_shares_fixed_snapshot_with_designated_reviewer(client, admin_headers):
    reviewer = admin_create_user(client, admin_headers, "reviewing-member", "reviewing-member-secret", "viewer")
    outsider = register(client, "outsider-reviewer", "outsider-reviewer-secret")
    case = client.post("/api/support/cases", headers=admin_headers, json={"title": "待交接问题"}).json()
    case_id = case["id"]
    api = f"/api/support/cases/{case_id}"
    assert client.post(api + "/evidence", headers=admin_headers, json={
        "label": "原证据", "text": "ERROR HTTP 502",
    }).is_success
    handoff = f"/api/maintenance/cases/{case_id}/handoff"
    assert client.put(handoff, headers=admin_headers, json={"recipient": "outsider-reviewer", "note": "请核对"}).status_code == 404
    assert client.put(handoff, headers=admin_headers, json={"recipient": "reviewing-member", "note": "请核对"}).is_success
    assert client.post(api + "/evidence", headers=admin_headers, json={
        "label": "交接后的证据", "text": "ERROR HTTP 503",
    }).is_success

    inbox = "/api/maintenance/handoffs"
    item = client.get(inbox, headers=reviewer).json()["items"][0]
    assert [row["label"] for row in item["snapshot"]["evidence"]] == ["原证据"]
    assert client.get(inbox, headers=outsider).json()["items"] == []
    assert client.get(api, headers=reviewer).status_code == 404
    review_url = f"{inbox}/{case_id}/review"
    review = {"version": item["version"], "status": "changes_requested", "note": "请补充操作后的日志"}
    assert client.post(review_url, headers=outsider, json=review).status_code == 404
    assert client.post(review_url, headers=reviewer, json=review).is_success
    assert client.post(review_url, headers=reviewer, json=review).status_code == 409
    assert client.get(api, headers=admin_headers).json()["handoff"]["review_note"] == review["note"]
    assert client.delete(handoff, headers=admin_headers).is_success
    assert client.get(inbox, headers=reviewer).json()["items"] == []
