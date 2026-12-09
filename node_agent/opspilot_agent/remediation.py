"""只执行本机显式配置的变更及可恢复快照。"""

import hashlib
import json
import re
import threading
import time
from datetime import timedelta
from pathlib import Path

import yaml

from . import actions
from .config import NAME
from .security import check_approval, consume_approval

_LOCK = threading.Lock()
_ARCHIVE = re.compile(r"[^/]+\.log(?:\.[0-9]+(?:\.gz)?|\.gz)")
_ID = re.compile(r"[a-z0-9]{16,64}")
_IMAGE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/@-]{1,254}")


def digest(value):
    return "sha256:" + hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def nginx_paths(config):
    if not config.nginx_container or not config.nginx_configs:
        raise ValueError("本站点未配置 Nginx 动作")
    config.container(config.nginx_container)
    return [config.checked_path(path) for path in config.nginx_configs]


def read_nginx(config):
    return [path.read_text(encoding="utf-8") for path in nginx_paths(config)]


def state(config, action, params):
    if action in ("restart_container", "rollback_container"):
        if action == "rollback_container" and (not config.compose_file or params.get("target") not in config.stable_images):
            raise ValueError("容器回退需要本地固定镜像及 Compose 文件")
        observed = actions.inspect_container(config, params.get("target"))
        if action == "rollback_container":
            stable = actions.command("docker", "image", "inspect", "--format", "{{.Id}}",
                                     config.stable_images[params["target"]]).strip()
            return {"container": observed, "stable_image": stable, "state_hash": digest([observed, stable])}
        return {"state_hash": digest(observed), "container": observed}
    if action == "reload_nginx_safe":
        current = read_nginx(config)
        baseline = config.state_dir / "nginx-good.json"
        return {"state_hash": digest(current), "has_previous": baseline.exists(),
                "config_changed": baseline.exists() and digest(json.loads(baseline.read_text(encoding="utf-8"))) != digest(current)}
    if action == "cleanup_temp_logs":
        files = archived_logs(config)
        return {"state_hash": digest([(str(path), path.stat().st_mtime_ns, path.stat().st_size) for path in files])}
    if action == "restore_snapshot":
        snapshot = get_snapshot(config, params.get("snapshot_id"))
        return state(config, snapshot["action"], snapshot["params"])
    raise ValueError("动作不在白名单")


def archived_logs(config):
    cutoff = time.time() - timedelta(days=7).total_seconds()
    files = []
    for item in config.cleanup_dirs:
        folder = config.checked_path(item)
        for path in sorted(folder.iterdir()):
            if _ARCHIVE.fullmatch(path.name) and not path.is_symlink() and path.is_file():
                if config.checked_path(path).stat().st_mtime < cutoff:
                    files.append(path)
    return files[:50]


def saved_path(config, snapshot_id):
    if not isinstance(snapshot_id, str) or not _ID.fullmatch(snapshot_id):
        raise ValueError("快照无效")
    return config.state_dir / (snapshot_id + ".json")


def get_snapshot(config, snapshot_id):
    return json.loads(saved_path(config, snapshot_id).read_text(encoding="utf-8"))


def write_json(path, value):
    with path.open("w", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False)


def remember_nginx(config, current):
    config.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    with _LOCK:
        if current == read_nginx(config):
            write_json(config.state_dir / "nginx-good.json", current)


def reload_nginx(config, values):
    paths = nginx_paths(config)
    previous = read_nginx(config)
    if len(paths) != len(values):
        raise ValueError("快照与本地配置不匹配")
    try:
        for path, text in zip(paths, values, strict=True):
            path.write_text(text, encoding="utf-8")
        actions.command("docker", "exec", config.nginx_container, "nginx", "-t")
        actions.command("docker", "exec", config.nginx_container, "nginx", "-s", "reload")
    except Exception:
        for path, text in zip(paths, previous, strict=True):
            path.write_text(text, encoding="utf-8")
        raise


def _compose_image(config, target, image, snapshot_id):
    name = config.container(target)
    if config.compose_file is None or not _IMAGE.fullmatch(image):
        raise ValueError("未配置可信镜像及 Compose 文件")
    compose = config.checked_path(config.compose_file)
    service = actions.command(
        "docker", "inspect", "--type", "container", "--format",
        '{{index .Config.Labels "com.docker.compose.service"}}', name,
    ).strip()
    project = actions.command(
        "docker", "inspect", "--type", "container", "--format",
        '{{index .Config.Labels "com.docker.compose.project"}}', name,
    ).strip()
    data = yaml.safe_load(compose.read_text(encoding="utf-8"))
    if not NAME.fullmatch(service) or not NAME.fullmatch(project) or service not in data.get("services", {}):
        raise ValueError("容器与本地 Compose 配置不匹配")
    override = config.state_dir / (snapshot_id + ".compose.json")
    write_json(override, {"services": {service: {"image": image}}})
    actions.command("docker", "compose", "--project-name", project, "-f", str(compose), "-f", str(override),
                    "up", "-d", "--no-deps", "--no-build", "--pull", "never", service, timeout=45)


def execute(config, action, params, approval):
    ticket, expected, expires = check_approval(config, action, params, approval)
    with _LOCK:
        current = state(config, action, params)
        if current["state_hash"] != expected:
            raise ValueError("现场状态版本已变化")
        consume_approval(config, ticket, expires)
        snapshot = {"action": action, "params": params}
        if action == "restart_container":
            snapshot["before"] = current["container"]
            write_json(saved_path(config, ticket), snapshot)
            actions.command("docker", "restart", "--time", "3", config.container(params.get("target")), timeout=30)
            return {"snapshot_id": ticket, "reversible": False, "state_hash": state(config, action, params)["state_hash"]}
        if action == "reload_nginx_safe":
            snapshot["before"] = read_nginx(config)
            write_json(saved_path(config, ticket), snapshot)
            if params.get("use_previous") is True:
                values = json.loads((config.state_dir / "nginx-good.json").read_text(encoding="utf-8"))
            else:
                values = snapshot["before"]
            reload_nginx(config, values)
        elif action == "rollback_container":
            target = config.container(params.get("target"))
            image = current["stable_image"]
            snapshot["before"] = current["container"]["image"]
            write_json(saved_path(config, ticket), snapshot)
            _compose_image(config, target, image, ticket)
        elif action == "cleanup_temp_logs":
            files = archived_logs(config)
            quarantine = {folder: folder / (".opspilot-quarantine-" + ticket) for folder in {path.parent for path in files}}
            for directory in quarantine.values():
                config.checked_path(directory).mkdir(mode=0o700)
            snapshot["before"] = [(str(path), str(quarantine[path.parent] / path.name)) for path in files]
            write_json(saved_path(config, ticket), snapshot)
            moved = []
            try:
                for source, destination in snapshot["before"]:
                    config.checked_path(source).rename(destination)
                    moved.append((source, destination))
            except OSError:
                for source, destination in reversed(moved):
                    Path(destination).rename(source)
                raise
        elif action == "restore_snapshot":
            prior = get_snapshot(config, params.get("snapshot_id"))
            restore(config, prior, ticket)
            return {"restored": True, "state_hash": state(config, action, params)["state_hash"]}
        return {"snapshot_id": ticket, "reversible": True, "state_hash": state(config, action, params)["state_hash"]}


def restore(config, prior, ticket):
    action = prior["action"]
    if action == "reload_nginx_safe":
        reload_nginx(config, prior["before"])
    elif action == "rollback_container":
        _compose_image(config, prior["params"]["target"], prior["before"], ticket)
    elif action == "cleanup_temp_logs":
        for source, saved in prior["before"]:
            path = config.checked_path(source)
            if path.parent not in config.cleanup_dirs or path.exists():
                raise ValueError("原路径已发生变化")
            Path(saved).rename(path)
    else:
        raise ValueError("动作无法逆转")
