"""通过真实站点 API 验收无预设动作的规则。仅操作本地 Compose 靶机。"""

import argparse
import json
import subprocess
import tempfile
import time
from pathlib import Path

import httpx
from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]
TARGET = "opspilot-v2-target-app"
ORDER = "http://127.0.0.1:8086/orders"
COMPOSE = ["docker", "compose", "-p", "opspilot-v2", "-f", str(ROOT / "dev_sandbox/target-compose.yml")]


def docker(*args, **options):
    subprocess.run(args, cwd=ROOT, check=True, stdout=subprocess.DEVNULL, timeout=90, **options)


def release(folder):
    target = (ROOT / "dev_sandbox/target.py").read_text(encoding="utf-8")
    (folder / "target.py").write_text(target[:target.index("async def orders():")] +
                                      'async def orders():\n    return JSONResponse({"error":"release"}, status_code=503)\n')
    (folder / "Dockerfile").write_text("FROM opspilot-v2-target:stable\nCOPY target.py /app/dev_sandbox/target.py\n")
    docker("docker", "build", "-q", "-t", "opspilot-v2-orders:regression", str(folder))
    override = folder / "override.json"
    override.write_text(json.dumps({"services": {"target-app": {"image": "opspilot-v2-orders:regression"}}}))
    docker(*COMPOSE, "-f", str(override), "up", "-d", "--no-deps", "--wait", "target-app")


def check(scenario):
    expected = {"exit": "restart_container", "release": "rollback_container", "unknown": None}[scenario]
    with httpx.Client(base_url="http://127.0.0.1:8002", trust_env=False, timeout=20) as client:
        for _ in range(40):
            try:
                if client.get("/ready", timeout=3).is_success:
                    break
            except httpx.TransportError:
                pass
            time.sleep(2)
        else:
            raise RuntimeError("本地沙箱未就绪")
        password = dotenv_values(ROOT / "data/v2-sandbox.env")["OPSPILOT_SANDBOX_PASSWORD"]
        login = client.post("/auth/login", json={"username": "sandbox-owner", "password": password}).raise_for_status()
        client.headers["Authorization"] = "Bearer " + login.json()["access_token"]
        sites = client.get("/api/support/sites").raise_for_status().json()
        site = next(s["id"] for s in sites if s["url"] == "http://target-nginx/health")
        rules = f"/api/managed/sites/{site}/operations/rules"
        label = f"订单无人调查 {scenario} {int(time.time())}"
        rule = dict(name=label, path="/orders", metric="http_5xx", threshold=35, recover_below=10,
                    min_samples=2, window_minutes=1, enabled=True)
        rule_id = None
        try:
            if scenario != "exit":
                # 每次使用同一规则窗口；上一轮留下的 5xx 不应成为本轮证据。
                assert httpx.get(ORDER, trust_env=False).status_code == 200
                time.sleep(61)
            if scenario == "exit":
                docker("docker", "stop", "--time", "2", TARGET)
            elif scenario == "release":
                with tempfile.TemporaryDirectory() as tmp:
                    release(Path(tmp))
            else:
                for _ in range(4):
                    assert httpx.get(ORDER, trust_env=False).status_code == 200
                docker("docker", "exec", TARGET, "sh", "-c", "printf 503 > /app/data/orders-status")
            for _ in range(4 if scenario == "unknown" else 8):
                assert httpx.get(ORDER, trust_env=False).status_code == 503
            if scenario == "unknown":
                docker("docker", "exec", TARGET, "sh", "-c", "printf 200 > /app/data/orders-status")
            rule_id = client.post(rules, json=rule).raise_for_status().json()["id"]
            incident_id = None
            approved = False
            for _ in range(90):
                if expected and not approved:
                    httpx.get(ORDER, trust_env=False)
                if not incident_id:
                    rows = client.get("/api/managed/incidents", params={"site_id": site}).raise_for_status().json()
                    incident_id = next((r["id"] for r in rows if r["classification"] == label), None)
                if incident_id:
                    detail = client.get("/api/managed/incidents/" + incident_id).raise_for_status().json()
                    ticket, run = detail.get("ticket"), detail.get("investigation") or {}
                    if run.get("status") == "failed":
                        raise AssertionError((incident_id, run))
                    if ticket and not approved:
                        assert ticket["action"] == expected and ticket["params"]["target"] == TARGET, ticket
                        assert ticket["status"] == "pending" and ticket["result"]["proposal"]["evidence"]
                        client.post("/api/managed/approvals/" + ticket["id"] + "/decision",
                                    json={"approved": True}).raise_for_status()
                        approved = True
                    elif ticket and ticket["status"] == "succeeded":
                        assert httpx.get(ORDER, trust_env=False).status_code == 200
                        trace = {s["phase"]: s for s in ticket["result"]["trace"]}
                        assert trace["precheck"]["path"] == "/orders" and trace["precheck"]["probe"]["status"] == 503
                        assert [p["status"] for p in trace["retest"]["samples"]] == [200, 200]
                        if scenario == "release":
                            current = subprocess.check_output(["docker", "inspect", "-f", "{{.Image}}", TARGET])
                            stable = subprocess.check_output(["docker", "image", "inspect", "-f", "{{.Id}}", "opspilot-v2-target:stable"])
                            assert current.strip() == stable.strip()
                        return incident_id
                    elif ticket and ticket["status"] not in ("queued", "running", "pending"):
                        raise AssertionError((incident_id, ticket["status"], ticket["result"].get("trace")))
                    elif (not expected and not ticket and run.get("status") in ("answered", "completed")
                          and detail.get("report") and any(n["phase"] == "analysis" for n in detail["notices"])):
                        return incident_id
                    elif expected and not ticket and any(n["phase"] == "analysis" for n in detail["notices"]):
                        raise AssertionError(("调查已结束但未生成预期提案", incident_id))
                time.sleep(2)
            raise AssertionError(("调查超时", incident_id))
        finally:
            if rule_id:
                client.put(rules + "/" + rule_id, json={**rule, "enabled": False}).raise_for_status()
            docker(*COMPOSE, "up", "-d", "--no-deps", "--wait", "target-app")
            if scenario == "unknown":
                docker("docker", "exec", TARGET, "sh", "-c", "printf 200 > /app/data/orders-status")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("scenario", choices=["exit", "release", "unknown"])
    scenario = parser.parse_args().scenario
    print(scenario, check(scenario), flush=True)
