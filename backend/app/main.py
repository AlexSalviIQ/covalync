import asyncio
import os
import re
import time
import uuid
from fastapi import Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

from app.config import settings
from app.redis_store import MAX_FILES_PER_ROOM, ROOM_TTL_SECONDS, RoomStore
from app.security import create_room_token, verify_room_token
from app.storage import SupabaseStorageProvider
from app.ws_manager import ConnectionManager

MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024

app = FastAPI(title="Covalync API", version="1.0.0")

origins = [o.strip() for o in settings.frontend_origin.split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

store = RoomStore(settings.upstash_redis_rest_url, settings.upstash_redis_rest_token)
storage = SupabaseStorageProvider(
    settings.supabase_url,
    settings.supabase_service_role_key,
    settings.supabase_bucket,
)
manager = ConnectionManager()
bearer_scheme = HTTPBearer(auto_error=False)


class JoinRoomRequest(BaseModel):
    code: str = Field(..., min_length=4, max_length=4)


class LockRoomRequest(BaseModel):
    locked: bool


class UploadUrlRequest(BaseModel):
    filename: str = Field(..., min_length=1, max_length=180)
    size_bytes: int = Field(..., gt=0, le=MAX_FILE_SIZE_BYTES)
    content_type: str = "application/octet-stream"


def get_client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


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


def sanitize_filename(filename: str) -> str:
    base = os.path.basename(filename)
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "_", base)
    return cleaned[:80] or "file"


@app.get("/health")
async def health_check():
    return {"status": "ok"}


@app.post("/api/rooms")
async def create_room():
    owner_id = uuid.uuid4().hex
    room = await store.create_room(owner_id)
    token = create_room_token(settings.app_secret, room["code"], owner_id, is_owner=True)
    return {
        "code": room["code"],
        "token": token,
        "device_id": owner_id,
        "is_owner": True,
        "locked": room["locked"],
        "expires_at": room["expires_at"],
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

    device_id = uuid.uuid4().hex
    token = create_room_token(settings.app_secret, body.code, device_id, is_owner=False)
    return {
        "code": body.code,
        "token": token,
        "device_id": device_id,
        "is_owner": False,
        "locked": room["locked"],
        "expires_at": room["expires_at"],
    }


@app.patch("/api/rooms/{code}/lock")
async def toggle_lock(
    code: str,
    body: LockRoomRequest,
    payload: dict = Depends(require_room_token),
):
    if not payload.get("is_owner"):
        raise HTTPException(status_code=403, detail="Only the room creator can lock or unlock")

    room = await store.get_room(code)
    if not room:
        raise HTTPException(status_code=404, detail="Room expired")

    room["locked"] = body.locked
    remaining_ttl = max(60, int(room["expires_at"] - time.time()))
    await store.update_room(code, room, ttl=remaining_ttl)
    await manager.broadcast(
        code,
        {"event": "ROOM_UPDATED", "locked": room["locked"], "expires_at": room["expires_at"]},
    )
    return {"locked": room["locked"], "expires_at": room["expires_at"]}


@app.post("/api/rooms/{code}/extend")
async def extend_room(
    code: str,
    payload: dict = Depends(require_room_token),
):
    room = await store.get_room(code)
    if not room:
        raise HTTPException(status_code=404, detail="Room expired")

    await store.update_room(code, room, ttl=ROOM_TTL_SECONDS)
    await manager.broadcast(
        code,
        {"event": "ROOM_UPDATED", "locked": room["locked"], "expires_at": room["expires_at"]},
    )
    return {"expires_at": room["expires_at"]}


@app.post("/api/rooms/{code}/upload-url")
async def request_upload_url(
    code: str,
    body: UploadUrlRequest,
    payload: dict = Depends(require_room_token),
):
    room = await store.get_room(code)
    if not room:
        raise HTTPException(status_code=404, detail="Room expired")

    if room.get("file_count", 0) >= MAX_FILES_PER_ROOM:
        raise HTTPException(status_code=400, detail="File limit reached for this session")

    safe_name = sanitize_filename(body.filename)
    object_key = f"{code}/{uuid.uuid4().hex}_{safe_name}"
    signed = await asyncio.to_thread(storage.create_upload_url, object_key)

    room["file_count"] = room.get("file_count", 0) + 1
    await store.update_room(code, room, ttl=ROOM_TTL_SECONDS)
    return signed


@app.get("/api/rooms/{code}/download-url")
async def request_download_url(
    code: str,
    object_key: str = Query(...),
    payload: dict = Depends(require_room_token),
):
    if not object_key.startswith(f"{code}/") or ".." in object_key:
        raise HTTPException(status_code=403, detail="Forbidden object key")

    room = await store.get_room(code)
    if not room:
        raise HTTPException(status_code=404, detail="Room expired")

    url = await asyncio.to_thread(storage.create_download_url, object_key)
    return {"download_url": url}


@app.delete("/api/rooms/{code}")
async def burn_room(
    code: str,
    payload: dict = Depends(require_room_token),
):
    file_keys = await store.burn_room(code)
    if file_keys:
        await asyncio.to_thread(storage.delete_files, file_keys)
    await manager.close_room(code, reason="ROOM_BURNED")
    return {"burned": True}


@app.websocket("/ws/{code}")
async def room_websocket(websocket: WebSocket, code: str, token: str = Query(...)):
    payload = verify_room_token(settings.app_secret, token, code)
    if not payload:
        await websocket.close(code=4001)
        return

    room = await store.get_room(code)
    if not room:
        await websocket.close(code=4004)
        return

    device_count = await manager.connect(code, websocket)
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

    try:
        while True:
            data = await websocket.receive_json()
            action = data.get("action")

            if action == "ping":
                await websocket.send_json({"event": "pong"})
                continue

            if action == "drop":
                active_room = await store.get_room(code)
                if not active_room:
                    await websocket.send_json({"event": "ROOM_EXPIRED"})
                    await websocket.close(code=1000)
                    break

                drop_type = data.get("type")
                if drop_type not in {"text", "code", "file"}:
                    continue

                item = {
                    "id": uuid.uuid4().hex,
                    "type": drop_type,
                    "sender_id": payload["device_id"],
                    "sender_device": data.get("sender_device", "Device")[:20],
                    "ts": int(time.time()),
                }

                if drop_type in {"text", "code"}:
                    content = str(data.get("content", "")).strip()
                    if not content or len(content) > 50000:
                        continue
                    item["content"] = content
                else:
                    object_key = str(data.get("object_key", ""))
                    if not object_key.startswith(f"{code}/") or ".." in object_key:
                        continue
                    item["object_key"] = object_key
                    item["filename"] = sanitize_filename(str(data.get("filename", "file")))
                    item["size_bytes"] = int(data.get("size_bytes", 0))
                    item["content_type"] = str(data.get("content_type", "application/octet-stream"))[:100]

                await store.append_item(code, item)
                new_expiry = int(time.time()) + ROOM_TTL_SECONDS
                await manager.broadcast(
                    code,
                    {"event": "ITEM_ADDED", "item": item, "expires_at": new_expiry},
                )
    except WebSocketDisconnect:
        remaining = manager.disconnect(code, websocket)
        if remaining > 0:
            await manager.broadcast(code, {"event": "PRESENCE", "device_count": remaining})