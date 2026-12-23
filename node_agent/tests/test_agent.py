import errno
import hashlib
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import nullcontext
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import call, patch

from opspilot_agent import actions, remediation
from opspilot_agent.config import AgentConfig
from opspilot_agent.main import next_delay

from app.executor.approval import sign_approval


class NodeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.config = AgentConfig("ws://local", "site", "t" * 32, "s" * 32, containers=("web",),
                                  state_dir=self.root / "state")
        self.ticket = "ticket000000000001"

    def test_path_and_log_limits(self):
        log = self.root / "error.log"
        log.write_text("password=private-key\nAuthorization: Bearer actual-token\n")
        self.config.logs["error"] = log
        self.config.logs["secret"] = self.root / "settings.env"
        self.assertNotIn("actual-token", actions.tail(self.config, "error", 50)["text"])
        self.assertNotIn("private-key", actions.tail(self.config, "error", 50)["text"])
        for source in ("../error", "secret"):
            with self.assertRaises(ValueError):
                actions.tail(self.config, source, 50)
        with self.assertRaises(ValueError):
            actions.tail(self.config, "error", 201)
        with self.assertRaises(ValueError):
            actions.inspect_container(self.config, "not-allowed")
        self.assertLessEqual(next_delay(300), 60)

    def test_container_logs_merge_stdout_and_stderr_and_redact(self):
        run_child = subprocess.run

        def docker_logs(_args, **kwargs):
            script = (
                "import sys\n"
                "print('old output', flush=True)\n"
                "print('service starting', flush=True)\n"
                "print('Traceback password=fixture-password', file=sys.stderr)\n"
                "print('Authorization: Bearer fixture-bearer', file=sys.stderr)\n"
                "print('postgresql://user:fixture-dsn@db/app', file=sys.stderr)\n"
            )
            return run_child((sys.executable, "-c", script), **kwargs)

        with patch.object(actions.subprocess, "run", side_effect=docker_logs) as run:
            result = actions.execute(self.config, "tail_container_logs", {"target": "web", "lines": 4, "since": "10m"})
        self.assertEqual(run.call_args.args[0], ("docker", "logs", "--tail", "4", "--timestamps", "--since", "10m", "web"))
        self.assertIs(run.call_args.kwargs["stderr"], subprocess.STDOUT)
        self.assertIs(run.call_args.kwargs["shell"], False)
        self.assertEqual(run.call_args.kwargs["timeout"], 8)
        self.assertEqual({k: result[k] for k in ("target", "lines", "since")}, {"target": "web", "lines": 4, "since": "10m"})
        self.assertEqual(result["text"].splitlines()[0], "service starting")
        self.assertIn("Traceback password=[已脱敏]", result["text"])
        self.assertIn("postgresql://user:[已脱敏]@db/app", result["text"])
        self.assertNotIn("fixture-", result["text"])

    def test_container_logs_reject_invalid_options_and_bound_text(self):
        with patch.object(actions.subprocess, "run") as run:
            for args in (("outside",), ("web", 0), ("web", 201), ("web", "80"), ("web", True),
                         ("web", 80, "10m; id"), ("web", 80, "1000s")):
                with self.subTest(args=args), self.assertRaises(ValueError):
                    actions.tail_container_logs(self.config, *args)
            run.assert_not_called()
            run.return_value.stdout = "A" * 33_000 + " last line"
            result = actions.tail_container_logs(self.config, "web")
            self.assertEqual(result["text"], run.return_value.stdout[-32_000:])
            run.return_value.stdout = "错" * 33_000 + " 末尾"
            text = actions.tail_container_logs(self.config, "web")["text"]
            self.assertLessEqual(len(json.dumps(text, ensure_ascii=False).encode()), 95_000)
            self.assertTrue(text.endswith(" 末尾"))

    def test_container_logs_use_absolute_window_and_reject_replaced_instance(self):
        old_id, new_id = "a" * 64, "b" * 64
        window = {"from": "2026-12-10T08:00:00Z", "until": "2026-12-10T08:05:00Z"}
        params = {"target": "web", "window": window, "instance_id": old_id}
        with patch.object(actions, "inspect_container", return_value={"identity": new_id, "image": "sha256:new"}) as state:
            with patch.object(actions.subprocess, "run", return_value=SimpleNamespace(stdout="old log")) as run:
                with self.assertRaisesRegex(ValueError, "实例已更换"):
                    actions.execute(self.config, "tail_container_logs", params)
                run.assert_not_called()
                state.return_value = {"identity": old_id, "image": "sha256:old"}
                evidence = actions.execute(self.config, "tail_container_logs", params)
        self.assertEqual(run.call_args.args[0][-5:], (
            "--since", "2026-12-10T08:00:00+00:00", "--until", "2026-12-10T08:05:00+00:00", old_id,
        ))
        self.assertEqual((evidence["instance_id"], evidence["image_id"], evidence["text"]), (old_id, "sha256:old", "old log"))

    def test_container_stats_preserve_partial_results(self):
        config = replace(self.config, containers=("web", "worker", "exited"))
        web = {"Name": "/web", "CPUPerc": "14.25%", "MemUsage": "128MiB / 1GiB", "MemPerc": "12.5%",
               "NetIO": "2kB / 500B", "BlockIO": "1MB / 3MB", "PIDs": "7"}
        worker = {**web, "Name": "worker", "CPUPerc": "--", "MemPerc": "NaN%", "PIDs": "--"}
        failure = subprocess.CalledProcessError(1, "docker", output="\n".join(map(json.dumps, (web, worker))))
        with patch.object(actions.subprocess, "run", side_effect=failure) as run:
            result = actions.execute(config, "get_container_stats", {})
            with self.assertRaisesRegex(ValueError, "容器不在白名单"):
                actions.get_container_stats(config, "outside")
            self.assertEqual(actions.get_container_stats(replace(config, containers=())), {"containers": []})
        run.assert_called_once_with(("docker", "stats", "--no-stream", "--format", "{{json .}}", "web", "worker", "exited"),
                                    shell=False, check=True, capture_output=True, text=True, timeout=8)
        first, second, missing = result["containers"]
        self.assertEqual(first, {"name": "web", "cpu_pct": 14.25, "mem_usage": "128MiB / 1GiB", "mem_pct": 12.5,
                                 "net_io": "2kB / 500B", "block_io": "1MB / 3MB", "pids": 7})
        self.assertEqual((second["name"], second["cpu_pct"], second["mem_pct"], second["pids"]), ("worker", None, None, "--"))
        self.assertEqual(missing, {"name": "exited", "status": "unavailable"})

    def test_recent_changes_use_fixed_fields_and_compare_nginx_baseline(self):
        first, second = self.root / "site.conf", self.root / "extra.conf"
        raw = b"# password=fixture-config-secret\r\n"
        first.write_bytes(raw)
        second.write_text("# previous\n", encoding="utf-8")
        config = replace(self.config, nginx_configs=(first, second), nginx_container="web",
                         stable_images={"web": "app:stable"})
        created, started, finished = "2026-12-01T08:00:00Z", "2026-12-01T09:00:00Z", "2026-12-01T10:00:00Z"
        row = "\t".join(("/web", "app:stable", "sha256:fixture", created, started, finished, "exited", "137", "true", "2"))
        process = subprocess.CompletedProcess("docker", 0, stdout=row)
        with patch.object(actions.subprocess, "run", return_value=process) as run:
            with self.assertRaisesRegex(ValueError, "容器不在白名单"):
                actions.inspect_recent_changes(config, "outside")
            run.assert_not_called()
            before = actions.inspect_recent_changes(config, "web")
            remediation.remember_nginx(config, remediation.read_nginx(config))
            second.write_text("# changed\n", encoding="utf-8")
            result = actions.execute(config, "inspect_recent_changes", {})
        command = run.call_args.args[0]
        self.assertEqual(command[:5], ("docker", "inspect", "--type", "container", "--format"))
        self.assertEqual(command[6:], ("web",))
        self.assertNotIn("Env", command[5])
        self.assertIs(run.call_args.kwargs["shell"], False)
        self.assertEqual(run.call_args.kwargs["timeout"], 8)
        self.assertIsNone(before["nginx_changed_from_baseline"])
        self.assertIsNone(before["nginx_configs"][0]["changed_from_baseline"])
        self.assertEqual(result["containers"], [{
            "name": "web", "image_ref": "app:stable", "image_id": "sha256:fixture", "created_at": created,
            "started_at": started, "finished_at": finished, "status": "exited", "exit_code": 137,
            "oom_killed": True, "restarts": 2, "stable_image_ref": "app:stable", "matches_stable_ref": True,
        }])
        self.assertEqual(result["nginx_configs"][0], {
            "path": "site.conf", "mtime_utc": datetime.fromtimestamp(first.stat().st_mtime, timezone.utc).isoformat(),
            "size_bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(), "changed_from_baseline": False,
        })
        self.assertIs(result["nginx_configs"][1]["changed_from_baseline"], True)
        self.assertIs(result["nginx_changed_from_baseline"], True)
        self.assertNotIn("fixture-config-secret", json.dumps(result))

    def test_probe_upstream_uses_only_nginx_routes_and_reports_tcp_outcomes(self):
        path = self.root / "site.conf"
        path.write_text(
            "server {\n"
            "  set $api http://api:8080;\n"
            "  location /api { proxy_pass $api; }\n"
            "  location /again { proxy_pass http://api:8080; }\n"
            "  location /auth { proxy_pass https://auth; }\n"
            "  location /slow { proxy_pass http://slow; }\n"
            "  location /dns { proxy_pass http://missing:8081; }\n"
            "  location /down { proxy_pass http://down:8082; }\n"
            "  location /ignored { # proxy_pass http://commented;\n"
            "  }\n"
            "  location /local { proxy_pass http://unix:/run/site.sock:; }\n"
            "}\n", encoding="utf-8",
        )
        config = replace(self.config, nginx_configs=(path,))
        errors = {("auth", 443): ConnectionRefusedError("password=fixture-error-secret"),
                  ("slow", 80): TimeoutError("timed out"), ("missing", 8081): socket.gaierror("no record"),
                  ("down", 8082): OSError("no route")}

        def connect(address, *, timeout):
            self.assertEqual(timeout, 1.5)
            if address in errors:
                raise errors[address]
            self.assertEqual(address, ("api", 8080))
            return nullcontext(SimpleNamespace(getpeername=lambda: ("192.0.2.10", 8080)))

        with patch.object(socket, "create_connection", side_effect=connect) as create, \
                patch.object(socket, "getaddrinfo") as resolve, patch.object(actions.subprocess, "run") as run:
            for target in ("169.254.169.254", "other.example:80", "api:8081", "commented", "unix"):
                with self.subTest(target=target), self.assertRaisesRegex(ValueError, "上游目标不在站点拓扑白名单"):
                    actions.probe_upstream(config, target)
            self.assertEqual(actions.probe_upstream(self.config), {"targets": [], "probe_scope": "node_host"})
            create.assert_not_called()
            resolve.assert_not_called()
            result = actions.execute(config, "probe_upstream", {})
            create.assert_has_calls([call(address, timeout=1.5) for address in (("api", 8080), *errors)], any_order=True)
            self.assertEqual(create.call_count, 5)
            create.reset_mock()
            refusal, = actions.probe_upstream(config, "auth:443")["targets"]
            create.assert_called_once_with(("auth", 443), timeout=1.5)
            run.assert_not_called()
        self.assertEqual(result["probe_scope"], "node_host")
        rows = result["targets"]
        self.assertEqual([(row["target"], row["port"], row["error_type"]) for row in rows], [
            ("api:8080", 8080, None), ("auth", 443, "connection_refused"), ("slow", 80, "timeout"),
            ("missing:8081", 8081, "dns_error"), ("down:8082", 8082, "os_error"),
        ])
        self.assertIs(rows[0]["reachable"], True)
        self.assertEqual(rows[0]["resolved_ip"], "192.0.2.10")
        self.assertIsNone(rows[0]["error"])
        self.assertTrue(all(not row["reachable"] and row["elapsed_ms"] >= 0 for row in rows[1:]))
        self.assertEqual(refusal["error"], "password=[已脱敏]")

    def test_probe_upstream_caps_the_number_of_targets(self):
        path = self.root / "site.conf"
        path.write_text("\n".join(f"location /r{i} {{ proxy_pass http://upstream-{i}:8000; }}" for i in range(12)),
                        encoding="utf-8")
        config = replace(self.config, nginx_configs=(path,))
        with patch.object(socket, "create_connection", side_effect=TimeoutError) as create:
            result = actions.probe_upstream(config)
        self.assertEqual(create.call_count, 10)
        self.assertEqual([row["host"] for row in result["targets"]], [f"upstream-{i}" for i in range(10)])

    def test_claim_is_signed_bound_and_persistent(self):
        action, params = "restart_container", {"target": "web"}
        observed = {"identity": "container-a", "status": "exited"}
        with patch.object(actions, "inspect_container", return_value=observed), patch.object(actions, "command") as command:
            hash_value = remediation.state(self.config, action, params)["state_hash"]
            valid = sign_approval(self.config.site_secret, self.ticket, self.config.site_id, action, params, hash_value)
            for invalid in ({**valid, "signature": "0" * 64}, {**valid, "expires_at": int(time.time()) - 1}):
                with self.assertRaises(ValueError):
                    remediation.execute(self.config, action, params, invalid)
            with self.assertRaises(ValueError):
                remediation.execute(self.config, action, {"target": "elsewhere"}, valid)
            observed["status"] = "running"
            with self.assertRaisesRegex(ValueError, "状态版本"):
                remediation.execute(self.config, action, params, valid)
            command.assert_not_called()
            observed["status"] = "exited"
            remediation.execute(self.config, action, params, valid)
            with self.assertRaisesRegex(ValueError, "已使用"):
                remediation.execute(self.config, action, params, valid)
            command.assert_called_once_with("docker", "restart", "--time", "3", "web", timeout=30)

    def test_invalid_nginx_restores_original_file(self):
        path = self.root / "site.conf"
        path.write_text("original")
        config = AgentConfig("ws://local", "site", "t" * 32, "s" * 32, containers=("web",),
                             nginx_container="web", nginx_configs=(path,), state_dir=self.config.state_dir)
        remediation.remember_nginx(config, ["original"])
        path.write_text("current")
        action, params = "reload_nginx_safe", {"use_previous": True}
        token = sign_approval(config.site_secret, self.ticket, config.site_id, action, params,
                              remediation.state(config, action, params)["state_hash"])
        with patch.object(actions, "command", side_effect=subprocess.CalledProcessError(1, "nginx")) as command:
            with self.assertRaises(subprocess.CalledProcessError):
                remediation.execute(config, action, params, token)
            command.assert_called_once_with("docker", "exec", "web", "nginx", "-t")
        self.assertEqual(path.read_text(), "current")

    def test_log_quarantine_and_restore(self):
        logs = self.root / "logs"
        logs.mkdir()
        active, archive = logs / "web.log", logs / "web.log.1.gz"
        active.write_text("active")
        archive.write_text("old")
        old = time.time() - 8 * 86400
        os.utime(archive, (old, old))
        config = AgentConfig("ws://local", "site", "t" * 32, "s" * 32, cleanup_dirs=(logs,), state_dir=self.config.state_dir)
        action, params = "cleanup_temp_logs", {}
        token = sign_approval(config.site_secret, self.ticket, config.site_id, action, params,
                              remediation.state(config, action, params)["state_hash"])
        rename = Path.rename

        def same_mount(source, destination):
            if source.is_relative_to(logs) != Path(destination).is_relative_to(logs):
                raise OSError(errno.EXDEV, "跨文件系统移动")
            return rename(source, destination)

        with patch.object(Path, "rename", same_mount):
            result = remediation.execute(config, action, params, token)
        self.assertTrue(active.exists())
        self.assertFalse(archive.exists())
        rollback = {"snapshot_id": result["snapshot_id"]}
        token = sign_approval(config.site_secret, "ticket000000000002", config.site_id, "restore_snapshot",
                              rollback, result["state_hash"])
        self.assertTrue(remediation.execute(config, "restore_snapshot", rollback, token)["restored"])
        self.assertEqual(archive.read_text(), "old")

    def test_image_rollback_uses_configured_local_tag_and_compose_project(self):
        compose = self.root / "compose.yml"
        compose.write_text("services:\n  web:\n    image: app:current\n")
        config = AgentConfig("ws://local", "site", "t" * 32, "s" * 32, containers=("web",),
                             compose_file=compose, stable_images={"web": "app:stable"}, state_dir=self.config.state_dir)
        action, params = "rollback_container", {"target": "web"}
        stable_id = "sha256:" + "a" * 64
        with patch.object(actions, "inspect_container", return_value={"image": "sha256:current"}), \
                patch.object(actions, "command", side_effect=[
                    stable_id, stable_id, "web", "isolated", "", stable_id,
                ]) as cli:
            state = remediation.state(config, action, params)
            signature = sign_approval(config.site_secret, self.ticket, config.site_id, action, params, state["state_hash"])
            result = remediation.execute(config, action, params, signature)
            self.assertTrue(result["reversible"])
            cli.assert_any_call("docker", "image", "inspect", "--format", "{{.Id}}", "app:stable")
            compose_call, = [entry for entry in cli.call_args_list if entry.args[:2] == ("docker", "compose")]
            self.assertIn("--pull", compose_call.args)
            self.assertIn("isolated", compose_call.args)
            override = json.loads((config.state_dir / (self.ticket + ".compose.json")).read_text())
            self.assertEqual(override["services"]["web"]["image"], stable_id)
