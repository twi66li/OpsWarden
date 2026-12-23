"""三个业务网站的模拟运行记录；公开回放使用独立的 Docker 采样。"""

from datetime import timedelta, timezone

from app.db.models import (
    AgentRun,
    AgentRunEvent,
    Incident,
    IncidentEvidence,
    Message,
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
        "routes": {"/products": "catalog-api", "/cart": "cart-api", "/orders/checkout": "checkout-api"},
        "links": [("checkout-api", "postgres", "写订单与预留库存"), ("cart-api", "redis", "保存购物车")],
        "change": "缩短结算事务，库存报价移至事务外",
        "change_log": "canary=10%",
        "disk": 41, "backup_days": (0, 1, 2),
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
        "routes": {"/reconcile": "billing-api", "/reports/export": "export-api"},
        "links": [
            ("export-api", "redis-queue", "投递导出任务"),
            ("export-worker", "redis-queue", "领取并生成对账单"),
            ("export-worker", "postgres", "读取账单明细"),
        ],
        "change": "月结任务开始生成跨月报表",
        "change_log": "submitted=6",
        "disk": 68, "backup_days": (0, 1, 2, 3, 4),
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
        "routes": {"/articles": "content-api", "/search": "search-api"},
        "links": [
            ("content-api", "postgres", "读取已发布文章"),
            ("index-worker", "opensearch", "同步文章修订版本"),
            ("search-api", "opensearch", "检索保修和安装指南"),
        ],
        "change": "发布新版保修条款及安装指南",
        "change_log": "published=12",
        "disk": 53, "backup_days": (0, 3),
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
        profile = {key: spec[key] for key in ("name", "url", "group", "owner", "framework", "database")}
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
        metrics = {"cpu_pct": spec["cpu"][-1], "mem_pct": spec["mem"][-1], "disk_pct": spec["disk"]}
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


# 每轮沿用案例的提问和时间，模拟用量只写入演示轨迹，不进计费账本。
AUDITS = {
    "ridge-checkout": (
        ("对比商品与结算路由", 2163, ("query_nginx_slow_summary", 326), ("query_metric_trend", 62)),
        ("拆分连接等待和 SQL 耗时", 4587, ("tail_log", 94), ("inspect_site_topology", 42),
         ("search_runbook", 685), ("get_container_stats", 1126)),
        ("复核灰度窗口与重复订单", 1972, ("query_nginx_slow_summary", 279), ("tail_log", 83)),
    ),
    "ledger-export": (
        ("核对导出请求与队列时间", 1726, ("tail_log", 105), ("query_metric_trend", 74)),
        ("追踪 R1738 与执行槽占用", 3518, ("list_containers", 53), ("tail_container_logs", 184),
         ("get_container_stats", 3000, "timeout"), ("get_container_stats", 1263)),
        ("核对分队列验收条件", 1435, ("search_runbook", 418)),
    ),
    "help-index": (
        ("对比文章直链与搜索命中", 1648, ("tail_log", 81), ("inspect_recent_changes", 176)),
        ("比对内容版本与索引消费确认", 3271, ("tail_container_logs", 164), ("inspect_site_topology", 37),
         ("search_runbook", 459, "no_samples")),
        ("复测索引版本与三个对照词", 2065, ("tail_log", 68), ("query_metric_trend", 51)),
    ),
}

# 与案例原始证据共用北京时间。保留原文便于从诊断报告反查。
LOG_CONTEXT = {
    "ridge-checkout": (
        ["20:04:32 INFO checkout-api pool size=20 checked_out=7 waiting=0",
         "20:09:17 INFO gateway route=/products status=200 elapsed_ms=114 rid=ck-702",
         "20:12:48 WARN inventory quote_ms=1640 in_transaction=true rid=ck-718"],
        ["20:15:32 WARN checkout-api acquire_ms=1812 sql_ms=32 rid=ck-733",
         "20:17:56 INFO postgres blocking_sessions=0 active_connections=20",
         "20:30:05 INFO deploy checkout-api canary=10% quote_before_transaction=true",
         "20:34:21 INFO checkout-api acquire_ms=24 sql_ms=33 quote_ms=166 rid=ck-821",
         "20:39:00 INFO deploy checkout-api traffic=100% health=passing"],
    ),
    "ledger-export": (
        ["09:05:12 INFO scheduler batch=2026-11 queue=exports submitted=6",
         "09:05:18 INFO export-worker busy=6/6 batch=2026-11 oldest_wait_s=0",
         "09:07:02 INFO billing-api POST /reports/export status=202 job=R1738 rows=218"],
        ["09:15:17 INFO export-worker job=R1738 artifact_bytes=28714 status=ready",
         "09:15:23 INFO billing-api GET /reports/R1738 status=200 elapsed_ms=89",
         "09:17:36 INFO export-worker queue=exports busy=5/6 pending=4",
         "09:20:11 WARN scheduler queue=exports short_jobs_waiting=3 oldest_wait_s=189",
         "09:30:22 INFO billing-api dashboard=settlement status=200 elapsed_ms=94"],
    ),
    "help-index": (
        ["13:59:44 INFO indexer alias=articles-read revision=183 backlog=0",
         "14:02:12 INFO cms batch=pub-184 published=12 target_revision=184",
         "14:03:28 WARN publisher batch=pub-184 ack_timeout_ms=3000 pending=12"],
        ["14:06:38 INFO search query=壁挂安装 hits=0 index_revision=183 rid=sr-804",
         "14:09:17 WARN indexer batch=pub-184 received=0 expected=12 retry=2",
         "14:10:06 INFO cms batch=pub-184 live=12 missing_from_index=12",
         "14:16:07 INFO publisher replay=pub-184 scope=missing count=12",
         "14:17:32 INFO indexer batch=pub-184 upserted=12 rejected=0 duplicates=0",
         "14:18:03 INFO search alias=articles-read index_revision=184 refresh=ok"],
    ),
}


def _audit(db, example, root):
    cited_at = {message.created_at for message in db.query(Message).filter_by(
        tenant_id=VISITOR_TENANT, session_id=root + "-chat", role="assistant"
    ) if (message.meta or {}).get("hits")}
    for i, (turn, (phase, tokens, *tools)) in enumerate(zip(example.turns, AUDITS[example.key], strict=True)):
        at = stamp(turn.asked_at)
        run_id = root + ("-incident-run" if i == 1 else f"-run-{i}")
        run = db.get(AgentRun, run_id)
        if run and (run.tenant_id != VISITOR_TENANT or not run.data.get("demo")):
            continue
        steps = [("phase", {"phase": phase, "status": "ok"})]
        # 引用与该轮对话共享来源。首次未命中时保留失败记录，再补一次成功检索。
        found = any(tool[0] == "search_runbook" and len(tool) == 2 for tool in tools)
        if stamp(turn.answered_at) in cited_at and not found:
            tools.append(("search_runbook", 328 + 47 * i))
        for tool, duration, *outcome in tools:
            steps.append(("tool", {"name": tool, "executed": True, "status": outcome[0] if outcome else "ok",
                                   "duration_ms": duration}))
        steps.extend([
            ("model_call", {"status": "ok", "usage": {"total_tokens": tokens}, "duration_ms": tokens + 420}),
            ("phase", {"phase": turn.answer, "status": "ok"}),
            ("agent_end", {"end_reason": "answered", "status": "completed"}),
        ])
        if not run:
            run = AgentRun(id=run_id, tenant_id=VISITOR_TENANT, created_at=at, status="completed")
            db.add(run)
        run.session_id = root + "-chat"
        run.mode = "chat" if len(tools) == 1 and tools[0][0] == "search_runbook" else "site_assist"
        run.event_seq = len(steps)
        run.updated_at = stamp(turn.answered_at)
        run.data = {"demo": True, "managed_site_id": example.site_id, "incident_id": root + "-incident",
                    "question": turn.question, "result": {"end_reason": "answered"}, "phase": phase}
        db.flush()
        saved = {e.seq: e for e in db.query(AgentRunEvent).filter_by(run_id=run_id, tenant_id=VISITOR_TENANT)}
        for seq, (kind, detail) in enumerate(steps, 1):
            event = saved.get(seq) or AgentRunEvent(run_id=run_id, tenant_id=VISITOR_TENANT, seq=seq)
            event.kind, event.detail = kind, detail
            event.created_at = at + (run.updated_at - at) * (seq - 1) / (len(steps) - 1)
            db.add(event)


def refresh_demo_operations(db):
    """仅升级预置的三组样本，旧环境无需重建访客库。"""
    for example in INCIDENTS:
        site = db.get(WebsiteProfile, example.site_id)
        if not site or (site.tenant_id, site.user_id) != (VISITOR_TENANT, VISITOR_ID):
            continue
        ops = site.data.get("demo_operations", {})
        if not ops or ops.get("sample_version", 0) >= 4:
            continue
        root = DEMO_RECORD_PREFIX + example.key
        snapshot = db.get(IncidentEvidence, root + "-incident")
        if not snapshot or not snapshot.data.get("demo"):
            continue
        before, after = LOG_CONTEXT[example.key]
        entries = [*before, *example.evidence.splitlines(), *after]
        if example.verification:
            entries.append(example.verification)
        day = example.turns[0].asked_at[:5]
        readings = []
        for entry in entries:
            clock = entry.split()[0].split("–")[-1]
            readings.append({"at": _stamp(stamp(f"{day} {clock}")), "text": entry})
        spec = SITES[site.id]
        # 变更实际时间取自业务日志，审批时间仍保留在审批记录里。
        change_at = next(row["at"] for row in readings if spec["change_log"] in row["text"])
        items = list(snapshot.data["items"])
        changes = db.query(WorkspaceEvent).filter_by(tenant_id=VISITOR_TENANT, user_id=VISITOR_ID,
            resource_type="site", resource_id=site.id, kind="site_change")
        for event in changes:
            if event.detail.get("source") == "模拟业务记录" and event.detail.get("title") == spec["change"]:
                event.detail = {**event.detail, "occurred_at": change_at}
                items = [{**item, "at": change_at} if item["id"] == f"event-{event.id}" else item for item in items]
        logs = snapshot.data["logs"]
        access = [{**line, "text": line["text"].split(" rid=")[0] + f" rid={example.key}-{n:03} source=probe"}
                  for n, line in enumerate(logs[0]["lines"], 1)]
        logs = [{**logs[0], "lines": access}, {**logs[1], "lines": readings}]
        snapshot.data = {**snapshot.data, "logs": logs, "items": sorted(items, key=lambda item: item["at"])}
        _audit(db, example, root)
        backup = ops["backups"][0]
        backups = [{**backup, "at": _stamp(stamp(example.turns[0].asked_at) - timedelta(hours=5, days=n)),
                    "detail": f"配置快照 · {len(SITES[site.id]['routes'])} 条路由 · 目录清单校验通过 · 保留 7 天"}
                   for n in spec["backup_days"]]
        runs = [{"title": stage[0], "at": _stamp(stamp(turn.answered_at)), "status": "完成", "detail": turn.answer}
                for turn, stage in zip(example.turns, AUDITS[example.key], strict=True)]
        node = site.data["demo_node"]
        node = {**node, "metrics": {**node["metrics"], "disk_pct": spec["disk"]}}
        reports = [{**report, "scope": "incident"} if report.get("demo") and report["id"] == root + "-daily" else report
                   for report in site.data.get("inspection_reports", [])]
        site.data = {**site.data, "demo_node": node, "inspection_reports": reports, "demo_operations": {
            **ops, "sample_version": 4, "backups": backups, "runs": runs[::-1],
            "metrics": [{**row, "disk": spec["disk"]} for row in ops["metrics"]],
            "logs": {log["source"]: [line["text"] for line in log["lines"]] for log in logs},
        }}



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
            {"at": _stamp(t), "cpu": cpu, "memory": mem, "disk": spec["disk"]}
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
