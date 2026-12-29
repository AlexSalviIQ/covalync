import base64
import hashlib
import hmac
import json
import time


def _b64_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + padding)


def create_room_token(
    secret: str,
    code: str,
    device_id: str,
    is_owner: bool,
    ttl: int = 3600,
    token_version: int = 1,
) -> str:
    payload = {
        "code": code,
        "device_id": device_id,
        "is_owner": is_owner,
        "ver": token_version,
        "exp": int(time.time()) + ttl,
    }
    encoded = _b64_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(secret.encode("utf-8"), encoded.encode("ascii"), hashlib.sha256).digest()
    return f"{encoded}.{_b64_encode(sig)}"


def verify_room_token(secret: str, token: str, expected_code: str) -> dict | None:
    try:
        encoded, sig_b64 = token.split(".", 1)
    except ValueError:
        return None

    expected_sig = hmac.new(
        secret.encode("utf-8"),
        encoded.encode("ascii"),
        hashlib.sha256,
    ).digest()

    try:
        provided_sig = _b64_decode(sig_b64)
    except Exception:
        return None

    if not hmac.compare_digest(expected_sig, provided_sig):
        return None

    try:
        payload = json.loads(_b64_decode(encoded).decode("utf-8"))
    except Exception:
        return None

    if payload.get("code") != expected_code:
        return None
    if int(payload.get("exp", 0)) < int(time.time()):
        return None

    return payload