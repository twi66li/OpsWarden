import errno
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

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
            command.assert_called_once_with("docker", "restart", "--time", "3", "web")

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
        with patch.object(actions, "inspect_container", return_value={"image": "sha256:current"}), \
                patch.object(actions, "command", side_effect=["web", "isolated", ""]) as cli:
            state = remediation.state(config, action, params)
            signature = sign_approval(config.site_secret, self.ticket, config.site_id, action, params, state["state_hash"])
            result = remediation.execute(config, action, params, signature)
            self.assertTrue(result["reversible"])
            self.assertIn("--pull", cli.call_args.args)
            self.assertIn("isolated", cli.call_args.args)
            self.assertIn("app:stable", (config.state_dir / (self.ticket + ".compose.json")).read_text())
