"""目标与路径只从本机配置读取。"""

import fnmatch
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

import yaml

NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}")
DENY = (".env*", "*.env", "*.key", "*.pem", "*secret*", "*credential*")


@dataclass(frozen=True)
class AgentConfig:
    control_plane_url: str
    site_id: str
    site_token: str = field(repr=False)
    site_secret: str = field(repr=False)
    containers: tuple[str, ...] = ()
    logs: dict[str, Path] = field(default_factory=dict)
    nginx_configs: tuple[Path, ...] = ()
    cleanup_dirs: tuple[Path, ...] = ()
    compose_file: Path | None = None
    nginx_container: str = ""
    stable_images: dict[str, str] = field(default_factory=dict)
    deny_patterns: tuple[str, ...] = DENY
    state_dir: Path = Path("/var/lib/opspilot-agent")

    def container(self, target):
        if not isinstance(target, str) or target not in self.containers:
            raise ValueError("容器不在白名单")
        return target

    def checked_path(self, value):
        path = Path(value)
        if not path.is_absolute() or ".." in path.parts or any(
            fnmatch.fnmatch(part.casefold(), pattern) for part in path.parts for pattern in self.deny_patterns
        ):
            raise ValueError("路径不在允许范围")
        if path.resolve() != path:
            raise ValueError("白名单路径不能经过符号链接")
        return path

    def log_path(self, source_id):
        if not isinstance(source_id, str) or source_id not in self.logs:
            raise ValueError("日志源不在白名单")
        return self.checked_path(self.logs[source_id])


def load_config(path: Path):
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    scope = data.get("whitelist", {})
    url = str(data["control_plane_url"]).rstrip("/")
    site_id = data["site_id"]
    parsed = urlsplit(url)
    local = data.get("allow_insecure_local") is True
    if (parsed.scheme != "wss" and not (local and parsed.scheme == "ws")) or not parsed.hostname or (
        parsed.username or parsed.password or parsed.query or parsed.fragment
    ):
        raise ValueError("站点连接需要有效的 WSS 地址")
    if not isinstance(site_id, str) or not NAME.fullmatch(site_id):
        raise ValueError("site_id 格式无效")
    if not parsed.path.endswith("/" + site_id):
        url += "/" + site_id
    containers = tuple(scope.get("allowed_containers", ()))
    logs = {name: Path(value) for name, value in scope.get("log_sources", {}).items()}
    if len(containers) > 64 or any(not NAME.fullmatch(name) for name in (*containers, *logs)):
        raise ValueError("容器或日志来源格式无效")
    token, secret = data["site_token"], data["site_secret"]
    if not all(isinstance(value, str) and 30 <= len(value) <= 128 for value in (token, secret)):
        raise ValueError("站点凭据格式无效")
    config = AgentConfig(
        control_plane_url=url, site_id=site_id, site_token=token, site_secret=secret,
        containers=containers, logs=logs,
        nginx_configs=tuple(Path(item) for item in scope.get("nginx_conf_paths", ())),
        cleanup_dirs=tuple(Path(item) for item in scope.get("temp_log_cleanup_dirs", ())),
        compose_file=Path(scope["compose_file"]) if scope.get("compose_file") else None,
        nginx_container=scope.get("nginx_container", ""),
        stable_images=dict(scope.get("stable_images", {})),
        deny_patterns=(*DENY, *data.get("redaction", {}).get("deny_file_patterns", ())),
        state_dir=Path(data.get("state_dir", "/var/lib/opspilot-agent")),
    )
    if config.nginx_container:
        config.container(config.nginx_container)
    for item in (*config.logs.values(), *config.nginx_configs, *config.cleanup_dirs):
        config.checked_path(item)
    if config.compose_file:
        config.checked_path(config.compose_file)
    return config


def check_permissions(config):
    paths = [(path, os.R_OK, "读取") for path in config.logs.values()]
    paths += [(path, os.R_OK | os.W_OK, "读写") for path in config.nginx_configs]
    paths += [(path, os.R_OK | os.W_OK | os.X_OK, "列出和移动归档") for path in config.cleanup_dirs]
    if config.compose_file:
        paths.append((config.compose_file, os.R_OK, "读取"))
    missing = [f"{operation} {path}" for path, access, operation in paths if not os.access(path, access)]
    if missing:
        raise PermissionError("请为 opspilot-agent 授予已审核路径的属组或 ACL 权限（含父目录遍历）：" + "；".join(missing))
