"""三个业务网站的模拟运行记录；公开回放使用独立的 Docker 采样。"""

from datetime import timedelta, timezone

from app.db.models import (
    AgentRun,
    AgentRunEvent,
    ChatSession,
    Incident,
    IncidentEvidence,
    SiteTopology,
    WebsiteProfile,
    WorkspaceEvent,
)
from app.services.maintenance_timeline import event_at
from app.services.managed_activity import events
from app.services.visitor_examples import INCIDENTS
from app.services.visitor_history import stamp
from app.services.visitor_service import DEMO_RECORD_PREFIX, VISITOR_ID, VISITOR_TENANT

SITES = {
    "visitor-example-site": {
        "name": "山岚户外商城",
        "url": "https://shanlan.example/",
        "owner": "周宁",
        "group": "零售交易",
        "notes": "销售露营和徒步装备。顾客从商品详情进入购物车，在结算时核对库存和运费。",
        "framework": "FastAPI + Nginx",
        "database": "PostgreSQL 16 + Redis 7",
        "doc_ids": ["visitor-demo-doc-nginx", "visitor-demo-doc-postgres"],
        "routes": {"/products": "catalog-api", "/cart": "cart-api", "/orders/checkout": "checkout-api"},
        "links": [("checkout-api", "postgres", "写订单与预留库存"), ("cart-api", "redis", "保存购物车")],
        "change": "缩短结算事务，库存报价移至事务外",
        "version": "checkout 2.8.4",
        "metric": "结算 P95（毫秒）",
        "threshold": 800,
        "value": 2410,
        "count": 640,
        "latency": (224, 286, 1820, 2410, 286),
        "cpu": (27, 32, 48, 51, 31),
        "mem": (54, 55, 58, 58, 55),
    },
    "visitor-demo-site-billing": {
        "name": "禾账商户服务台",
        "url": "https://hezhang.example/",
        "owner": "林岚",
        "group": "商户结算",
        "notes": "连锁门店按日核对收款流水，月初下载对账单。跨月报表和小额账单共用导出执行槽。",
        "framework": "Django + Celery",
        "database": "PostgreSQL 16 + Redis 7",
        "doc_ids": ["visitor-demo-doc-export"],
        "routes": {"/reconcile": "billing-api", "/reports/export": "export-api"},
        "links": [
            ("export-api", "redis-queue", "投递导出任务"),
            ("export-worker", "redis-queue", "领取并生成对账单"),
            ("export-worker", "postgres", "读取账单明细"),
        ],
        "change": "月结任务开始生成跨月报表",
        "version": "月结批次 2026-11",
        "metric": "小报表排队时间（秒）",
        "threshold": 120,
        "value": 487,
        "count": 1,
        "latency": (82, 95, 102, 89, 94),
        "cpu": (34, 41, 58, 61, 57),
        "mem": (56, 57, 62, 64, 63),
    },
    "visitor-demo-site-help": {
        "name": "栖木售后帮助中心",
        "url": "https://support.qimu.example/",
        "owner": "沈禾",
        "group": "客户服务",
        "notes": "用户按关键词查找安装指南、保修条款和维修网点。文章发布后由索引任务更新搜索结果。",
        "framework": "Next.js + FastAPI",
        "database": "PostgreSQL 16 + OpenSearch",
        "doc_ids": ["visitor-demo-doc-nginx"],
        "routes": {"/articles": "content-api", "/search": "search-api"},
        "links": [
            ("content-api", "postgres", "读取已发布文章"),
            ("index-worker", "opensearch", "同步文章修订版本"),
            ("search-api", "opensearch", "检索保修和安装指南"),
        ],
        "change": "发布新版保修条款及安装指南",
        "version": "内容修订 184",
        "metric": "待同步文章（篇）",
        "threshold": 5,
        "value": 12,
        "count": 12,
        "latency": (62, 69, 75, 72, 64),
        "cpu": (18, 19, 22, 24, 21),
        "mem": (39, 40, 40, 42, 40),
    },
}


def _stamp(at):
    return event_at(None, at)


def ensure_sites(db):
    for example in INCIDENTS:
        spec = SITES[example.site_id]
        site = db.get(WebsiteProfile, example.site_id)
        if site is None:
            site = WebsiteProfile(
                id=example.site_id,
                tenant_id=VISITOR_TENANT,
                user_id=VISITOR_ID,
                created_at=stamp(example.turns[0].asked_at) - timedelta(days=28),
            )
            db.add(site)
        if (site.tenant_id, site.user_id) != (VISITOR_TENANT, VISITOR_ID):
            raise ValueError("保留的访客站点编号已被占用")
        profile = {key: spec[key] for key in ("name", "url", "group", "owner", "framework", "database", "doc_ids")}
        deps = [("nginx", service, path) for path, service in spec["routes"].items()] + spec["links"]
        site.data = {
            **profile,
            "deployment": "Docker Compose",
            "environment": "production",
            "demo": True,
            "notes": spec["notes"] + "（模拟业务数据）",
            "versions": spec["version"],
            "dependencies": [{"source": a, "target": b, "note": note} for a, b, note in deps],
        }
        site.deleted_at = None
        db.flush()
        services = sorted({name for a, b, _ in deps for name in (a, b)})
        containers = [{"name": name, "status": "running", "restarts": 0} for name in services]
        end = stamp(example.turns[-1].answered_at)
        db.merge(
            SiteTopology(
                site_id=site.id,
                tenant_id=VISITOR_TENANT,
                updated_at=end,
                data={
                    "routes": [{"path": path, "upstream": name + ":8000"} for path, name in spec["routes"].items()],
                    "containers": containers,
                    "compose_services": {name: sorted({b for a, b, _ in deps if a == name}) for name in services},
                },
            )
        )
        metrics = {"cpu_pct": spec["cpu"][-1], "mem_pct": spec["mem"][-1], "disk_pct": 41}
        site.data = {
            **site.data,
            "demo_node": {
                "demo": True,
                "online": True,
                "provisioned": True,
                "metrics": metrics,
                "containers": containers,
                "last_heartbeat_at": _stamp(end),
            },
        }
        db.add(
            WorkspaceEvent(
                tenant_id=VISITOR_TENANT,
                user_id=VISITOR_ID,
                resource_type="site",
                resource_id=site.id,
                kind="site_change",
                created_at=stamp(example.review.decided_at or example.turns[0].asked_at),
                detail={
                    "title": spec["change"],
                    "version": spec["version"],
                    "actor": spec["owner"],
                    "change_kind": "release",
                    "source": "模拟业务记录",
                },
            )
        )


def _audit(db, row, incident, at):
    session_id = incident.id + "-audit"
    run_id = incident.id + "-run"
    db.add(ChatSession(id=session_id, tenant_id=VISITOR_TENANT, user_id=VISITOR_ID, title=row["title"], created_at=at))
    db.add(
        AgentRun(
            id=run_id,
            tenant_id=VISITOR_TENANT,
            session_id=session_id,
            mode="site_assist",
            status="completed",
            event_seq=3,
            created_at=at,
            updated_at=at + timedelta(seconds=3),
            data={"demo": True, "managed_site_id": row["site_id"], "incident_id": incident.id},
        )
    )
    db.flush()
    for seq, (kind, detail) in enumerate(
        (
            ("phase", {"phase": "收集示例证据", "status": "ok"}),
            (
                "tool",
                {
                    "name": "query_nginx_slow_summary" if row["http"] == 200 else "tail_log",
                    "executed": True,
                    "status": "ok",
                    "duration_ms": 75,
                },
            ),
            ("agent_end", {"end_reason": "answered", "status": "completed"}),
        ),
        1,
    ):
        db.add(
            AgentRunEvent(
                run_id=run_id,
                tenant_id=VISITOR_TENANT,
                kind=kind,
                seq=seq,
                detail=detail,
                created_at=at + timedelta(seconds=seq),
            )
        )


def ensure_visitor_operations(db):
    for example in INCIDENTS:
        spec = SITES[example.site_id]
        site = db.get(WebsiteProfile, example.site_id)
        root = DEMO_RECORD_PREFIX + example.key
        at, end = stamp(example.turns[0].asked_at), stamp(example.turns[-1].answered_at)
        resolved = bool(example.verification)
        times = [at - timedelta(minutes=10), at - timedelta(minutes=5), at, stamp(example.turns[1].asked_at), end]
        probes = [
            {"collected_at": _stamp(t), "state": "normal", "http_status": 200, "elapsed_ms": ms}
            for t, ms in zip(times, spec["latency"], strict=True)
        ]
        rule = {
            "path": example.endpoint,
            "metric": spec["metric"],
            "value": spec["value"],
            "threshold": spec["threshold"],
            "samples": spec["count"],
            "from": _stamp(times[0]),
            "until": _stamp(times[3]),
        }
        note = example.turns[-1].answer
        incident = Incident(
            id=root + "-incident",
            tenant_id=VISITOR_TENANT,
            site_id=site.id,
            case_id=root + "-case",
            fingerprint=root,
            kind="rule",
            severity=example.severity,
            status="resolved" if resolved else "open",
            opened_at=at,
            resolved_at=end if resolved else None,
            data={
                "demo": True,
                "analysis_complete": True,
                "rule_name": example.title,
                "probe": probes[-1],
                "endpoint": example.endpoint,
                "rule_result": rule,
                "demo_report": {"summary": note},
            },
        )
        db.add(incident)
        db.flush()
        _audit(
            db, {"title": example.title, "site_id": site.id, "http": 200}, incident, stamp(example.turns[1].asked_at)
        )
        readings = [{"at": _stamp(times[3]), "text": line} for line in example.evidence.splitlines()]
        access = [
            {
                "at": p["collected_at"],
                "text": f"{p['collected_at']} GET {example.endpoint} HTTP/1.1 200 elapsed_ms={p['elapsed_ms']}",
            }
            for p in probes
        ]
        logs = [
            {"source": "nginx_access", "status": "available", "reason": "模拟探针请求", "lines": access},
            {"source": "application", "status": "available", "reason": "模拟业务日志", "lines": readings},
        ]
        for when, kind, title in [(at, "managed_probe", example.title), (end, "analysis_completed", note)]:
            db.add(
                WorkspaceEvent(
                    tenant_id=VISITOR_TENANT,
                    user_id=VISITOR_ID,
                    resource_type="site",
                    resource_id=site.id,
                    kind=kind,
                    created_at=when,
                    detail={"title": title, "incident_id": incident.id},
                )
            )
        db.flush()
        timeline = events(
            db,
            site,
            site.id,
            1,
            "",
            "",
            now=end.replace(tzinfo=timezone.utc),
            since=times[0].replace(tzinfo=timezone.utc),
        )
        db.add(
            IncidentEvidence(
                incident_id=incident.id,
                data={
                    **timeline,
                    "demo": True,
                    "site_id": site.id,
                    "incident_id": incident.id,
                    "opened_at": _stamp(at),
                    "captured_at": _stamp(end),
                    "probes": probes,
                    "logs": logs,
                    "rule": rule,
                },
            )
        )
        backup_time = at - timedelta(hours=5)
        backup = {
            "title": site.data["name"] + "配置与元数据备份",
            "at": _stamp(backup_time),
            "status": "完成",
            "detail": "已保存配置与数据库目录清单，保留期 7 天。",
        }
        metrics = [
            {"at": _stamp(t), "cpu": cpu, "memory": mem, "disk": 41}
            for t, cpu, mem in zip(times, spec["cpu"], spec["mem"], strict=True)
        ]
        site.data = {
            **site.data,
            "probe_history": probes,
            "health_check": probes[-1],
            "inspection_reports": [
                {
                    "id": root + "-daily",
                    "period": "daily",
                    "from": _stamp(times[0]),
                    "until": _stamp(end),
                    "created_at": _stamp(end),
                    "demo": True,
                    "samples": 5,
                    "expected_samples": 5,
                    "unknown": 0,
                    "agent_missing": 0,
                    "p95_ms": max(spec["latency"]),
                    "new_count": 1,
                    "open_count": int(not resolved),
                    "new_incidents": [
                        {"id": incident.id, "at": _stamp(at), "kind": "rule", "severity": example.severity}
                    ],
                    "open_incidents": []
                    if resolved
                    else [{"id": incident.id, "at": _stamp(at), "kind": "rule", "severity": example.severity}],
                }
            ],
            "demo_operations": {
                "rule": {**rule, "title": example.title, "incident_id": incident.id},
                "metrics": metrics,
                "logs": {log["source"]: [line["text"] for line in log["lines"]] for log in logs},
                "last_sample_at": _stamp(end),
                "retention_days": 7,
                "backups": [backup],
                "runs": [{"title": "核对" + example.endpoint, "at": _stamp(end), "status": "完成", "detail": note}],
            },
        }
