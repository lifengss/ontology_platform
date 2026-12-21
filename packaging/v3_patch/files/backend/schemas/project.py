"""项目模型 schema。

V2 多租户修复（2026-11-26）：项目可见性 visibility（private/department/company）+
owner + 显式成员 members（仅 private 使用显式名单）。tenant_id 字段保留但停用
（不再被任何判定消费），仅作存量迁移依据。存量项目无 visibility 字段时按
legacy 口径双跑（未确认可见性前维持现状）。
"""
from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, Field, model_validator


class Project(BaseModel):
    id: Optional[str] = None
    name: str
    description: Optional[str] = None
    department: str = "默认部门"  # 所属部门：纯组织属性（部门级可见性匹配/列表筛选/共享范围标签）
    status: str = "active"  # active | archived（归档：仅保留索引，重数据压缩存放）
    archive_info: Optional[dict] = None  # 归档元信息（路径/大小/本体索引/计数）
    created_at: Optional[str] = None
    updated_at: Optional[str] = None

    @staticmethod
    def generate_id() -> str:
        import uuid
        return uuid.uuid4().hex
    # ---- V2 可见性模型（2026-11-26）----
    visibility: Optional[str] = None  # private | department | company；缺失 = legacy 双跑
    owner: Optional[str] = None  # 项目负责人（username），创建时=创建者
    members: list[dict] = Field(default_factory=list)  # [{user, role, added_by, added_at}]，仅 private 显式名单
    visibility_confirmed: bool = False  # admin 是否已确认可见性（存量迁移用）
    tenant_id: Optional[str] = None  # 【已停用】保留作存量迁移依据，不再参与判定


class ProjectCreate(BaseModel):
    name: str
    description: Optional[str] = None
    department: Optional[str] = None
    visibility: Optional[str] = None  # 缺省 private（§4.1）

    @model_validator(mode="after")
    def _check_visibility(self):
        if self.visibility is not None and self.visibility not in ("private", "department", "company"):
            raise ValueError("visibility 必须是 private/department/company")
        return self


class ProjectUpdate(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    department: Optional[str] = None
    visibility: Optional[str] = None  # 变更可见性（仅 project_admin，审计 project_visibility_change）
    # V3.0 FP-B03：项目默认审核人（待审列表「指派给你」提示性兜底，不排他）
    default_reviewer: Optional[str] = None

    @model_validator(mode="after")
    def _check_visibility(self):
        if self.visibility is not None and self.visibility not in ("private", "department", "company"):
            raise ValueError("visibility 必须是 private/department/company")
        return self


class ProjectMemberAdd(BaseModel):
    username: str
    role: str = "viewer"  # project_admin | editor | viewer（仅 private 项目可显式指派）

    @model_validator(mode="after")
    def _check_role(self):
        if self.role not in ("project_admin", "editor", "viewer"):
            raise ValueError("role 必须是 project_admin/editor/viewer")
        return self


class ProjectOwnerTransfer(BaseModel):
    username: str  # 新 owner（须为已存在用户）
