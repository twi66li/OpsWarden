"""从确有复测证据的故障整理可编辑手册草稿。"""

from fastapi import HTTPException

from app.db.models import ApprovalTicket, SupportCase
from app.services.support_evidence import redact

ACTIONS = {"restart_container": "重启容器", "reload_nginx_safe": "恢复网关配置并重载",
           "rollback_container": "回退镜像", "cleanup_temp_logs": "隔离过期归档日志"}


def draft(db, incident, site):
    ticket = db.query(ApprovalTicket).filter_by(incident_id=incident.id, tenant_id=site.tenant_id, status="succeeded").first()
    case = db.get(SupportCase, incident.case_id) if incident.case_id else None
    data = case.data if case else {}
    retest = next((step for step in ((ticket.result or {}).get("trace", []) if ticket else [])
                   if step.get("phase") == "retest"), None)
    checks = data.get("sample_checks") or {}
    verified = (checks.get("verification") or {}).get("verdict") == "sample_recovered"
    if incident.status != "resolved" or (not retest and not verified):
        raise HTTPException(409, "需先完成复测再生成 Runbook")
    name = site.data.get("name") or "站点"
    title = f"{name}故障处置手册"
    summary = data.get("problem", {}).get("symptom", incident.kind)
    action = (f"{ACTIONS.get(ticket.action, ticket.action)}，目标 {ticket.params.get('target') or name}" if ticket
              else data.get("solution") or "补记实际人工处置步骤")
    if retest:
        samples = [str(item.get("status") or item.get("state")) for item in retest.get("samples", [])]
        result = f"外部探针复测：{'、'.join(samples)}；容器运行核验：{'通过' if retest.get('containers_healthy') else '未确认'}。"
    else:
        result = (checks.get("verification") or {}).get("reason") or "同入口复测样本支持故障不再复现。"
    text = (f"# {title}\n\n## 适用范围\n\n站点：{name}。确认环境、目标及审批后执行。\n\n"
            f"## 判定依据\n\n{summary}\n\n来源故障：{incident.id}\n\n"
            f"## 实际处置\n\n{action}\n\n## 复测结果\n\n{result}\n")
    return {"title": redact(title)["text"][:200], "markdown": redact(text)["text"]}
