"""V3.0 FP-B02 邮件发送（SMTP + 测试捕获桩）。

捕获桩口径（impl-B 口径注 4 / 用例 G1）：测试环境不发真实邮件——
环境变量 ONTOLOGY_EMAIL_CAPTURE 指向一个目录时，邮件以 JSONL 追加落盘
（to/subject/body/event_type/ts），供 VB04/VB05 断言"到达捕获桩"。
生产环境按 SMTP 配置真实发送（未配置时降级为日志告警，不阻断主流程）。

配置来源优先级（2026-12-19 系统邮箱 UI 配置）：
1. ONTOLOGY_EMAIL_CAPTURE（捕获桩，测试专用，最高优先级——保证单测绝不误发真实邮件）；
2. 系统配置（admin 经 UI/API 写入 <DATA_DIR>/system/smtp_config.json，密码经 credential_store 加密落盘）；
3. 进程 env ONTOLOGY_SMTP_*（部署态兜底）。
"""
from __future__ import annotations

import json
import os
import stat
import time
from pathlib import Path

from logging_setup import get_logger

logger = get_logger("notification.email")

# 系统邮箱配置（DATA_DIR 下，admin 经 UI 维护；非密名字段存 JSON，密码走 credential_store）
SMTP_CONFIG_KEY = "ONTOLOGY_SMTP_PASSWORD"
SMTP_FIELD_KEYS = ("host", "port", "tls", "user", "from")


def capture_dir() -> Path | None:
    raw = os.getenv("ONTOLOGY_EMAIL_CAPTURE", "").strip()
    return Path(raw) if raw else None


def _smtp_config_path() -> Path:
    from config import get_settings
    d = Path(get_settings().data_dir) / "system"
    return d / "smtp_config.json"


def smtp_config_path() -> Path:
    """系统邮箱配置路径（供 API/测试定位）。"""
    return _smtp_config_path()


def load_file_config() -> dict:
    """读取 UI 保存的 SMTP 非密名字段；密码由 load_smtp_password() 单独取。"""
    p = _smtp_config_path()
    if not p.exists():
        return {}
    try:
        with open(p, "r", encoding="utf-8") as f:
            data = json.load(f)
        out = {k: data.get(k) for k in SMTP_FIELD_KEYS}
        return {k: v for k, v in out.items() if v not in (None, "")}
    except Exception:  # noqa: BLE001
        logger.warning("读取系统邮箱配置失败：%s", p)
        return {}


def save_file_config(fields: dict) -> None:
    """保存非密名字段（整份覆盖，保留文件 600 权限）。"""
    p = _smtp_config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    payload = {k: fields.get(k, "") for k in SMTP_FIELD_KEYS}
    tmp = p.with_suffix(".json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp, p)
    try:
        os.chmod(p, stat.S_IRUSR | stat.S_IWUSR)
    except OSError:  # noqa: BLE001
        pass


def load_smtp_password() -> str | None:
    """系统邮箱密码：credential_store 优先（UI 保存），回退进程 env。"""
    from credential_store import load_secret
    return load_secret(SMTP_CONFIG_KEY)


def clear_smtp_password() -> None:
    from credential_store import delete_secret
    delete_secret(SMTP_CONFIG_KEY)


def smtp_configured() -> bool:
    """SMTP 是否已可用（捕获桩也算"可用"但不在此判定）。"""
    if load_file_config().get("host"):
        return True
    return bool(os.getenv("ONTOLOGY_SMTP_HOST", "").strip())


def send_email(*, to: str, subject: str, body: str, event_type: str = "") -> bool:
    """发送一封邮件。返回是否成功。

    - 捕获桩模式（ONTOLOGY_EMAIL_CAPTURE=<dir>）：追加 JSONL 到 <dir>/outbox.jsonl；
    - SMTP 模式（系统配置 > 进程 env ONTOLOGY_SMTP_*）：smtplib 真发；
    - 两者皆缺：记日志返回 False（不抛异常——邮件是旁路）。
    """
    cap = capture_dir()
    if cap:
        try:
            cap.mkdir(parents=True, exist_ok=True)
            rec = {"to": to, "subject": subject, "body": body,
                   "event_type": event_type, "ts": time.time()}
            with open(cap / "outbox.jsonl", "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            return True
        except Exception:  # noqa: BLE001
            logger.exception("邮件捕获桩写入失败 to=%s", to)
            return False
    # 系统配置（UI）优先于进程 env；单字段缺失回退 env
    fc = load_file_config()
    env = os.getenv
    host = (fc.get("host") or "").strip() or env("ONTOLOGY_SMTP_HOST", "").strip()
    if not host:
        logger.warning("SMTP 未配置且未启用捕获桩，邮件未发送 to=%s subject=%s", to, subject)
        return False
    try:
        import smtplib
        from email.mime.text import MIMEText
        from email.header import Header
        port_raw = fc.get("port")
        port = int(port_raw) if port_raw not in (None, "") else int(env("ONTOLOGY_SMTP_PORT", "25"))
        user = (fc.get("user") or "").strip() or env("ONTOLOGY_SMTP_USER", "")
        password = load_smtp_password() or ""
        sender = (fc.get("from") or "").strip() or env("ONTOLOGY_SMTP_FROM", "") \
            or user or "ontology-platform@localhost"
        tls = fc.get("tls")
        if tls in (None, ""):
            tls = env("ONTOLOGY_SMTP_TLS", "")
        tls_on = str(tls).strip().lower() in ("1", "true", "yes")
        msg = MIMEText(body, "plain", "utf-8")
        msg["Subject"] = Header(subject, "utf-8")
        msg["From"] = sender
        msg["To"] = to
        with smtplib.SMTP(host, port, timeout=15) as s:
            if tls_on:
                s.starttls()
            if user and password:
                s.login(user, password)
            s.sendmail(sender, [to], msg.as_string())
        return True
    except Exception:  # noqa: BLE001——邮件失败不阻断主流程
        logger.exception("SMTP 发送失败 to=%s subject=%s", to, subject)
        return False
