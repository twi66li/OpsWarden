"""在告警窗口内关联网关请求和已留存的容器实例。"""

import math
from collections import Counter
from ipaddress import ip_address

from app.db.base import SessionLocal
from app.services.maintenance_timeline import _utc_event_time, event_at
from app.services.site_history import log_fields, query

HTTP_CODES = (502, 504)


def coverage(rows, window, instance, gaps=()):
    times = [_utc_event_time(row["at"]) for row in rows]
    first, last = (min(times), max(times)) if times else (None, None)
    gaps = list(gaps)
    if not times:
        gaps.append("告警窗口内没有可归属的样本")
    elif first > _utc_event_time(window["from"]) or last < _utc_event_time(window["until"]):
        gaps.append("实际覆盖为首末样本，窗口其余时段无该来源样本")
    return {"from": event_at(first, first) if first else None,
            "until": event_at(last, last) if last else None, "samples": len(times), "gaps": gaps,
            "instance_id": instance["instance_id"] if instance else None,
            "image_id": instance["image_id"] if instance else None}


def _upstream_ip(value):
    host, _, port = (value or "").rpartition(":")
    try:
        return str(ip_address(host.strip("[]"))) if port.isdecimal() else None
    except ValueError:
        return None


def _access_rows(access, path, start, end):
    for line in access.get("lines", []):
        fields = log_fields(line["text"], end.replace(tzinfo=None))
        at = _utc_event_time(fields["at"])
        if path and fields["path"] == path and fields["status"] is not None and (
            fields["data"]["clock"] == "log" and start <= at < end
        ):
            yield {"at": event_at(at, at), "text": line["text"], "status": fields["status"],
                   "elapsed_ms": fields["elapsed_ms"], "upstream": fields["data"].get("upstream_addr")}


def gateway_has_502_or_504(logs, path, start, end):
    return any(row["status"] in HTTP_CODES for log in logs if log["source"] == "nginx_access"
               for row in _access_rows(log, path, start, end))


def _container_rows(site_id, start, end):
    bucket = start.replace(second=0, microsecond=0, tzinfo=None)
    with SessionLocal() as db:
        metrics = query(db, site_id, bucket, end.replace(tzinfo=None), kind="metric", source="host").all()
        return [
            (at, state) for row in metrics for sample in row.data.get("container_samples", [])
            if (at := _utc_event_time(sample["at"])) and start <= at < end
            for state in sample["containers"]
        ]


def prepare_http_evidence(site_id, path, start, end, access):
    window = {"from": event_at(start, start), "until": event_at(end, end)}
    records = list(_access_rows(access, path, start, end))
    failures = [row for row in records if row["status"] in HTTP_CODES]
    failures = failures or [row for row in records if row["status"] >= 500]
    upstreams = {row["upstream"] for row in failures if _upstream_ip(row["upstream"])}
    instance, gateway_rows, states = None, [], []
    gaps = [access["reason"]] if access.get("reason") else []
    if len(upstreams) == 1:
        upstream = next(iter(upstreams))
        host = _upstream_ip(upstream)
        observed = _container_rows(site_id, start, end)
        identities = {(state["instance_id"], state["image_id"]) for _, state in observed
                      if host in (state.get("addresses") or ())}
        if len(identities) == 1:
            matching = sorted(((at, state) for at, state in observed
                               if (state["instance_id"], state["image_id"]) in identities), key=lambda entry: entry[0])
            latest, state = matching[-1]
            created = _utc_event_time(state.get("created_at"))
            # 只归属已知实例存续期内、且未晚于末次状态样本的请求。
            gateway_rows = [row for row in records if row["upstream"] == upstream and created
                            and created <= _utc_event_time(row["at"]) <= latest]
            if any(row in failures for row in gateway_rows):
                instance = {key: state[key] for key in ("name", "instance_id", "image_id", "created_at")}
                instance["upstream_addr"] = upstream
                states = [{"at": event_at(at, at), **{key: value for key, value in row.items()
                                                    if key in ("status", "exit_code", "oom_killed", "restarts")}}
                          for at, row in matching]
            else:
                gateway_rows = []
    if not instance:
        gaps.append("缺少能把网关失败请求关联到窗口内唯一容器实例的上游地址或状态记录")
    elif len(records) != len(gateway_rows):
        gaps.append(f"{len(records) - len(gateway_rows)} 条同路由请求无法归属该实例或超出其观测范围")
    durations = sorted(row["elapsed_ms"] for row in gateway_rows if row["elapsed_ms"] is not None)
    if len(durations) < len(gateway_rows):
        gaps.append(f"{len(gateway_rows) - len(durations)} 条请求缺少耗时")
    gateway = {**coverage(gateway_rows, window, instance, gaps),
               "status_codes": dict(Counter(str(row["status"]) for row in gateway_rows)),
               "latency_samples": len(durations),
               "p95_ms": durations[math.ceil(len(durations) * .95) - 1] if durations else None}
    container_gaps = [] if instance else gaps[-1:]
    if instance and any((right[0] - left[0]).total_seconds() > 30 for left, right in zip(matching, matching[1:])):
        container_gaps.append("窗口内相邻容器状态样本间隔超过 30 秒")
    scope = {
        "window": window, "path": path, "instance": instance, "gateway": gateway,
        "containers": {**coverage(states, window, instance, container_gaps), "states": states[-20:]},
    }
    return scope, [{key: row[key] for key in ("at", "text")} for row in gateway_rows][-20:]


def legacy_http_scope(snapshot):
    """旧快照缺实例标记时只保留告警边界，原始快照仍留在库中。"""
    rule = snapshot.get("rule") or {}
    window = {key: event_at(rule.get(key), snapshot[key]) for key in ("from", "until")}
    reason = ["历史快照缺少可关联的容器实例和版本"]
    return {"window": window, "path": rule.get("path", ""), "instance": None,
            **{name: coverage([], window, None, reason) for name in ("gateway", "application", "containers")}}
