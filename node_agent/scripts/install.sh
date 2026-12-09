#!/bin/sh
set -eu
if [ "$(id -u)" -ne 0 ]; then
  printf '%s\n' '请以 root 运行安装脚本。'
  exit 1
fi

agent_source="$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)"
config=/etc/opspilot-agent/agent.yaml
venv=/opt/opspilot-agent/venv
command -v python3 >/dev/null
command -v systemctl >/dev/null
command -v docker >/dev/null
command -v runuser >/dev/null
getent group docker >/dev/null
id opspilot-agent >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin opspilot-agent
install -d -m 0700 -o opspilot-agent -g "$(id -gn opspilot-agent)" /etc/opspilot-agent
python3 -m venv "$venv"
"$venv/bin/pip" install "$agent_source"

if [ ! -e "$config" ]; then
  umask 077
  OPSPILOT_INSTALL_CONFIG="$config" "$venv/bin/python" - <<'PY'
import os
from pathlib import Path
from subprocess import run
import yaml

docker = run(["docker", "compose", "ps", "--format", "{{.Name}}"], capture_output=True, text=True, timeout=8)
containers = docker.stdout.splitlines() if docker.returncode == 0 else []
logs = {key: str(path) for key, name in (("nginx_error", "error.log"), ("nginx_access", "access.log"))
        if (path := Path("/var/log/nginx") / name).is_file() and not path.is_symlink()}
configs = [str(path) for path in sorted(Path("/etc/nginx/conf.d").glob("*.conf"))
           if path.is_file() and not path.is_symlink()]
compose = next((str(path.resolve()) for name in ("compose.yml", "compose.yaml", "docker-compose.yml")
                if (path := Path(name)).is_file()), None)
Path(os.environ["OPSPILOT_INSTALL_CONFIG"]).write_text(yaml.safe_dump({
    "control_plane_url": "wss://opspilot.example.com/ws/agent", "site_id": "",
    "site_token": "", "site_secret": "",
    "whitelist": {"allowed_containers": containers, "log_sources": logs, "nginx_conf_paths": configs,
                  "nginx_container": "", "compose_file": compose},
}, sort_keys=False))
PY
fi

chmod 0600 "$config"
chown opspilot-agent "$config"
printf '请核对 %s，填入控制面签发的站点凭据并确认白名单。输入 yes 后启动：' "$config"
read -r confirmed
[ "$confirmed" = yes ] || exit 0
runuser -u opspilot-agent -g "$(id -gn opspilot-agent)" -G docker -- \
  "$venv/bin/opspilot-agent" --config "$config" --check-config
install -m 0644 "$agent_source/scripts/opspilot-agent.service" /etc/systemd/system/opspilot-agent.service
systemctl daemon-reload
systemctl enable --now opspilot-agent.service
