"""登录或注册独立验收账号。"""
import os
import secrets
import uuid


def login_acceptance(client):
    username, password = os.getenv("ACCEPTANCE_USERNAME"), os.getenv("ACCEPTANCE_PASSWORD")
    if bool(username) != bool(password):
        raise ValueError("继续既有验收时须同时设置 ACCEPTANCE_USERNAME 和 ACCEPTANCE_PASSWORD")
    if username:
        response = client.post("/auth/login", json={"username": username, "password": password})
    else:
        username, password = "acceptance_" + uuid.uuid4().hex[:16], secrets.token_urlsafe(24)
        response = client.post("/auth/register", json={"username": username, "password": password})
    response.raise_for_status()
    client.headers["Authorization"] = "Bearer " + response.json()["access_token"]
    return username
