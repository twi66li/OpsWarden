"""将站点只读 RPC 的输出作为不可信证据交给模型。"""

import json
import re
from html import escape, unescape

from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.services.managed_context import query_metric_trend
from app.services.support_evidence import redact


def _evidence_block(data):
    return "<untrusted_log_data>" + escape(data, quote=False) + "</untrusted_log_data>"


def untrusted_evidence(value):
    return _evidence_block(redact(json.dumps(value, ensure_ascii=False))["text"])


def tool_data(result):
    data = result.get("data", result)
    if isinstance(data, str):
        text = unescape(data.removeprefix("<untrusted_log_data>").removesuffix("</untrusted_log_data>"))
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            data = text
    if isinstance(data, str):
        return {"text": data}
    return data if isinstance(data, dict) else {}


def _summarize_node_result(name, result):
    if isinstance(result, dict):
        if name == "tail_log" and isinstance(result.get("text"), str):
            lines = len(result["text"].splitlines())
            return f"读取到 {lines} 行脱敏日志" if lines else "日志源暂无可读记录"
        if name == "list_containers" and isinstance(result.get("containers"), list):
            return f"返回 {len(result['containers'])} 个纳管容器的状态"
        if name == "tail_container_logs" and type(result.get("lines")) is int:
            target = result.get("target")
            container = "容器"
            if isinstance(target, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", target):
                container = f"容器 {target} "
            lines = result["lines"]
            return f"读取{container}最近 {lines} 行脱敏日志" if lines else f"{container}暂无日志输出"
        if name == "get_container_stats" and isinstance(result.get("containers"), list):
            count = sum(isinstance(row, dict) and row.get("status") != "unavailable" for row in result["containers"])
            missing = len(result["containers"]) - count
            summary = f"采集 {count} 个纳管容器的实时资源水位"
            return summary + (f"，{missing} 个暂无采样" if missing else "")
        if name == "inspect_recent_changes" and isinstance(result.get("containers"), list):
            return f"核查 {len(result['containers'])} 个容器与 {len(result.get('nginx_configs', []))} 份 Nginx 配置的变更指纹"
        if name == "probe_upstream" and isinstance(result.get("targets"), list):
            count = len(result["targets"])
            reachable = sum(isinstance(row, dict) and row.get("reachable") is True for row in result["targets"])
            return f"探测 {count} 个拓扑上游（可达 {reachable}/{count}）"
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
    if name == "tail_container_logs" and isinstance(result, dict):
        # 先脱敏日志原文，保留错误堆栈的换行和 JSON 结构。
        safe = {
            key: redact(result[key])["text"] if isinstance(result[key], str) else result[key]
            for key in ("target", "lines", "since", "text") if key in result
        }
        data = _evidence_block(json.dumps(safe, ensure_ascii=False))
    else:
        data = untrusted_evidence(result)
    return {"status": "ok", "summary": _summarize_node_result(name, result), "data": data}
