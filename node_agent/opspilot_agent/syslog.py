"""将本机收到的 Syslog UDP 追加到 Agent 已授权的日志源。"""

import argparse
from pathlib import Path
from socketserver import BaseRequestHandler, UDPServer

from .config import load_config
from .security import redact


def receiver(config, source, host, port):
    config.log_path(source)

    class Receiver(BaseRequestHandler):
        def handle(self):
            raw, _ = self.request
            if len(raw) > 1950:
                return
            line = redact(" ".join(raw.decode(errors="replace").splitlines()))
            if line:
                with config.log_path(source).open("a", encoding="utf-8") as stream:
                    stream.write(line + "\n")

    return UDPServer((host, port), Receiver)


def main():
    parser = argparse.ArgumentParser(description="将 Syslog 写入现有白名单日志源")
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--source", required=True)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", default=5514, type=int)
    args = parser.parse_args()
    with receiver(load_config(args.config), args.source, args.host, args.port) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
