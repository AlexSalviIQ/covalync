import asyncio
from collections import deque
from contextlib import asynccontextmanager
import os
import re
import time
import uuid
from fastapi import Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

from app.config import ABSOLUTE_MAX_FILE_SIZE_BYTES, get_plan_limits, settings
from app.redis_store import RoomStore
from app.security import create_room_token, verify_room_token
from app.storage import SupabaseStorageProvider
from app.ws_manager import ConnectionManager

QUEUE_SWEEP_INTERVAL_SECONDS = 60
FALLBACK_SWEEP_INTERVAL_SECONDS = 3600
ORPHAN_FILE_MAX_AGE_SECONDS = 3600
WS_AUTH_TIMEOUT_SECONDS = 5
WS_MAX_DROPS_PER_WINDOW = 15
WS_WINDOW_SECONDS = 10
MAX_ENCRYPTED_CT_LENGTH = 90000

store = RoomStore(settings.upstash_redis_rest_url, settings.upstash_redis_rest_token)
storage = SupabaseStorageProvider(
    settings.supabase_url,
    settings.supabase_service_role_key,
    settings.supabase_bucket,
)
manager = ConnectionManager()
bearer_scheme = HTTPBearer(auto_error=False)


async def process_due_cleanups() -> None:
    now = int(time.time())
    due_codes = await store.get_due_cleanup_codes(now)
    for code in due_codes:
        room = await store.get_room(code)
        if room is None:
            await asyncio.to_thread(storage.delete_room_files, code)
            await store.unschedule_cleanup(code)
        else:
            await store.schedule_cleanup(code, int(room.get("expires_at", now + 900)))


async def expire_room_immediately(code: str) -> None:
    file_keys = await store.burn_room(code)
    if file_keys:
        await asyncio.to_thread(storage.delete_files, file_keys)
    await asyncio.to_thread(storage.delete_room_files, code)
    await manager.close_room(code, reason="ROOM_EXPIRED")


@asynccontextmanager
async def lifespan(app: FastAPI):
    stop_event = asyncio.Event()

    async def cleanup_loop():
        last_fallback = 0.0
        while not stop_event.is_set():
            try:
                await process_due_cleanups()
                now_mono = time.monotonic()
                if now_mono - last_fallback >= FALLBACK_SWEEP_INTERVAL_SECONDS:
                    await asyncio.to_thread(storage.cleanup_expired_files, ORPHAN_FILE_MAX_AGE_SECONDS)
                    last_fallback = now_mono
            except Exception:
                pass
            try:
                async with asyncio.timeout(QUEUE_SWEEP_INTERVAL_SECONDS):
                    await stop_event.wait()
            except TimeoutError:
                pass

    task = asyncio.create_task(cleanup_loop())
    try:
        yield
    finally:
        stop_event.set()
        await task


app = FastAPI(title="Covalync API", version="2.1.0", lifespan=lifespan)

origins = [o.strip() for o in settings.frontend_origin.split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class JoinRoomRequest(BaseModel):
    code: str = Field(..., min_length=4, max_length=4)


class LockRoomRequest(BaseModel):
    locked: bool


class UploadUrlRequest(BaseModel):
    filename: str = Field(..., min_length=1, max_length=180)
    size_bytes: int = Field(..., gt=0, le=ABSOLUTE_MAX_FILE_SIZE_BYTES)
    content_type: str = "application/octet-stream"


class BatchUploadUrlsRequest(BaseModel):
    files: list[UploadUrlRequest] = Field(..., min_length=1, max_length=10)


def _extract_ip(headers, fallback_host: str | None) -> str:
    if settings.trust_proxy:
        for header_name in ("cf-connecting-ip", "true-client-ip"):
            val = headers.get(header_name)
            if val:
                return val.strip()
        forwarded = headers.get("x-forwarded-for")
        if forwarded:
            parts = [p.strip() for p in forwarded.split(",") if p.strip()]
            if parts:
                return parts[-1]
    return fallback_host or "unknown"


def get_client_ip(request: Request) -> str:
    return _extract_ip(request.headers, request.client.host if request.client else None)


def get_ws_client_ip(websocket: WebSocket) -> str:
    return _extract_ip(websocket.headers, websocket.client.host if websocket.client else None)


def require_room_token(
    code: str,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
) -> dict:
    if not credentials or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Missing room token")
    payload = verify_room_token(settings.app_secret, credentials.credentials, code)
    if not payload:
        raise HTTPException(status_code=401, detail="Invalid or expired room token")
    return payload


async def get_authorized_room(code: str, payload: dict) -> dict:
    room = await store.get_room(code)
    if not room:
        raise HTTPException(status_code=404, detail="Room expired")
    if int(payload.get("ver", 1)) != int(room.get("token_version", 1)):
        raise HTTPException(status_code=401, detail="Session access was revoked")
    return room


def sanitize_filename(filename: str) -> str:
    base = os.path.basename(filename)
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "_", base)
    return cleaned[:80] or "blob.enc"


async def _allocate_signed_uploads(
    code: str,
    room: dict,
    ip: str,
    files: list[UploadUrlRequest],
) -> tuple[list[dict], int]:
    limits = get_plan_limits(room.get("plan"))
    max_mb = limits.max_file_size_bytes // (1024 * 1024)
    for f in files:
        if f.size_bytes > limits.max_file_size_bytes:
            raise HTTPException(status_code=400, detail=f"File exceeds {max_mb} MB limit for this session")

    total_bytes = sum(f.size_bytes for f in files)
    count = len(files)
    new_expiry, err_status, err_detail = await store.reserve_upload_slots(
        code=code,
        meta=room,
        ip=ip,
        file_count=count,
        total_bytes=total_bytes,
    )
    if err_status is not None:
        if err_status == 404:
            await expire_room_immediately(code)
        raise HTTPException(status_code=err_status, detail=err_detail or "Upload limit reached")

    object_keys = [f"{code}/{uuid.uuid4().hex}_{sanitize_filename(f.filename)}" for f in files]
    try:
        signed_list = await asyncio.gather(
            *(asyncio.to_thread(storage.create_upload_url, key) for key in object_keys)
        )
    except Exception:
        await store.release_upload_slots(code, ip, count, total_bytes)
        raise HTTPException(status_code=502, detail="Could not prepare storage upload URLs.")

    return list(signed_list), int(new_expiry or room["expires_at"])


@app.get("/health")
async def health_check():
    return {"status": "ok"}


@app.post("/api/rooms")
async def create_room(request: Request):
    ip = get_client_ip(request)
    if await store.is_create_rate_limited(ip):
        raise HTTPException(
            status_code=429,
            detail="Too many sessions created from this network. Try again in a few minutes.",
        )

    plan = "free"
    limits = get_plan_limits(plan)
    owner_id = uuid.uuid4().hex
    room = await store.create_room(owner_id, plan=plan)
    await store.record_room_create(ip)

    token = create_room_token(
        settings.app_secret,
        room["code"],
        owner_id,
        is_owner=True,
        ttl=limits.max_lifetime_seconds,
        token_version=room["token_version"],
    )
    return {
        "code": room["code"],
        "token": token,
        "device_id": owner_id,
        "is_owner": True,
        "locked": room["locked"],
        "expires_at": room["expires_at"],
        "max_expires_at": room["max_expires_at"],
        "plan": room["plan"],
    }


@app.post("/api/rooms/join")
async def join_room(body: JoinRoomRequest, request: Request):
    ip = get_client_ip(request)
    if await store.is_rate_limited(ip):
        raise HTTPException(status_code=429, detail="Too many failed attempts. Try again in 5 minutes.")

    if not body.code.isdigit():
        await store.record_failed_join(ip)
        raise HTTPException(status_code=404, detail="Room not found")

    room = await store.get_room(body.code)
    if not room:
        await store.record_failed_join(ip)
        raise HTTPException(status_code=404, detail="Room not found")

    if room.get("locked"):
        raise HTTPException(status_code=403, detail="Room is locked by host")

    limits = get_plan_limits(room.get("plan"))
    now = int(time.time())
    max_exp = int(room.get("max_expires_at", now + limits.max_lifetime_seconds))
    remaining_lifetime = max_exp - now
    if remaining_lifetime <= 0:
        await expire_room_immediately(body.code)
        raise HTTPException(status_code=404, detail="Room expired")

    device_id = uuid.uuid4().hex
    token = create_room_token(
        settings.app_secret,
        body.code,
        device_id,
        is_owner=False,
        ttl=remaining_lifetime,
        token_version=int(room.get("token_version", 1)),
    )
    return {
        "code": body.code,
        "token": token,
        "device_id": device_id,
        "is_owner": False,
        "locked": room["locked"],
        "expires_at": room["expires_at"],
        "max_expires_at": max_exp,
        "plan": room.get("plan", "free"),
    }


@app.patch("/api/rooms/{code}/lock")
async def toggle_lock(
    code: str,
    body: LockRoomRequest,
    payload: dict = Depends(require_room_token),
):
    if not payload.get("is_owner"):
        raise HTTPException(status_code=403, detail="Only the room creator can lock or unlock")

    room = await get_authorized_room(code, payload)
    room["locked"] = body.locked
    remaining_ttl = max(1, int(room["expires_at"] - time.time()))
    new_expiry = await store.update_room(code, room, ttl=remaining_ttl)
    if new_expiry is None:
        await expire_room_immediately(code)
        raise HTTPException(status_code=404, detail="Room expired")

    await manager.broadcast(
        code,
        {"event": "ROOM_UPDATED", "locked": room["locked"], "expires_at": new_expiry},
    )
    return {"locked": room["locked"], "expires_at": new_expiry}


@app.post("/api/rooms/{code}/revoke")
async def revoke_guests(
    code: str,
    payload: dict = Depends(require_room_token),
):
    if not payload.get("is_owner"):
        raise HTTPException(status_code=403, detail="Only the room creator can revoke guest access")

    room = await get_authorized_room(code, payload)
    limits = get_plan_limits(room.get("plan"))
    now = int(time.time())
    max_exp = int(room.get("max_expires_at", now + limits.max_lifetime_seconds))
    remaining_lifetime = max_exp - now
    if remaining_lifetime <= 0:
        await expire_room_immediately(code)
        raise HTTPException(status_code=404, detail="Room expired")

    room["token_version"] = int(room.get("token_version", 1)) + 1
    room["locked"] = True
    remaining_ttl = max(1, int(room["expires_at"] - now))
    new_expiry = await store.update_room(code, room, ttl=remaining_ttl)
    if new_expiry is None:
        await expire_room_immediately(code)
        raise HTTPException(status_code=404, detail="Room expired")

    remaining_devices = await manager.kick_guests(code)
    await manager.broadcast(code, {"event": "PRESENCE", "device_count": remaining_devices})
    await manager.broadcast(code, {"event": "ROOM_UPDATED", "locked": True, "expires_at": new_expiry})

    fresh_token = create_room_token(
        settings.app_secret,
        code,
        payload["device_id"],
        is_owner=True,
        ttl=remaining_lifetime,
        token_version=room["token_version"],
    )
    return {
        "token": fresh_token,
        "locked": True,
        "expires_at": new_expiry,
        "device_count": remaining_devices,
    }


@app.post("/api/rooms/{code}/extend")
async def extend_room(
    code: str,
    payload: dict = Depends(require_room_token),
):
    room = await get_authorized_room(code, payload)
    limits = get_plan_limits(room.get("plan"))
    now = int(time.time())
    max_exp = int(room.get("max_expires_at", room.get("created_at", now) + limits.max_lifetime_seconds))
    if max_exp - now <= 0:
        await expire_room_immediately(code)
        raise HTTPException(status_code=404, detail="Room expired")

    if room.get("expires_at", now) >= max_exp or max_exp - now <= 5:
        raise HTTPException(status_code=400, detail="Maximum 1-hour lifetime reached for this room.")

    new_expiry = await store.update_room(code, room, ttl=limits.idle_ttl_seconds)
    if new_expiry is None:
        await expire_room_immediately(code)
        raise HTTPException(status_code=404, detail="Room expired")

    await manager.broadcast(
        code,
        {"event": "ROOM_UPDATED", "locked": room["locked"], "expires_at": new_expiry},
    )
    return {"expires_at": new_expiry}


@app.post("/api/rooms/{code}/upload-url")
async def request_upload_url(
    code: str,
    body: UploadUrlRequest,
    request: Request,
    payload: dict = Depends(require_room_token),
):
    room = await get_authorized_room(code, payload)
    signed_list, _ = await _allocate_signed_uploads(code, room, get_client_ip(request), [body])
    return signed_list[0]


@app.post("/api/rooms/{code}/upload-urls")
async def request_batch_upload_urls(
    code: str,
    body: BatchUploadUrlsRequest,
    request: Request,
    payload: dict = Depends(require_room_token),
):
    room = await get_authorized_room(code, payload)
    signed_list, new_expiry = await _allocate_signed_uploads(
        code, room, get_client_ip(request), body.files
    )
    return {"uploads": signed_list, "expires_at": new_expiry}


@app.get("/api/rooms/{code}/download-url")
async def request_download_url(
    code: str,
    object_key: str = Query(...),
    payload: dict = Depends(require_room_token),
):
    if not object_key.startswith(f"{code}/") or ".." in object_key:
        raise HTTPException(status_code=403, detail="Forbidden object key")

    await get_authorized_room(code, payload)
    url = await asyncio.to_thread(storage.create_download_url, object_key)
    return {"download_url": url}


@app.delete("/api/rooms/{code}")
async def burn_room(
    code: str,
    payload: dict = Depends(require_room_token),
):
    await get_authorized_room(code, payload)
    file_keys = await store.burn_room(code)
    if file_keys:
        await asyncio.to_thread(storage.delete_files, file_keys)
    await asyncio.to_thread(storage.delete_room_files, code)
    await manager.close_room(code, reason="ROOM_BURNED")
    return {"burned": True}


@app.websocket("/ws/{code}")
async def room_websocket(websocket: WebSocket, code: str):
    await websocket.accept()

    try:
        auth_msg = await asyncio.wait_for(websocket.receive_json(), timeout=WS_AUTH_TIMEOUT_SECONDS)
    except Exception:
        await websocket.close(code=4001)
        return

    if not isinstance(auth_msg, dict) or auth_msg.get("action") != "auth":
        await websocket.close(code=4001)
        return

    payload = verify_room_token(settings.app_secret, str(auth_msg.get("token", "")), code)
    if not payload:
        await websocket.close(code=4001)
        return

    room = await store.get_room(code)
    if not room:
        await websocket.close(code=4004)
        return

    if int(payload.get("ver", 1)) != int(room.get("token_version", 1)):
        await websocket.close(code=4003)
        return

    limits = get_plan_limits(room.get("plan"))
    device_id = payload["device_id"]
    device_count, err = await manager.register(
        code=code,
        websocket=websocket,
        device_id=device_id,
        is_owner=bool(payload.get("is_owner")),
        ip=get_ws_client_ip(websocket),
        max_devices=limits.max_devices_per_room,
    )
    if err:
        await websocket.close(code=4008)
        return

    items = await store.get_items(code)
    await websocket.send_json(
        {
            "event": "SYNC",
            "items": items,
            "locked": room["locked"],
            "expires_at": room["expires_at"],
            "device_count": device_count,
        }
    )
    await manager.broadcast(code, {"event": "PRESENCE", "device_count": device_count})

    drop_timestamps: deque[float] = deque()

    try:
        while True:
            data = await websocket.receive_json()
            if not isinstance(data, dict):
                continue
            action = data.get("action")

            if action == "ping":
                await websocket.send_json({"event": "pong"})
                continue

            if action == "key_request":
                pub_jwk = data.get("pub_jwk")
                if isinstance(pub_jwk, dict) and pub_jwk.get("kty") == "EC":
                    await manager.relay_key_request(code, device_id, pub_jwk)
                continue

            if action == "key_response":
                target_id = str(data.get("target_id", ""))
                pub_jwk = data.get("pub_jwk")
                iv = str(data.get("iv", ""))
                wrapped_key = str(data.get("wrapped_key", ""))
                if (
                    target_id
                    and isinstance(pub_jwk, dict)
                    and pub_jwk.get("kty") == "EC"
                    and 8 <= len(iv) <= 64
                    and 16 <= len(wrapped_key) <= 256
                ):
                    await manager.send_to_device(
                        code,
                        target_id,
                        {"event": "KEY_RESPONSE", "pub_jwk": pub_jwk, "iv": iv, "wrapped_key": wrapped_key},
                    )
                continue

            if action == "drop":
                now_mono = time.monotonic()
                while drop_timestamps and now_mono - drop_timestamps[0] > WS_WINDOW_SECONDS:
                    drop_timestamps.popleft()
                if len(drop_timestamps) >= WS_MAX_DROPS_PER_WINDOW:
                    await websocket.send_json({"event": "RATE_LIMITED", "detail": "Slow down — too many drops."})
                    continue
                drop_timestamps.append(now_mono)

                active_room = await store.get_room(code)
                if not active_room:
                    await expire_room_immediately(code)
                    break

                if int(payload.get("ver", 1)) != int(active_room.get("token_version", 1)):
                    await websocket.send_json({"event": "ACCESS_REVOKED"})
                    await websocket.close(code=4003)
                    break

                drop_type = data.get("type")
                if drop_type not in {"encrypted", "file"}:
                    continue

                iv = str(data.get("iv", ""))
                ct = str(data.get("ct", ""))
                if not (8 <= len(iv) <= 64) or not (1 <= len(ct) <= MAX_ENCRYPTED_CT_LENGTH):
                    continue

                item: dict = {
                    "id": uuid.uuid4().hex,
                    "type": drop_type,
                    "sender_id": device_id,
                    "ts": int(time.time()),
                    "iv": iv,
                    "ct": ct,
                }

                if drop_type == "file":
                    object_key = str(data.get("object_key", ""))
                    if not object_key.startswith(f"{code}/") or ".." in object_key:
                        continue
                    item["object_key"] = object_key

                new_expiry = await store.append_item(code, item, active_room)
                if new_expiry is None:
                    await expire_room_immediately(code)
                    break

                await manager.broadcast(
                    code,
                    {"event": "ITEM_ADDED", "item": item, "expires_at": new_expiry},
                )
    except WebSocketDisconnect:
        pass
    finally:
        remaining = manager.disconnect(code, device_id, websocket)
        if remaining > 0:
            await manager.broadcast(code, {"event": "PRESENCE", "device_count": remaining})