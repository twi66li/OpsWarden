"""认证接口：注册 / 登录 / 当前用户。"""

import hashlib
import secrets
import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.auth.deps import GUEST_ROLE, USER_ROLE, AuthUser, get_current_user
from app.auth.security import create_access_token, hash_password, verify_password
from app.config import get_settings
from app.db.base import SessionLocal, run_with_sqlite_retry
from app.db.models import LoginSession, Tenant, User, _now
from app.services.cache import check_rate_limit, get_cache

router = APIRouter(prefix="/auth", tags=["auth"])


class RegisterRequest(BaseModel):
    username: str = Field(min_length=3, max_length=64)
    password: str = Field(min_length=6, max_length=64)


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    role: str
    tenant_id: str
    username: str
    is_guest: bool = False
    session_mode: str = "full"


def auth_limit(request: Request, username: str = ""):
    settings = get_settings()
    peer = request.client.host if request.client else "unknown"
    keys = [f"auth:ip:{peer}"]
    if username:
        keys.append("auth:account:" + hashlib.sha256(f"{peer}:{username.casefold()}".encode()).hexdigest())
    try:
        cache = get_cache(settings)
        if not all(check_rate_limit(cache, key, settings.auth_rate_limit_per_minute) for key in keys):
            raise HTTPException(429, "尝试过于频繁，请一分钟后重试", headers={"Retry-After": "60"})
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, "登录服务暂不可用，请稍后重试") from exc


def issue_token(db: Session, user: User, *, guest=False) -> TokenResponse:
    from app.services.visitor_service import VISITOR_USERNAME

    session = LoginSession(
        user_id=user.id,
        expires_at=_now() + timedelta(minutes=get_settings().access_token_expire_minutes),
    )
    db.add(session)
    db.commit()
    role = GUEST_ROLE if guest else USER_ROLE
    username = VISITOR_USERNAME if guest else user.username
    mode = "guest" if guest else "full"
    token = create_access_token(user.id, username, user.tenant_id, role, session_id=session.id, session_mode=mode)
    return TokenResponse(
        access_token=token, role=role, tenant_id=user.tenant_id, username=username, is_guest=guest, session_mode=mode
    )


@router.get("/options")
def options():
    settings = get_settings()
    return {
        "registration_enabled": settings.registration_enabled,
        "drill_enabled": settings.drill_enabled,
        "guest_enabled": settings.visitor_enabled,
    }


@router.post("/register", response_model=TokenResponse)
def register(body: RegisterRequest, request: Request):
    """自助注册创建全新隔离租户。"""
    if not get_settings().registration_enabled:
        raise HTTPException(403, "当前部署已关闭自助注册，请联系部署者获取账号")
    from app.services.visitor_service import VISITOR_USERNAME

    if body.username == VISITOR_USERNAME or body.username.startswith("~guest-"):
        raise HTTPException(400, "用户名不可用")
    auth_limit(request, body.username)
    password_hash = hash_password(body.password)
    def create_account():
        with SessionLocal() as db:
            if db.scalar(select(User.id).where(User.username == body.username)):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "用户名已存在")
            tenant_id = uuid.uuid4().hex
            db.add(Tenant(id=tenant_id, name=f"{body.username} 的组织"))
            db.flush()
            user = User(tenant_id=tenant_id, username=body.username, password_hash=password_hash, role=USER_ROLE)
            db.add(user)
            db.flush()
            return issue_token(db, user)

    try:
        return run_with_sqlite_retry(create_account)
    except IntegrityError as exc:
        with SessionLocal() as db:
            if db.scalar(select(User.id).where(User.username == body.username)):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "用户名已存在") from exc
        raise


@router.post("/login", response_model=TokenResponse)
def login(body: LoginRequest, request: Request):
    from app.services.visitor_service import VISITOR_ID

    auth_limit(request, body.username)
    with SessionLocal() as db:
        user = db.scalar(select(User).where(User.username == body.username))
        if (user is None or (user.id == VISITOR_ID and user.role != USER_ROLE)
                or not verify_password(body.password, user.password_hash)):
            raise HTTPException(401, "用户名或密码错误")
        return issue_token(db, user)


@router.post("/guest", response_model=TokenResponse)
def guest_login(request: Request, response: Response):
    from app.services.visitor_service import VISITOR_COOKIE, VISITOR_TENANT

    if not get_settings().visitor_enabled:
        raise HTTPException(403, "访客体验已关闭")
    auth_limit(request)
    browser_token = request.cookies.get(VISITOR_COOKIE, "")
    if len(browser_token) != 64 or any(ch not in "0123456789abcdef" for ch in browser_token):
        browser_token = secrets.token_hex(32)
    visitor_id = hashlib.sha256(browser_token.encode()).hexdigest()

    def sign_in_visitor():
        with SessionLocal() as db:
            db.execute(update(Tenant).where(Tenant.id == VISITOR_TENANT).values(id=Tenant.id))
            visitor = db.get(User, visitor_id)
            if visitor is None:
                visitor = User(id=visitor_id, tenant_id=VISITOR_TENANT, username="~guest-" + visitor_id[:56],
                               password_hash="", role=USER_ROLE)
                db.add(visitor)
                db.flush()
            return issue_token(db, visitor, guest=True)

    result = run_with_sqlite_retry(sign_in_visitor)
    response.set_cookie(VISITOR_COOKIE, browser_token, httponly=True, samesite="strict",
                        secure=request.url.scheme == "https", max_age=30 * 24 * 3600, path="/auth")
    return result


@router.post("/logout")
def logout(user: AuthUser = Depends(get_current_user)):
    with SessionLocal() as db:
        db.execute(update(LoginSession).where(LoginSession.id == user.session_id).values(revoked_at=_now()))
        db.commit()
    return {"logged_out": True}


class PasswordIn(BaseModel):
    current_password: str
    new_password: str = Field(min_length=8, max_length=64)


@router.post("/password")
def change_password(body: PasswordIn, user: AuthUser = Depends(get_current_user)):
    with SessionLocal() as db:
        row = db.get(User, user.user_id)
        if row is None:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "用户不存在或已被删除")
        stored_hash = row.password_hash
    if not verify_password(body.current_password, stored_hash):
        raise HTTPException(400, "当前密码错误")
    new_hash = hash_password(body.new_password)
    with SessionLocal() as db:
        row = db.get(User, user.user_id)
        if row is None:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "用户不存在或已被删除")
        row.password_hash = new_hash
        db.execute(
            update(LoginSession)
            .where(LoginSession.user_id == row.id, LoginSession.revoked_at.is_(None))
            .values(revoked_at=_now())
        )
        db.commit()
    return {"changed": True, "message": "密码已修改，请重新登录"}


@router.get("/me")
def me(user: AuthUser = Depends(get_current_user)):
    return {
        "user_id": user.user_id,
        "username": user.username,
        "tenant_id": user.tenant_id,
        "role": user.role,
        "is_guest": user.is_guest,
        "session_mode": "guest" if user.is_guest else "full",
    }
