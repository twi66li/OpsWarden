"""登录预先开通的验收账号。"""
import os


def login_acceptance(client):
    username, password = os.getenv("ACCEPTANCE_USERNAME"), os.getenv("ACCEPTANCE_PASSWORD")
    if not username or not password:
        raise ValueError("请设置已开通账号的 ACCEPTANCE_USERNAME 和 ACCEPTANCE_PASSWORD")
    response = client.post("/auth/login", json={"username": username, "password": password})
    response.raise_for_status()
    client.headers["Authorization"] = "Bearer " + response.json()["access_token"]
    return username
