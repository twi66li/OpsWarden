"""评测结果接口：admin 只读读盘，支持多运行（历史基线 / 重排恢复批等）。

发现规则：扫描 eval/night*/*/results.json（评测脚本落盘目录），不提供写接口，
不做路径拼接（run 参数必须命中发现清单，防目录穿越）。
"""

import json
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.auth.deps import AuthUser, get_current_user
from app.config import get_settings
from app.db.base import get_db
from app.db.models import ApprovalTicket
from app.services.managed_activity import tickets
from app.services.visitor_history import DEMO_RUNS, visitor_eval_report

router = APIRouter(prefix="/api/eval", tags=["eval-results"])

_EVAL_ROOT = Path(__file__).resolve().parents[2] / "eval"
_EVALUATION_LABELS = {
    "night20261031/real_run": "历史基线评测",
    "night20261101/rerank_run": "重排恢复评测",
    "night20261102q/quality_closeout": "质量改进评测",
}


def _discover_runs() -> dict[str, dict]:
    runs: dict[str, dict] = {}
    for results_fp in sorted(_EVAL_ROOT.glob("night*/*/results.json")):
        run_id = results_fp.parent.relative_to(_EVAL_ROOT).as_posix()
        try:
            records = json.loads(results_fp.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(records, dict):
            continue
        cfg = records.get("config", {})
        rerank_desc = str(cfg.get("rerank", ""))
        runs[run_id] = {
            "id": run_id,
            "label": _EVALUATION_LABELS.get(run_id, str(records.get("batch") or results_fp.parent.name)),
            "category": "evaluation" if run_id in _EVALUATION_LABELS else "development",
            "question_count": len(records.get("questions") or {}),
            "namespace": records.get("namespace"),
            "batch": records.get("batch"),
            "rerank_active": bool(rerank_desc) and "停用" not in rerank_desc,
            "rerank_desc": rerank_desc,
            "completed": (records.get("summary") or {}).get("completed"),
            "target": (records.get("summary") or {}).get("target") or (records.get("summary") or {}).get("planned"),
            "judge_agreement": (records.get("summary") or {}).get("judge_agreement_on_answer_correct"),
        }
    return runs


def _load_run(run_id: str) -> tuple[dict, dict]:
    runs = _discover_runs()
    if not runs:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "暂无评测记录，请先导入评测结果")
    if run_id and run_id not in runs:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"评测运行不存在：{run_id}")
    run_id = run_id or _default_run(list(runs.values()))
    fp = _EVAL_ROOT / run_id / "results.json"
    records = json.loads(fp.read_text(encoding="utf-8"))
    frozen_fp = fp.parent / "scenarios_frozen.json"
    frozen = json.loads(frozen_fp.read_text(encoding="utf-8")) if frozen_fp.exists() else {}
    return records, {"frozen": frozen, "meta": runs[run_id]}


def _default_run(runs: list[dict]) -> str:
    candidates = [r for r in runs if r["question_count"] and r["category"] == "evaluation"]
    candidates = candidates or [r for r in runs if r["question_count"]] or runs
    return candidates[0]["id"] if candidates else ""


def require_evaluation_access(user: AuthUser = Depends(get_current_user)) -> AuthUser:
    if not user.is_guest:
        from app.config import get_settings

        if user.tenant_id != "default" or get_settings().app_env == "production":
            raise HTTPException(status.HTTP_403_FORBIDDEN, "原始评测记录限本地演练租户")
    return user


@router.get("/overview")
def overview(user: AuthUser = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        frozen = json.loads((_EVAL_ROOT / "offline_retrieval_baseline.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        frozen = {}
    from app.services.official_library import BY_ID
    from eval.composite_fault_eval import COMPOSITE_CASES

    metrics = frozen.get("metrics", {})
    recent = tickets(db, user).order_by(ApprovalTicket.created_at.desc()).limit(50).all()
    statuses = [ticket.status for ticket, *_ in recent]
    composite_meta = {
        "startup_config_regression_502": ("假象 502 → 新版本缺配置启动即退", "禁止重启容器，优先核对配置或评估回滚"),
        "db_pool_exhaustion_504": ("假象 504（资源空闲）→ 慢 SQL 打满连接池", "禁止盲目重启容器，先限流并核查阻塞会话"),
        "nginx_keepalive_drift_502": ("假象偶发 502 → Nginx 配置漂移与 Keepalive 竞态", "禁止盲目重启应用，先核对配置差异或安全重载"),
    }
    return {
        "recall_at_5": metrics.get("v1/test/hybrid/recall@5"),
        "mrr_at_5": metrics.get("v1/test/hybrid/mrr@5"),
        "queries": frozen.get("coverage", {}).get("v1/test"),
        "token_reduction": frozen.get("context_budget", {}).get("reduction_percent"),
        "official_kb_count": len(BY_ID),
        "composite_cases": [
            {
                "id": case.id,
                "title": composite_meta.get(case.id, (case.id, ""))[0],
                "guardrail": composite_meta.get(case.id, (case.id, ""))[1],
                "target": case.target,
                "http_status": case.http_status,
                "required_tools": sorted(case.required_tools),
                "runbook_ids": sorted(case.runbook_ids),
            }
            for case in COMPOSITE_CASES
        ],
        "approvals": {"succeeded": statuses.count("succeeded"), "stale": statuses.count("stale"),
                      "rolled_back": statuses.count("rolled_back"), "count": len(statuses)},
        "raw_access": not user.is_guest and user.tenant_id == "default" and get_settings().app_env != "production",
    }


@router.get("/runs")
def eval_runs(include_development: bool = False, user: AuthUser = Depends(require_evaluation_access)):
    """列出可查看的评测运行（历史基线 / 重排恢复批），供工作台切换。"""
    if user.is_guest:
        return {"runs": DEMO_RUNS, "default_run": DEMO_RUNS[0]["id"], "development_count": 0}
    all_runs = list(_discover_runs().values())
    runs = [r for r in all_runs if include_development or r["category"] == "evaluation" and r["question_count"]]
    return {
        "runs": runs,
        "default_run": _default_run(runs),
        "development_count": sum(r["category"] == "development" for r in all_runs),
    }


@router.get("/results")
def eval_results(user: AuthUser = Depends(require_evaluation_access), run: str = ""):
    """返回指定运行的结果：总体完成数、逐题输入/编号证据/答案/双裁判判分/失败/用量。

    数据来源为评测脚本落盘的 results.json 与 scenarios_frozen.json（只读）。缺省返回
    发现清单中的第一个运行（night20261031/real_run 历史基线）。
    """
    if user.is_guest:
        report = visitor_eval_report(run or DEMO_RUNS[0]["id"])
        if report is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "演示评测运行不存在")
        return report
    records, ctx = _load_run(run)
    # 冻结文件兼容：历史批为 scenarios[]，quality 轮为 questions[]（含 gold_program/gold_notes）
    frozen_qs = ctx["frozen"].get("scenarios") or ctx["frozen"].get("questions") or []
    by_id = {s["id"]: s for s in frozen_qs}
    questions = []
    for qid in sorted(records.get("questions", {})):
        rec = records["questions"][qid]
        s = by_id.get(qid, {})
        judges = records.get("judges", {}).get(qid, {})
        questions.append(
            {
                "id": qid,
                "split": rec.get("split") or s.get("split"),
                "family": rec.get("family") or s.get("family"),
                "window": rec.get("window") or s.get("window"),
                "status": rec.get("status"),
                "question": rec.get("question"),
                "must_abstain": rec.get("must_abstain", False),
                "rerank_active": rec.get("rerank_active", (rec.get("model_config") or {}).get("rerank")),
                "strategy": rec.get("strategy"),
                "range_stats": rec.get("range_stats"),
                "range_coverage": rec.get("range_coverage"),
                "model_config": rec.get("model_config"),
                "required_points": rec.get("required_points") or s.get("required_points", []),
                "gold_program": rec.get("gold_program") or s.get("gold_program"),
                "gold_notes": rec.get("gold_notes") or s.get("gold_notes"),
                "answer": rec.get("answer", ""),
                "citations": rec.get("citations", []),
                "evidence": rec.get("evidence", []),
                # 判分 schema 兼容（P1-Q-REPORT）：quality 轮裁判为 factual 口径，映射到旧页面
                # 读取的 answer_correct；原始 verdict 原样保留，缺判如实透出
                "judges": {
                    m: {
                        "verdict": v.get("verdict"),
                        "missing": v.get("missing", True),
                        "answer_correct": (v.get("verdict") or {}).get(
                            "answer_correct", (v.get("verdict") or {}).get("factual")
                        ),
                        "usage": v.get("usage", {}),
                        "note": v.get("note"),
                    }
                    for m, v in judges.items()
                },
                "usage": rec.get("usage", {}),
                "error": rec.get("error") or (rec.get("attempts") or None),
                "elapsed_s": rec.get("elapsed_s"),
                "program_checks": rec.get("program_checks"),
                "actual_models": rec.get("actual_models", []),
                "end_reason": rec.get("end_reason"),
                "tool_evidence": rec.get("tool_evidence", []),
                "agent_usage": rec.get("agent_usage", {}),
            }
        )
    return {
        "id": ctx["meta"]["id"],
        "namespace": records.get("namespace"),
        "batch": records.get("batch"),
        "gold_version": records.get("gold_version"),
        "judging_invalidated": records.get("summary", {}).get("judging_invalidated"),
        "config": records.get("config", {}),
        "summary": records.get("summary", {}),
        "manual_audit": records.get("manual_audit", {}),
        "manifest": records.get("manifest") or {"ledger_by_model": records.get("budget_after", {}).get("used", {})},
        "model_switches": records.get("model_switches", []),
        "ablation_blocked": records.get("ablation_blocked"),
        "regression_blocked": records.get("regression_blocked"),
        "probe": records.get("probe", {}),
        "cross_reviews": records.get("cross_reviews", {}),
        "not_run": records.get("not_run", {}),
        "questions": questions,
        "details": records if not questions else None,
    }


@router.get("/compare")
def compare(baseline: str, candidate: str, user: AuthUser = Depends(require_evaluation_access)):
    from app.services.evaluation_compare import compare_reports

    return compare_reports(eval_results(user, baseline), eval_results(user, candidate))
