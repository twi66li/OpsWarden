"""在隔离 Compose 项目中登记本地靶机。"""

import json
import os
from pathlib import Path

import httpx

from scripts.init_admin import provision_account


def main():
    path = Path("/managed/agent.json")
    with httpx.Client(base_url="http://api:8000", trust_env=False, timeout=20) as client:
        login = {"username": "sandbox-owner", "password": os.environ["SANDBOX_PASSWORD"]}
        response = client.post("/auth/login", json=login)
        if response.status_code == 401:
            provision_account(login["username"], login["password"])
            response = client.post("/auth/login", json=login)
        response.raise_for_status()
        client.headers["Authorization"] = "Bearer " + response.json()["access_token"]
        sites = client.get("/api/support/sites")
        sites.raise_for_status()
        site = next((row for row in sites.json() if row.get("url") == "http://target-nginx/health"), None)
        if site is None:
            response = client.post("/api/support/sites", json={"name": "本地靶机", "url": "http://target-nginx/health"})
            response.raise_for_status()
            site = response.json()
        if not path.exists() or json.loads(path.read_text())["site_id"] != site["id"]:
            response = client.post(f"/api/managed/sites/{site['id']}/agent-token")
            response.raise_for_status()
            config = response.json()
            config["allow_insecure_local"] = True
            config["whitelist"] = {
                "allowed_containers": ["opspilot-v2-target-app", "opspilot-v2-target-nginx"],
                "nginx_container": "opspilot-v2-target-nginx",
                "nginx_conf_paths": ["/nginx/site.conf"],
                "log_sources": {"nginx_error": "/evidence/error.log", "nginx_access": "/evidence/access.log"},
            }
            with os.fdopen(os.open(path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600), "w") as file:
                json.dump(config, file)
        config = json.loads(path.read_text())
        config["whitelist"].update(compose_file="/managed-target/compose.yml",
                                   stable_images={"opspilot-v2-target-app": "opspilot-v2-target:stable"})
        with path.open("w") as file:
            json.dump(config, file)
        response = client.put("/api/managed/credentials/smtp", json={
            "host": "mailpit", "port": 1025, "mode": "plain",
            "sender": "opspilot@example.test", "recipient": "operator@example.test",
        })
        response.raise_for_status()


if __name__ == "__main__":
    main()
