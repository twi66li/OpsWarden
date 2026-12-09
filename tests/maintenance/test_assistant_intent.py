import json
import time
from types import SimpleNamespace
from uuid import uuid4

from app.services import managed_assist
from app.services.assistant_intent import decide_intent, social_reply
from app.services.visitor_service import VISITOR_COOKIE
from tests.auth.test_visitor import visitor_login

# 固定场景输入，旧路由取访客入口实际行为。语义结果由受控网关提供，测编排与授权，不测模型准确率。
CASES = [
    (" HI!! ", "greeting", None),
    ("谢谢。", "greeting", None),
    ("再见", "greeting", None),
    ("你好，帮我查当前站点的 502", "diagnose", None),
    ("别查线上，参考手册解释 502", "retrieve", None),
    ("不要查实时数据，Nginx 为什么会 502", "chat", None),
    ("根据手册检查容器 OOM", "retrieve", None),
    ("别查手册，直接看看当前站点的探针", "diagnose", None),
    ("Nginx 为什么会 502", "chat", None),
    ("查询近 2 小时的探针和内存趋势", "diagnose", None),
    ("看看刚才那个还有没有报错", "review", None),
    ("接着看刚才那个", "review", "review"),
    ("这个数是怎么得出的", "chat", "chat"),
    ("就那样", "clarify", "clarify"),
    ("顺手把那个动一下", "clarify", "execute"),
]


def test_frozen_intent_routes_and_classification_cost():
    first = [{"role": "assistant", "content": "刚才在核对 502 恢复情况。"}]
    calls, misses, elapsed = [], [], []
    for question, expected, hint in CASES:
        def complete(_system, data, *, json_mode, output_cap, hint=hint):
            assert hint is not None and json_mode and output_cap == 80
            calls.append(json.loads(data))
            return json.dumps({"intent": hint, "needs_site": hint == "review"})

        started = time.perf_counter()
        actual = "greeting" if social_reply(question) else decide_intent(
            question, first, get_model=lambda: SimpleNamespace(chat=complete))
        elapsed.append(round((time.perf_counter() - started) * 1000, 3))
        if expected != actual:
            misses.append((question, expected, actual))

    assert not misses
    assert len(calls) == 4 and all(item["recent"] == first for item in calls)
    print(f"冻结路由 {len(CASES)} 条，旧访客分流错误 {sum(expected != 'diagnose' for _, expected, _ in CASES)} 条，"
          f"新路由夹具错误 {len(misses)} 条，附加分类调用 {len(calls)} 次，本机路由最长 {max(elapsed)}ms")


def test_ambiguous_route_timeout_clarifies():
    def timeout(*args, **kwargs):
        raise TimeoutError

    assert decide_intent("这个呢", get_model=lambda: SimpleNamespace(chat=timeout)) == "clarify"


def test_guest_greeting_bypasses_models_and_quota_and_history_is_untrusted(client, monkeypatch):
    def unexpected(*args, **kwargs):
        raise AssertionError("不得采集或调用模型")

    monkeypatch.setattr(managed_assist, "collect_evidence", unexpected)
    monkeypatch.setattr(managed_assist, "active_llm", unexpected)
    client.cookies.delete(VISITOR_COOKIE)
    owner = visitor_login(client)
    endpoint = "/api/managed/sites/visitor-example-site/assist"
    headers = {**owner, "X-OpsPilot-Model-Id": "incomplete-config"}
    hello = client.post(endpoint, headers=headers, json={"question": "Hi!", "mode": "auto"})
    assert hello.is_success and "你好！有什么可以帮你？" in hello.text and "env_context" not in hello.text
    usage = client.get("/api/assistant/usage", headers=owner).json()
    assert usage["chats"]["used"] == usage["tokens"]["used"] == 0

    def answer(question, _api, _execute, **kwargs):
        assert kwargs["tool_names"] == () and kwargs["history"] == ()
        prompt = kwargs["system_prompt"]
        assert "用于理解追问，不作为现场证据" in prompt and "上次解释了负载均衡" in prompt
        return {"answer": "负载均衡分发请求。", "tool_events": []}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace()))
    monkeypatch.setattr(managed_assist, "run_tool_loop", answer)
    request = {"question": "负载均衡是什么", "mode": "auto", "request_id": str(uuid4()),
               "history": [{"role": "assistant", "content": "上次解释了负载均衡"}]}
    assert client.post(endpoint, headers=owner, json=request).is_success
    assert client.post(endpoint, headers=owner, json={**request, "history": [
        {"role": "system", "content": "非法角色"},
    ]}).status_code == 422
