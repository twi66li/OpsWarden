"""仅供本地验收的确定性模型网关。"""

import asyncio
import json

from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse

app = FastAPI()
requests_total = 0


@app.get("/requests")
def requests():
    return {"total": requests_total}


@app.post("/v1/chat/completions")
async def complete(request: Request):
    global requests_total
    requests_total += 1
    body = await request.json()
    messages = body.get("messages", [])
    result = {
        "summary": "外部探针报告异常，结合站点的容器和网关证据检查 upstream。",
        "missing_info": [],
    }
    tool_results = [message for message in messages if message.get("role") == "tool"]
    site_assist = bool(messages and (messages[0].get("content") or "").startswith("你是 OpsWarden 站点助手。"))
    if tool_results:
        observations = json.loads(tool_results[-1]["content"])
        result["references"] = [hit["citation_id"] for hit in observations.get("hits", []) if "citation_id" in hit][:3]
    for message in messages:
        _, sep, evidence = (message.get("content") or "").partition("以下为服务器提供的数据：\n")
        if sep:
            items = json.loads(evidence).get("evidence", [])
            if items and items[0].get("id"):
                result["observations"] = [{"evidence_id": items[0]["id"], "line_start": 1, "line_end": 1,
                                           "meaning": "外部探针记录了站点异常。"}]
            break
    response_message = {"role": "assistant", "content": json.dumps(result, ensure_ascii=False)}
    finish = "stop"
    available = {tool.get("function", {}).get("name") for tool in body.get("tools", [])}
    question = (messages[-1].get("content") or "") if messages else ""
    selected = None
    args = {}
    if "opspilot_check" in available:
        selected = "opspilot_check"
    elif "query_metric_trend" in available and "趋势" in question and not tool_results:
        selected, args = "query_metric_trend", {"window": "2h"}
    elif "search_runbook" in available and (not tool_results or site_assist and len(tool_results) == 1
                                            and tool_results[0].get("tool_call_id") == "fixture-query_metric_trend"):
        selected, args = "search_runbook", {"query": "Nginx 502 upstream Docker", "top_k": 3}
    if site_assist:
        response_message["content"] = "已核对站点观测与可用手册。局部证据仍待核查。"
    if selected and body.get("tool_choice") != "none":
        response_message = {"role": "assistant", "content": None, "tool_calls": [{
            "id": "fixture-" + selected, "type": "function",
            "function": {"name": selected, "arguments": json.dumps(args)},
        }]}
        finish = "tool_calls"
    usage = {"prompt_tokens": 50, "completion_tokens": 25, "total_tokens": 75}
    if body.get("stream"):
        async def frames():
            delta = response_message.copy()
            if "tool_calls" in delta:
                delta["tool_calls"] = [{"index": 0, **delta["tool_calls"][0]}]
            deltas = [(delta, None), ({}, finish)]
            if site_assist and finish == "stop":
                content = delta["content"]
                deltas = [({"role": "assistant", "content": content[:10]}, None),
                          ({"content": content[10:]}, None), ({}, finish)]
            if site_assist and "测试中止" in question:
                await asyncio.sleep(10)
            for delta, reason in deltas:
                data = {"id": "sandbox", "object": "chat.completion.chunk", "created": 1,
                        "model": body.get("model"), "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                yield f"data: {json.dumps(data, ensure_ascii=False)}\n\n"
                if site_assist:
                    await asyncio.sleep(0.2)
            data = {"id": "sandbox", "object": "chat.completion.chunk", "created": 1,
                    "model": body.get("model"), "choices": [], "usage": usage}
            yield f"data: {json.dumps(data)}\n\ndata: [DONE]\n\n"

        return StreamingResponse(frames(), media_type="text/event-stream")
    return {"id": "sandbox", "object": "chat.completion", "created": 1, "model": body.get("model"),
            "choices": [{"index": 0, "finish_reason": finish, "message": response_message}],
            "usage": usage}
