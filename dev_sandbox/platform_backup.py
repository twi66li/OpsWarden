"""备份本地 OpsPilot PostgreSQL，并在隔离容器中核验恢复。"""

import argparse
import hashlib
import json
import os
import subprocess
import time
from pathlib import Path
from uuid import uuid4

CONTAINER = "opspilot-v2-postgres-1"
IMAGE = "postgres:16-alpine"


def create(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            subprocess.run(("docker", "exec", CONTAINER, "pg_dump", "--format=custom", "--dbname=opspilot",
                            "--username=opspilot"), stdout=stream, check=True, timeout=180)
    except (OSError, subprocess.SubprocessError):
        path.unlink(missing_ok=True)
        raise
    with path.open("rb") as stream:
        return {"file": str(path), "bytes": path.stat().st_size, "sha256": hashlib.file_digest(stream, "sha256").hexdigest()}


def verify(path):
    name = "opspilot-restore-" + uuid4().hex[:10]
    with path.open("rb") as stream:
        subprocess.run(("docker", "run", "-d", "--rm", "--pull=never", "--network=none", "--name", name,
                        "-e", "POSTGRES_HOST_AUTH_METHOD=trust", IMAGE),
                       stdout=subprocess.DEVNULL, check=True, timeout=30)
        try:
            for _ in range(20):
                attempt = subprocess.run(("docker", "exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"),
                                         timeout=5, capture_output=True)
                if attempt.returncode == 0:
                    break
                time.sleep(1)
            else:
                raise TimeoutError("隔离 PostgreSQL 未就绪")
            subprocess.run(("docker", "exec", "-i", name, "pg_restore", "--exit-on-error", "--no-owner", "--no-privileges",
                            "--username=postgres", "--dbname=postgres"), stdin=stream, check=True, timeout=180)
            check = subprocess.check_output((
                "docker", "exec", name, "psql", "-At", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-c",
                "select version_num from alembic_version; select count(*) from website_profiles; select count(*) from site_observations;",
            ), text=True, timeout=10).splitlines()
            return {"verified": True, "migration": check[0], "sites": int(check[1]), "observations": int(check[2])}
        finally:
            subprocess.run(("docker", "stop", name), stdout=subprocess.DEVNULL, check=False, timeout=30)


def main():
    parser = argparse.ArgumentParser(description="OpsPilot 本地全库备份与隔离验证")
    parser.add_argument("mode", choices=("create", "verify"))
    parser.add_argument("file", type=Path)
    args = parser.parse_args()
    output = create(args.file) if args.mode == "create" else verify(args.file)
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    main()
