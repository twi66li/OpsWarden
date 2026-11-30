"""管理员明确配置站点后，使用本机工具扩展备份范围和存储位置。"""

import hashlib
import re
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryFile

from app.config import get_settings


def _run(tool, *args, stdout=subprocess.DEVNULL, timeout=60):
    binary = shutil.which(tool)
    if not binary:
        raise ValueError(f"未安装备份所需的 {tool}")
    try:
        subprocess.run((binary, *args), check=True, shell=False, timeout=timeout,
                       stdin=subprocess.DEVNULL, stdout=stdout, stderr=subprocess.DEVNULL)
    except (subprocess.SubprocessError, OSError):
        raise ValueError(f"{tool} 执行失败，请在控制面核对配置") from None


def export_mysql(site_id, bundle):
    settings = get_settings()
    if not settings.operations_mysql_site_id or settings.operations_mysql_site_id != site_id:
        return None
    database = settings.operations_mysql_database
    option_path = Path(settings.operations_mysql_option_file)
    if not re.fullmatch(r"[A-Za-z0-9_]{1,64}", database) or not option_path.is_file():
        raise ValueError("MySQL 备份数据库名或客户端配置无效")
    with TemporaryFile() as stream:
        _run("mysqldump", "--defaults-extra-file=" + str(option_path.resolve()), "--single-transaction",
             "--no-tablespaces", "--set-gtid-purged=OFF", "--databases", database, stdout=stream)
        size = stream.seek(0, 2)
        if not size:
            raise ValueError("MySQL 返回空备份")
        stream.seek(0)
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
        stream.seek(0)
        with bundle.open("mysql.sql", "w", force_zip64=True) as target:
            shutil.copyfileobj(stream, target)
    return {"entry": "mysql.sql", "bytes": size, "sha256": checksum}


def archive_oss(site_id, path):
    settings = get_settings()
    if not settings.operations_oss_site_id or settings.operations_oss_site_id != site_id:
        return None
    prefix = settings.operations_oss_prefix.rstrip("/")
    if not re.fullmatch(r"oss://[a-z0-9-]{3,63}(/[A-Za-z0-9_./-]+)?", prefix):
        raise ValueError("OSS 目标须为有效的桶和目录前缀")
    destination = f"{prefix}/{site_id}/{path.name}"
    _run("ossutil", "cp", str(path), destination, "--acl", "private", "--force", timeout=90)
    return "uploaded"
