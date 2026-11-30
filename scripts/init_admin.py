"""由部署者在服务端为普通账号开通独立工作区。"""

import argparse
import os
import uuid
from getpass import getpass

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.auth.deps import USER_ROLE
from app.auth.security import hash_password
from app.db.base import SessionLocal, init_db, run_with_sqlite_retry
from app.db.models import Tenant, User
from app.services.visitor_service import VISITOR_USERNAME


def provision_account(username: str, password: str) -> bool:
    """返回是否创建账号，已有账号及密码保持原值。"""
    if not 3 <= len(username) <= 64 or username == VISITOR_USERNAME or username.startswith("~guest-"):
        raise ValueError("用户名需为 3～64 个字符并避开访客保留名")
    if not 8 <= len(password) <= 128:
        raise ValueError("密码需为 8～128 个字符")

    def create():
        with SessionLocal() as db:
            if db.scalar(select(User.id).where(User.username == username)):
                return False
            tenant_id = uuid.uuid4().hex
            db.add(Tenant(id=tenant_id, name=f"{username} 的工作区"))
            db.flush()
            db.add(User(tenant_id=tenant_id, username=username, password_hash=hash_password(password), role=USER_ROLE))
            db.commit()
        return True

    try:
        return run_with_sqlite_retry(create)
    except IntegrityError:
        with SessionLocal() as db:
            if db.scalar(select(User.id).where(User.username == username)):
                return False
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("username", help="普通账号用户名")
    args = parser.parse_args()
    password = os.getenv("OPSPILOT_ACCOUNT_PASSWORD") or getpass("账号密码：")
    init_db()
    try:
        created = provision_account(args.username, password)
    except ValueError as exc:
        parser.error(str(exc))
    if not created:
        parser.exit(1, "用户名已存在，原账号继续使用原密码。\n")
    print("账号已开通，可使用账号和密码登录。")

if __name__ == "__main__":
    main()
