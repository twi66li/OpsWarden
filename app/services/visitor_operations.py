"""专用访客站点的只读运维样本，不登记任何待执行任务。"""

from datetime import timedelta, timezone

from app.db.models import (
    AgentRun,
    AgentRunEvent,
    ApprovalTicket,
    ChatSession,
    Incident,
    IncidentEvidence,
    SiteTopology,
    WebsiteProfile,
    WorkspaceEvent,
    _now,
)
from app.services.maintenance_timeline import event_at
from app.services.managed_activity import events
from app.services.managed_context import REPLAY_SITE
from app.services.site_reports import _p95
from app.services.visitor_service import DEMO_RECORD_PREFIX, VISITOR_ID, VISITOR_TENANT

SCENARIOS = (
    {
        "key": "checkout", "site_id": "visitor-example-site", "path": "/orders/checkout",
        "title": "结算接口连续返回 502", "service": "checkout-api", "status": "awaiting_approval", "severity": "P1",
        "http": 502, "latency": (91, 102, 142, 163, 188), "action": "restart_container",
        "cpu": (26, 38, 72, 49, 14), "memory": (51, 64, 93, 88, 48),
        "error": "connect() failed (111: Connection refused) while connecting to upstream",
        "note": "外部探针连续三次失败，Agent 记录 checkout-api 已退出。等待审批，仅重启该容器，随后复测结算入口。",
    },
    {
        "key": "billing", "site_id": "visitor-demo-site-billing", "path": "/reports/export",
        "title": "报表导出 P95 超过 800 ms", "service": "export-worker", "status": "open", "severity": "P2",
        "http": 200, "latency": (125, 148, 890, 1080, 1230),
        "cpu": (32, 34, 45, 43, 46), "memory": (58, 58, 60, 62, 62),
        "error": "upstream response time=1.230s; export queue waiting=982ms",
        "note": "导出请求均返回 200，耗时集中在队列等待。正在核对大文件任务占位和尺寸分组 P95。",
    },
    {
        "key": "staging", "site_id": "visitor-demo-site-staging", "path": "/search/health",
        "title": "预发搜索探针 504，恢复后复测通过", "service": "staging-api", "status": "resolved", "severity": "P2",
        "http": 504, "latency": (77, 82, 1500, 1502, 1510), "action": "reload_nginx_safe",
        "cpu": (18, 21, 19, 17, 16), "memory": (39, 40, 40, 40, 41),
        "error": "upstream timed out (110: Connection timed out) while reading response header",
        "note": "复核发现网关仍指向旧上游。恢复已验证配置后，外部探针两次返回 200，容器保持运行。",
    },
)


def _stamp(at):
    return event_at(None, at)


def _approval(db, row, incident, at, resolved):
    if not row.get("action"):
        return
    ticket_id = incident.id + "-approval"
    state_hash = "demo-" + row["key"] + "-gateway-state"
    result = {"demo": True, "trace": []}
    if resolved:
        result.update(decision_at=_stamp(at + timedelta(minutes=6)), trace=[
            {"phase": "precheck", "at": _stamp(at + timedelta(minutes=7)), "state_hash": state_hash,
             "probe": {"state": "abnormal", "status": 504}},
            {"phase": "execution", "at": _stamp(at + timedelta(minutes=8)), "message": "按审批范围恢复上一个已验证配置"},
            {"phase": "retest", "at": _stamp(resolved), "containers_healthy": True,
             "samples": [{"state": "normal", "status": 200}, {"state": "normal", "status": 200}]},
        ])
    db.add(ApprovalTicket(id=ticket_id, tenant_id=VISITOR_TENANT, incident_id=incident.id, thread_id=ticket_id,
                          action=row["action"], params={"use_previous": True} if resolved else {"target": row["service"]},
                          expected_state_hash=state_hash, status="succeeded" if resolved else "pending",
                          expires_at=at + timedelta(days=1), created_at=at + timedelta(minutes=3), result=result))


def _audit(db, row, incident, at):
    session_id = incident.id + "-audit"
    run_id = incident.id + "-run"
    db.add(ChatSession(id=session_id, tenant_id=VISITOR_TENANT, user_id=VISITOR_ID,
                       title=row["title"], created_at=at))
    db.add(AgentRun(id=run_id, tenant_id=VISITOR_TENANT, session_id=session_id, mode="site_assist",
                    status="completed", event_seq=3, created_at=at, updated_at=at + timedelta(seconds=3),
                    data={"demo": True, "managed_site_id": row["site_id"], "incident_id": incident.id}))
    db.flush()
    for seq, (kind, detail) in enumerate((
        ("phase", {"phase": "收集示例证据", "status": "ok"}),
        ("tool", {"name": "query_nginx_slow_summary" if row["http"] == 200 else "tail_log", "executed": True,
                  "status": "ok", "duration_ms": 75}),
        ("agent_end", {"end_reason": "answered", "status": "completed"}),
    ), 1):
        db.add(AgentRunEvent(run_id=run_id, tenant_id=VISITOR_TENANT, kind=kind, seq=seq, detail=detail,
                             created_at=at + timedelta(seconds=seq)))


def ensure_visitor_operations(db):
    db.flush()
    if not db.get(WebsiteProfile, REPLAY_SITE):
        db.add(WebsiteProfile(id=REPLAY_SITE, tenant_id=VISITOR_TENANT, user_id=VISITOR_ID,
                              data={"name": "Docker 靶站（实测回放）", "framework": "FastAPI + Nginx",
                                    "deployment": "Docker Compose", "doc_ids": [], "url": "",
                                    "notes": "只读查看已记录的主机、探针、审批和复测。"}))
    now = _now().replace(second=0, microsecond=0)
    for index, row in enumerate(SCENARIOS):
        site = db.get(WebsiteProfile, row["site_id"])
        incident_id = DEMO_RECORD_PREFIX + "ops-" + row["key"]
        if (not site or site.tenant_id != VISITOR_TENANT or site.user_id != VISITOR_ID
                or db.get(Incident, incident_id)):
            continue
        at = now - timedelta(days=index, hours=2 + index)
        start, end = at - timedelta(minutes=10), at + timedelta(minutes=4)
        resolved = at + timedelta(minutes=12) if row["status"] == "resolved" else None
        probes = []
        access = []
        for i, (minute, latency) in enumerate(zip((-8, -5, -2, -1, 0), row["latency"], strict=True)):
            sample_at = _stamp(at + timedelta(minutes=minute))
            status = 200 if i < 2 else row["http"]
            probes.append({"collected_at": sample_at, "http_status": status, "elapsed_ms": latency,
                           "state": "normal" if status == 200 else "abnormal"})
            access.append({"at": sample_at, "text": f'{sample_at} "GET {row["path"]} HTTP/1.1" {status} {latency}ms'})
        level = "warn" if row["http"] == 200 else "error"
        errors = [{"at": _stamp(at), "text": f'{_stamp(at)} [{level}] {row["service"]} {row["error"]} path={row["path"]}'}]
        latency_rule = row["http"] == 200
        rule = {"path": row["path"], "metric": "p95_ms" if latency_rule else "consecutive_failures",
                "value": max(row["latency"]) if latency_rule else 3, "samples": len(probes),
                "from": _stamp(start), "until": _stamp(end)}
        incident = Incident(id=incident_id, tenant_id=VISITOR_TENANT, site_id=site.id, fingerprint=incident_id,
                            kind="rule" if latency_rule else "application", severity=row["severity"], status=row["status"],
                            opened_at=at, resolved_at=resolved,
                            data={"demo": True, "analysis_complete": True, "rule_name": row["title"], "probe": probes[-1],
                                  "endpoint": row["path"], "demo_report": {"summary": row["note"]}})
        db.add(incident)
        db.flush()
        _approval(db, row, incident, at, resolved)
        _audit(db, row, incident, at)
        for event_time, label, kind, state in [(at, row["title"], "managed_probe", "abnormal"),
                                               (resolved, "双次复测均返回 HTTP 200", "http_probe_normal", "normal")]:
            if event_time is not None:
                db.add(WorkspaceEvent(tenant_id=VISITOR_TENANT, user_id=VISITOR_ID, resource_type="site",
                                      resource_id=site.id, kind=kind, created_at=event_time,
                                      detail={"title": label, "state": state, "incident_id": incident_id,
                                              "note": "只读教学样本"}))
        db.flush()
        timeline = events(db, site, site.id, 1, "", "", now=end.replace(tzinfo=timezone.utc),
                          since=start.replace(tzinfo=timezone.utc))
        logs = [{"source": source, "status": "available", "reason": "演示日志", "lines": lines}
                for source, lines in (("nginx_access", access), ("nginx_error", errors))]
        db.add(IncidentEvidence(incident_id=incident_id, data={
            **timeline, "demo": True, "site_id": site.id, "incident_id": incident_id, "opened_at": _stamp(at),
            "captured_at": _stamp(end), "probes": probes, "logs": logs, "rule": rule,
        }))
        _site_records(db, site, row, incident, at, end, resolved, probes, logs, rule)


def _site_records(db, site, row, incident, at, end, resolved, probes, logs, rule):
    fault = {"id": incident.id, "kind": incident.kind, "severity": row["severity"], "at": _stamp(at)}
    report_end = resolved or end
    report = {"id": incident.id + "-daily", "period": "daily", "from": _stamp(report_end - timedelta(days=1)),
              "until": _stamp(report_end), "created_at": _stamp(report_end), "demo": True,
              "samples": len(probes), "expected_samples": 288, "unknown": 0, "agent_missing": 0,
              "p95_ms": _p95([point for point in probes if point["state"] == "normal"]), "previous_p95_ms": None,
              "new_count": 1, "open_count": int(resolved is None), "new_incidents": [fault],
              "open_incidents": [] if resolved else [fault]}
    recovered = row["key"] == "staging"
    backups = [
        {"title": "定时站点备份", "at": _stamp(at - timedelta(hours=8)), "status": "成功",
         "detail": "已记录配置、脱敏日志和指标，共 2.4 MB"},
        {"title": "隔离恢复校验", "at": _stamp(at - timedelta(hours=7, minutes=40)),
         "status": "通过" if recovered else "待复核",
         "detail": "校验通过，抽查网关配置和 18 条日志" if recovered else "存档完整，尚待抽查恢复后的日志和配置"},
    ]
    site.data = {**site.data, "inspection_reports": [report], "demo_operations": {
        "rule": {**rule, "threshold": 800 if row["http"] == 200 else 3, "title": row["title"], "incident_id": incident.id},
        "metrics": [{"at": point["collected_at"], "cpu": row["cpu"][i], "memory": row["memory"][i],
                     "disk": 31 if recovered else 47 if row["http"] == 200 else 41}
                    for i, point in enumerate(probes)],
        "logs": {log["source"]: [line["text"] for line in log["lines"]] for log in logs},
        "last_sample_at": probes[-1]["collected_at"], "retention_days": 7,
        "backups": backups,
        "runs": [{"title": "采集故障窗口证据", "at": _stamp(at), "status": "完成", "detail": row["note"]}, *backups],
    }}
    if not db.get(SiteTopology, site.id):
        route = {"path": row["path"], "upstream": row["service"] + ":8000"}
        container = {"name": row["service"], "status": "exited" if row["key"] == "checkout" else "running"}
        db.add(SiteTopology(site_id=site.id, tenant_id=VISITOR_TENANT, updated_at=at,
                            data={"routes": [route], "containers": [container], "http": {
                                "samples": len(probes), "p95_seconds": max(row["latency"]) / 1000,
                                "slow_routes": [{"path": row["path"], "samples": len(probes),
                                                 "p95_seconds": max(row["latency"]) / 1000,
                                                 "upstream_fraction": 0.80 if row["http"] == 200 else None}],
                            }}))
