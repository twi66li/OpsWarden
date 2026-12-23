import socket
from pathlib import Path

from opspilot_agent.config import AgentConfig
from opspilot_agent.history import collect
from opspilot_agent.syslog import receiver


def test_history_replays_unacknowledged_batch_and_drains_rotated_file(tmp_path):
    file = tmp_path / "access.log"
    file.write_text("first\n", encoding="utf-8")
    config = AgentConfig("", "fixture", "", "", logs={"access": file}, state_dir=tmp_path)
    first = collect(config, "access", None)
    assert first["records"] == [{"text": "first"}]
    assert collect(config, "access", None) == first
    with file.open("a") as stream:
        stream.write("old tail\n")
    file.rename(Path(str(file) + ".1"))
    file.write_text("new file\n", encoding="utf-8")
    old = collect(config, "access", first["batch"])
    assert old["records"] == [{"text": "old tail"}]
    new = collect(config, "access", old["batch"])
    assert new["records"] == [{"text": "new file"}]
    assert collect(config, "access", new["batch"]) == {"records": []}


def test_syslog_packet_enters_authorized_history(tmp_path):
    log = tmp_path / "syslog.log"
    config = AgentConfig("", "fixture", "", "", logs={"syslog": log}, state_dir=tmp_path)
    with receiver(config, "syslog", "127.0.0.1", 0) as server, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
        server.timeout = 2
        sender.sendto(b"<14>1 2026-11-30T12:00:00Z host my-app - - - test event", server.server_address)
        server.handle_request()
    rows = collect(config, "syslog", None)["records"]
    assert len(rows) == 1 and rows[0]["text"].endswith("test event")
