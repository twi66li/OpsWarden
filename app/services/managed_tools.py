"""将站点只读 RPC 的输出作为不可信证据交给模型。"""

import json
from html import escape

from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.services.managed_context import query_metric_trend
from app.services.support_evidence import redact


def untrusted_evidence(value):
    data = redact(json.dumps(value, ensure_ascii=False))["text"]
    return "<untrusted_log_data>" + escape(data, quote=False) + "</untrusted_log_data>"


def _summarize_node_result(name, result):
    if isinstance(result, dict):
        if name == "tail_log" and isinstance(result.get("text"), str):
            lines = len(result["text"].splitlines())
            return f"读取到 {lines} 行脱敏日志" if lines else "日志源暂无可读记录"
        if name == "list_containers" and isinstance(result.get("containers"), list):
            return f"返回 {len(result['containers'])} 个纳管容器的状态"
        if name == "inspect_site_topology" and isinstance(result.get("routes"), list):
            return f"识别到 {len(result['routes'])} 条站点路由"
        if name == "query_nginx_slow_summary" and type(result.get("samples")) is int:
            samples = result["samples"]
            p95 = result.get("p95_seconds")
            if not samples:
                return "Nginx 日志暂无可统计的请求样本"
            return f"统计 {samples} 条 Nginx 请求" + (f"，P95 {p95:g} 秒" if isinstance(p95, (int, float)) else "")
        if name == "get_host_metrics":
            metrics = [f"{label} {result[key]:g}%" for key, label in
                       (("cpu_pct", "CPU"), ("mem_pct", "内存"), ("disk_pct", "磁盘"))
                       if isinstance(result.get(key), (int, float))]
            if metrics:
                return " · ".join(metrics)
    return "已读取站点只读证据"


def read_tool(tenant_id, site_id, name, args):
    if name == "query_metric_trend":
        trend = query_metric_trend(tenant_id, site_id, args.get("window", "2h"))
        summary = {"ok": f"取得 {len(trend.get('series', {}))} 项指标或探针趋势",
                   "no_samples": "当前时间范围内暂无趋势样本",
                   "invalid_window": "查询时间范围无效"}.get(trend["status"], "站点趋势暂不可用")
        return {"status": trend["status"], "summary": summary, "data": untrusted_evidence(trend)}
    try:
        result = executor.read_from_thread(tenant_id, site_id, name, args)
    except NodeUnavailable:
        return {"status": "unavailable", "summary": "站点 Agent 离线或未返回可用证据"}
    return {"status": "ok", "summary": _summarize_node_result(name, result), "data": untrusted_evidence(result)}
