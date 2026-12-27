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
    ttl: int = 7200,
) -> str:
    payload = {
        "code": code,
        "device_id": device_id,
        "is_owner": is_owner,
        "exp": int(time.time()) + ttl,
    }
    encoded_payload = _b64_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signature = hmac.new(
        secret.encode("utf-8"),
        encoded_payload.encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return f"{encoded_payload}.{_b64_encode(signature)}"


def verify_room_token(secret: str, token: str, expected_code: str) -> dict | None:
    try:
        encoded_payload, encoded_sig = token.split(".", 1)
        expected_sig = _b64_encode(
            hmac.new(
                secret.encode("utf-8"),
                encoded_payload.encode("utf-8"),
                hashlib.sha256,
            ).digest()
        )
        if not hmac.compare_digest(encoded_sig, expected_sig):
            return None
        payload = json.loads(_b64_decode(encoded_payload).decode("utf-8"))
        if payload.get("code") != expected_code:
            return None
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        return payload
    except Exception:
        return None