"""用隔离的本地 Docker 沙箱复现实测，记录当前模型的实际账本。"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
ENV_FILE = ROOT / "data/v2-sandbox.env"
BASE = "http://127.0.0.1:8002"
TARGET = "http://127.0.0.1:8086"


def compose(*args, capture=False):
    process = subprocess.run(["docker", "compose", "--env-file", str(ENV_FILE),
                              "-f", "dev_sandbox/docker-compose.yml", *args], cwd=ROOT, check=True,
                             text=True, capture_output=capture, timeout=45)
    return process.stdout.strip() if capture else None


def wait_for(read, seconds=60):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = read()
        if result:
            return result
        time.sleep(1)
    raise TimeoutError(f"{seconds} 秒内未满足沙箱验收条件")


def fault(script):
    shell = shutil.which("sh")
    if os.name == "nt":
        git = Path(shutil.which("git") or "")
        git_sh = git.parent.parent / "bin/sh.exe"
        if git_sh.is_file():
            shell = str(git_sh)
    if not shell:
        raise RuntimeError("需要 POSIX shell 运行故障脚本")
    env = {**os.environ, "OPSPILOT_SANDBOX_ENV_FILE": ENV_FILE.as_posix(), "MSYS2_ARG_CONV_EXCL": "*"}
    subprocess.run([shell, f"dev_sandbox/faults/{script}.sh"], cwd=ROOT, env=env, check=True, timeout=30)


def password():
    for line in ENV_FILE.read_text(encoding="utf-8-sig").splitlines():
        if line.startswith("OPSPILOT_SANDBOX_PASSWORD="):
            return line.split("=", 1)[1]
    raise RuntimeError("沙箱密码缺失")


def checked(response):
    response.raise_for_status()
    return response.json()


def target_alive():
    return httpx.get(TARGET + "/health", trust_env=False, timeout=5).status_code == 200


def health_status(code):
    compose("exec", "-T", "target-app", "sh", "-ec", 'printf "%s\n" "$1" > /app/data/health-status', "fixture", str(code))


def model_usage():
    query = """
import json
from sqlalchemy import func, select
from app.config import get_settings
from app.db.base import SessionLocal
from app.db.budget_models import BudgetReservation

settings = get_settings()
with SessionLocal() as db:
    calls, tokens, unknown = db.execute(select(func.count(), func.coalesce(func.sum(BudgetReservation.actual), 0),
        func.count().filter(BudgetReservation.status == 'committed_unknown')).where(
            BudgetReservation.scope == settings.budget_ledger_scope, BudgetReservation.model == settings.chat_model)).one()
print(json.dumps({'model': settings.chat_model, 'calls': calls, 'reported_tokens': int(tokens),
                  'unknown_calls': unknown, 'limit': settings.budget_token_limit}))
"""
    return json.loads(compose("exec", "-T", "api", "python", "-c", query, capture=True))


class Sandbox:
    def __init__(self, client):
        self.client = client
        auth = checked(client.post("/auth/login", json={"username": "sandbox-owner", "password": password()}))
        client.headers["Authorization"] = "Bearer " + auth["access_token"]
        self.site = next(site for site in checked(client.get("/api/support/sites"))
                         if site.get("url") == "http://target-nginx/health")["id"]

    def details(self, incident):
        return checked(self.client.get("/api/managed/incidents/" + incident))

    def online(self):
        return checked(self.client.get(f"/api/managed/sites/{self.site}/agent"))["online"]

    def incidents(self):
        return checked(self.client.get("/api/managed/incidents", params={"site_id": self.site}))

    def reset_cooldown(self, kind):
        fingerprint = hashlib.sha256(f"{self.site}:{kind}".encode()).hexdigest()
        compose("exec", "-T", "redis", "redis-cli", "DEL", f"opspilot:incident:cool:{self.site}:{fingerprint}", capture=True)

    def clean_application(self):
        compose("start", "target-app", "node-agent")
        health_status(200)
        fault("inject_drift_test")
        wait_for(target_alive)
        wait_for(self.online)
        for row in self.incidents():
            if row["status"] == "awaiting_approval":
                ticket = self.details(row["id"])["ticket"]
                if ticket and ticket["status"] == "pending":
                    checked(self.client.post(f"/api/managed/approvals/{ticket['id']}/decision", json={"approved": False}))
        wait_for(lambda: not any(row["kind"] == "application" and row["status"] == "open" for row in self.incidents()))

    def new_incident(self, before, kind="application", ticket=True):
        for row in self.incidents():
            if row["id"] in before or row["kind"] != kind:
                continue
            detail = self.details(row["id"])
            if detail["email_sent"] and (not ticket or detail["ticket"] is not None):
                return detail
        return None

    def open_fault(self, script, action):
        self.reset_cooldown("application")
        before = {row["id"] for row in self.incidents()}
        started = time.monotonic()
        fault(script)
        item = wait_for(lambda: self.new_incident(before))
        assert item["ticket"]["action"] == action, item["ticket"]["action"]
        assert item["report"] and item["evidence"]
        assert len([row for row in self.incidents() if row["id"] not in before and row["kind"] == "application"]) == 1
        return item, round(time.monotonic() - started, 2)

    def approve(self, item, expected):
        url = f"/api/managed/approvals/{item['ticket']['id']}/decision"
        queued = checked(self.client.post(url, json={"approved": True}))
        assert queued["status"] in ("queued", "running")

        def finished():
            data = self.details(item["id"])["ticket"]
            return data if data["status"] not in ("queued", "running", "pending") else None

        ticket = wait_for(finished, 30)
        assert ticket["status"] == expected, ticket
        assert checked(self.client.post(url, json={"approved": True}))["status"] == expected
        return ticket


def run():
    start_usage = model_usage()
    with httpx.Client(base_url=BASE, timeout=25, trust_env=False) as client:
        assert checked(client.get("/ready"))["status"] in ("ok", "ready")
        sandbox = Sandbox(client)
        sandbox.clean_application()
        topology = wait_for(lambda: checked(client.get(f"/api/managed/sites/{sandbox.site}/topology")).get("data"))
        assert topology["routes"]
        logs = checked(client.get(f"/api/managed/sites/{sandbox.site}/logs", params={"source_id": "nginx_access"}))

        crash, crash_seconds = sandbox.open_fault("inject_app_crash", "restart_container")
        crash_result = sandbox.approve(crash, "succeeded")
        assert target_alive()

        nginx, nginx_seconds = sandbox.open_fault("inject_bad_nginx", "reload_nginx_safe")
        nginx_result = sandbox.approve(nginx, "succeeded")
        assert target_alive()

        drift, drift_seconds = sandbox.open_fault("inject_bad_nginx", "reload_nginx_safe")
        fault("inject_drift_test")
        wait_for(target_alive)
        drift_result = sandbox.approve(drift, "stale")
        assert all(entry["phase"] != "execution" for entry in drift_result["result"]["trace"])

        rollback, rollback_seconds = sandbox.open_fault("inject_bad_nginx", "reload_nginx_safe")
        try:
            health_status(503)
            rollback_result = sandbox.approve(rollback, "rolled_back")
            trace = rollback_result["result"]["trace"]
            assert next(step for step in trace if step["phase"] == "retest")["samples"][0]["status"] == 503
            assert next(step for step in trace if step["phase"] == "rollback")["restored"]
        finally:
            health_status(200)
            fault("inject_drift_test")
            wait_for(target_alive)

        fault("inject_slow_api")
        slow = client.post(f"/api/managed/sites/{sandbox.site}/assist",
                           json={"question": "哪个接口慢，耗时在上游吗？"}, timeout=90)
        slow.raise_for_status()
        frames = [json.loads(line[6:]) for line in slow.text.splitlines() if line.startswith("data: ")]
        stats = next(row["data"]["http"] for row in frames if row["type"] == "evidence")
        assert stats["slow_routes"][0]["path"] == "/orders" and stats["slow_routes"][0]["p95_seconds"] >= 2.4
        assert any("/orders" in row.get("text", "") for row in frames)
        compose("exec", "-T", "target-app", "sh", "-ec", "printf '0\n' > /app/data/slow.sec")

        sandbox.reset_cooldown("unreachable")
        before = {row["id"] for row in sandbox.incidents()}
        before_calls = model_usage()["calls"]
        try:
            compose("stop", "node-agent", "target-app")
            offline = wait_for(lambda: sandbox.new_incident(before, kind="unreachable", ticket=False))
            assert offline["severity"] == "P0" and offline["case_id"] is None
            assert model_usage()["calls"] == before_calls
        finally:
            compose("start", "target-app", "node-agent")
            wait_for(target_alive)
            wait_for(sandbox.online)

        mail = checked(httpx.get("http://127.0.0.1:8025/api/v1/messages", trust_env=False, timeout=5))
        assert any("待审批" in entry["Subject"] for entry in mail["messages"])
        usage = model_usage()
        for key in ("calls", "reported_tokens", "unknown_calls"):
            usage[key] -= start_usage[key]
        return {
            "measured_at": datetime.now(timezone.utc).isoformat(),
            "metrics": {"incident_consolidation": {"passed": 4, "total": 4},
                        "drift_interception": {"passed": 1, "total": 1},
                        "remediation_recovery": {"passed": 2, "total": 2},
                        "failed_retest_rollback": {"passed": 1, "total": 1}},
            "log_rpc_lines": len(logs["text"].splitlines()),
            "fault_seconds": {"crash": crash_seconds, "nginx": nginx_seconds, "drift": drift_seconds, "rollback": rollback_seconds},
            "tickets": [crash_result["status"], nginx_result["status"], drift_result["status"], rollback_result["status"]],
            "slow_route": stats["slow_routes"][0], "offline_model_calls": 0,
            "model_usage": usage,
        }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=ROOT / "data/v2-acceptance.json")
    args = parser.parse_args()
    try:
        result = run()
    except Exception:
        compose("start", "target-app", "node-agent")
        fault("inject_drift_test")
        raise
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
