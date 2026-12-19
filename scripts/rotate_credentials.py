"""V3.0 FP-C01：存量明文凭据一次性轮换工具（VA34）。

扫描 secrets/ 目录下明文落盘的凭据 JSON → Fernet 加密重写 → 幂等（重跑零变更）。
密钥派生与轮换机制复用 credential_store（_get_fernet / save_secret 口径）。

用法（平台根目录或 backend 目录执行）：
    python scripts/rotate_credentials.py [--dry-run] [--secrets-dir <path>]

退出码：0=成功（含幂等零变更）；2=加密不可用（cryptography 缺失/密钥缺失）。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def _iter_secret_files(secrets_dir: Path):
    for p in sorted(secrets_dir.glob("*.json")):
        if p.name.startswith("auth_secret") or p.parent.name == "archived":
            continue  # 密钥文件本身与归档区不参与轮换
        yield p


def main() -> int:
    ap = argparse.ArgumentParser(description="V3.0 FP-C01 存量明文凭据轮换（幂等）")
    ap.add_argument("--dry-run", action="store_true", help="只报告不写盘")
    ap.add_argument("--secrets-dir", default=None, help="覆盖 secrets 目录（默认取平台配置）")
    args = ap.parse_args()

    if args.secrets_dir:
        secrets_dir = Path(args.secrets_dir)
    else:
        import os
        os.chdir(BACKEND_DIR)
        from config import get_settings
        secrets_dir = Path(get_settings().secrets_dir)
    if not secrets_dir.exists():
        print(f"[rotate] secrets 目录不存在：{secrets_dir}（无事可做）")
        return 0

    try:
        import os
        from credential_store import _get_fernet, _encryption_key, _secrets_dir  # noqa: F401
        fernet = _get_fernet()
        if fernet is None:
            # 密钥未配置：自举生成 .master.key（32 字节 urlsafe base64，C01 密钥派生口径）
            # 部署方后续可通过 env CREDENTIAL_MASTER_KEY 覆盖（轮换密钥须重跑本工具重加密）。
            import base64
            key = base64.urlsafe_b64encode(__import__("secrets").token_bytes(32))
            key_file = Path(_secrets_dir()) / ".master.key"
            if args.dry_run:
                print(f"[rotate][dry-run] 将生成主密钥：{key_file}")
                return 0
            key_file.write_bytes(key)
            os.chmod(key_file, 0o600)
            print(f"[rotate] 已生成主密钥 {key_file}（请妥善备份；可用 CREDENTIAL_MASTER_KEY 覆盖）")
            fernet = _get_fernet()
    except Exception as e:  # noqa: BLE001
        print(f"[rotate] 加密不可用，中止（不改动任何文件）：{e}")
        return 2
    if fernet is None:
        print("[rotate] 加密密钥不可用，中止（不改动任何文件）")
        return 2

    changed, already, failed = 0, 0, 0
    for p in _iter_secret_files(secrets_dir):
        try:
            payload = json.loads(p.read_text(encoding="utf-8"))
        except Exception as e:  # noqa: BLE001
            print(f"[rotate] 跳过不可解析文件 {p.name}: {e}")
            failed += 1
            continue
        if not isinstance(payload, dict):
            continue
        value = payload.get("value")
        if not isinstance(value, str) or not value:
            continue
        if payload.get("encrypted"):
            already += 1
            continue
        if args.dry_run:
            print(f"[rotate][dry-run] 将加密：{p.name}")
            changed += 1
            continue
        try:
            payload["value"] = fernet.encrypt(value.encode("utf-8")).decode("utf-8")
            payload["encrypted"] = True
            payload["rotated_at"] = __import__("time").strftime(
                "%Y-%m-%dT%H:%M:%SZ", __import__("time").gmtime())
            p.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"[rotate] 已加密：{p.name}")
            changed += 1
        except Exception as e:  # noqa: BLE001
            print(f"[rotate] 加密失败 {p.name}: {e}")
            failed += 1
    print(f"[rotate] 完成：加密 {changed}，已加密跳过 {already}，失败 {failed}"
          + ("（dry-run 未写盘）" if args.dry_run else ""))
    return 0 if failed == 0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
