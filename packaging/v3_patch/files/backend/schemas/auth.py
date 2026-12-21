"""V2-05 登录鉴权 / RBAC 请求模型。"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field

# V3.0：站内信/通知依赖用户邮箱——统一邮箱格式口径（basic RFC 5322 子集）
EMAIL_PATTERN = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"


class LoginReq(BaseModel):
    username: str = Field(min_length=1, max_length=80)
    password: str = Field(min_length=1, max_length=256)


class ChangePasswordReq(BaseModel):
    """用户修改本人密码（须验证当前密码；新密码至少 8 位且不得与原密码相同）。"""
    old_password: str = Field(min_length=1, max_length=256)
    new_password: str = Field(min_length=8, max_length=256)


class GrantIn(BaseModel):
    scope: Literal["project", "ontology"]
    target: str = Field(min_length=1, max_length=128)
    level: Literal["read", "write", "review", "none"]
    # V3.0 FP-C03：grant 有效期（到即失效；None=永久）
    expires_at: Optional[str] = Field(default=None, description="ISO 时间；到期后 grant 自动失效")


class McpTokenIssueReq(BaseModel):
    """V3.0 FP-A02：用户级 MCP token 签发请求。ttl_seconds<=0 表示不过期（测试态）。"""
    ttl_seconds: Optional[int] = Field(default=None, ge=0, le=365 * 86400)
    note: str = Field(default="", max_length=200)


class UserCreate(BaseModel):
    username: str = Field(min_length=1, max_length=80)
    # 可选：不传则使用系统默认初始密码（用户首次登录强制改密）
    password: Optional[str] = Field(default=None, min_length=8, max_length=256)
    role: Literal["admin", "modeler", "reviewer", "viewer"] = "viewer"
    grants: list[GrantIn] = Field(default_factory=list)
    tenant_id: Optional[str] = None  # V2-06：租户绑定（缺省 default）
    department: Optional[str] = None  # 部门（独立于租户，仅展示/归属标签，缺省空串）
    # V3.0 FP-B02：注册邮箱必填（VB03：缺失 422）+ 格式校验（站内信投递依赖有效邮箱）
    email: str = Field(min_length=3, max_length=254, pattern=EMAIL_PATTERN,
                       description="注册邮箱（必填，格式如 name@company.com）")


class UserPatch(BaseModel):
    """只传需要变更的字段；grants 传 [] 表示清空该用户的资源级授权。"""
    role: Optional[Literal["admin", "modeler", "reviewer", "viewer"]] = None
    grants: Optional[list[GrantIn]] = None
    disabled: Optional[bool] = None
    # V3.0 FP-B02：资料邮箱（可更新；传值须合格式，存量空邮箱由此补录）
    email: Optional[str] = Field(default=None, min_length=3, max_length=254,
                                 pattern=EMAIL_PATTERN)
    password: Optional[str] = Field(default=None, min_length=8, max_length=256)
    tenant_id: Optional[str] = None  # V2-06：调整用户租户归属
    department: Optional[str] = None  # 部门（独立于租户）
