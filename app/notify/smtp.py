"""按租户发送告警邮件。"""

import asyncio
import ipaddress
import socket
from email.message import EmailMessage

import aiosmtplib

from app.config import get_settings
from app.db.base import SessionLocal
from app.notify import BaseNotifier
from app.services.credentials import SMTP_CREDENTIAL, read_credential
from app.services.http_probe import _resolve_host


def _config(tenant_id):
    with SessionLocal() as db:
        return read_credential(db, tenant_id, SMTP_CREDENTIAL)


def _server(config):
    host, port = config["host"], config["port"]
    addresses = _resolve_host(host, port)
    local = (get_settings().app_env == "development" and host.lower() == "mailpit" and port == 1025)
    if not addresses or not all(
        local or (ipaddress.ip_address(address).is_global and not ipaddress.ip_address(address).is_multicast)
        for address in addresses
    ):
        raise ValueError("SMTP 服务器地址不可用")
    return socket.create_connection((sorted(addresses)[0], port), timeout=5)


class SMTPNotifier(BaseNotifier):
    async def send(self, tenant_id, subject, body):
        settings = await asyncio.to_thread(_config, tenant_id)
        if settings is None:
            return False
        message = EmailMessage()
        message["From"] = settings["sender"]
        message["To"] = settings["recipient"]
        message["Subject"] = " ".join(subject.splitlines())[:180]
        message.set_content(body)
        sock = await asyncio.to_thread(_server, settings)
        with sock:
            await aiosmtplib.send(
                message, hostname=settings["host"], sock=sock,
                username=settings["username"] or None, password=settings["password"] or None,
                use_tls=settings["mode"] == "tls", start_tls=settings["mode"] == "starttls", timeout=8,
            )
        return True


notifier = SMTPNotifier()
