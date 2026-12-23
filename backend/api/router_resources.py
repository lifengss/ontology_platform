"""资源下载中心：把可分享的资源（如用户侧 Skill 包）对外提供下载，供下载后导入外部 AI 平台。

Admin-only 上传端点（2026-12-23 新增）：
- POST /api/resources        上传一个新资源（multipart：file + name/description/usage/id）。仅管理员。
"""
from __future__ import annotations

import io
import json
import re
import zipfile
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from starlette.responses import JSONResponse

from core.responses import ApiError, fail, success
from logging_setup import get_logger

logger = get_logger("router_resources")

router = APIRouter(tags=["resources"])

_RESOURCES_DIR = Path(__file__).resolve().parent.parent / "resources"

# 上传文件大小上限：20 MB（资源多为 Skill zip，远小于此；防误传大文件占用磁盘/IO）
MAX_UPLOAD_BYTES = 20 * 1024 * 1024

# 处理进度处初始化，仅供上传写盘时校验 zip 用


def _manifest_path() -> Path:
    return _RESOURCES_DIR / "manifest.json"


def _manifest() -> dict:
    path = _manifest_path()
    if not path.exists():
        return {"version": "1.0.0", "resources": []}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"version": "1.0.0", "resources": []}


def _write_manifest(m: dict) -> None:
    _manifest_path().write_text(
        json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def _valid_id(v: str) -> bool:
    # 仅小写字母/数字/短横线/下划线（与现有 id 风格一致，防路径穿越）
    return bool(re.fullmatch(r"[a-z0-9_-]{1,64}", v or ""))


def _build_item(entry: dict) -> dict:
    return {
        "id": entry.get("id"),
        "name": entry.get("name"),
        "type": entry.get("type", "resource"),
        "size": entry.get("size", 0),
        "updated": entry.get("updated", ""),
        "description": entry.get("description", ""),
        "usage": entry.get("usage", ""),
        "download_url": f"/api/resources/{entry.get('id')}/download",
    }


def _require_admin(request: Request) -> dict:
    user = getattr(request.state, "auth_user", None)
    if user is None or user.get("role") != "admin":
        raise ApiError("FORBIDDEN", "仅管理员可上传资源", http_status=403)
    return user


@router.get("/api/resources")
def list_resources():
    """返回可下载的资源清单。资源为公开分享物（不含平台敏感数据），无需登录。"""
    manifest = _manifest()
    items = [_build_item(e) for e in manifest.get("resources", []) if e.get("id")]
    return success({"items": items, "version": manifest.get("version", "1.0.0")})


@router.get("/api/resources/{resource_id}/download")
def download_resource(resource_id: str):
    """下载指定资源 zip 包（Content-Disposition: attachment）。"""
    manifest = _manifest()
    entry = next((e for e in manifest.get("resources", []) if e.get("id") == resource_id), None)
    if not entry:
        raise HTTPException(status_code=404, detail="资源不存在")
    file_path = (_RESOURCES_DIR / entry["file"]).resolve()
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(status_code=404, detail="资源文件缺失")
    return FileResponse(
        file_path,
        media_type="application/zip",
        filename=entry["file"],
    )


@router.post("/api/resources")
async def upload_resource(
    request: Request,
    file: UploadFile,
    name: str = Form(""),
    id: str = Form(""),
    type: str = Form("resource"),
    description: str = Form(""),
    usage: str = Form(""),
):
    """上传一个新资源（管理员）。multipart 字段：file(必填 zip) + name/description/usage/id/type。
    - 校验：zip 头、id 合法性、资源 id/file 唯一性；
    - 成功后自动写盘 backend/resources/<id>.zip 并更新 manifest.json（保留其它资源不动）。
    """
    _require_admin(request)
    manifest = _manifest()
    resources = manifest.get("resources", [])

    file_id = (id or "").strip()
    if not file_id:
        # 未显式给 id：从文件名推导（去扩展名 → 归一化为合法 id）
        stem = Path(file.filename or "").stem
        file_id = re.sub(r"[^a-z0-9_-]+", "-", stem.lower()).strip("-")
    if not _valid_id(file_id):
        raise ApiError("INVALID_RESOURCE_ID", "资源 id 只能含小写字母/数字/短横线/下划线（1-64 位）", http_status=422)

    if not (name or "").strip():
        raise ApiError("MISSING_RESOURCE_NAME", "资源名称（name）必填", http_status=422)

    # 唯一性：id 或文件名均不可与现有资源冲突
    if any(e.get("id") == file_id for e in resources):
        raise ApiError("RESOURCE_EXISTS", f"资源 id 已存在：{file_id}", http_status=422)

    data = await file.read()
    if len(data) > MAX_UPLOAD_BYTES:
        raise ApiError("RESOURCE_TOO_LARGE", "资源文件超过 20MB 上限", http_status=422)
    if len(data) == 0:
        raise ApiError("EMPTY_RESOURCE", "资源文件为空", http_status=422)
    if data[:2] != b"PK":
        raise ApiError("NOT_ZIP", "仅支持 zip 格式资源（文件头非 PK）", http_status=422)
    try:
        zipfile.ZipFile(io.BytesIO(data)).testzip()
    except zipfile.BadZipFile:
        raise ApiError("BAD_ZIP", "zip 文件已损坏，无法解包", http_status=422)

    file_name = f"{file_id}.zip"
    dest = (_RESOURCES_DIR / file_name).resolve()
    # 防路径穿越（file_name 已由 _valid_id 约束，双保险）
    if not str(dest).startswith(str(_RESOURCES_DIR.resolve())):
        raise ApiError("INVALID_RESOURCE_ID", "资源文件名非法", http_status=422)
    if dest.exists():
        raise ApiError("RESOURCE_EXISTS", f"资源文件已存在：{file_name}", http_status=422)

    dest.write_bytes(data)

    entry = {
        "id": file_id,
        "name": (name or "").strip(),
        "file": file_name,
        "type": (type or "resource").strip(),
        "size": len(data),
        "updated": datetime.now().strftime("%Y-%m-%d"),
        "description": (description or "").strip(),
        "usage": (usage or "").strip(),
    }
    resources.append(entry)
    manifest["resources"] = resources
    _write_manifest(manifest)
    logger.info("RESOURCE_UPLOAD id=%s name=%s size=%d operator=%s",
                file_id, entry["name"], len(data), request.state.auth_user.get("username"))

    return success({"item": _build_item(entry)}, http_status=201)
