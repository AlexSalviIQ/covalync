import asyncio
import json
import secrets
import time
from upstash_redis.asyncio import Redis

from app.config import get_plan_limits

CLEANUP_QUEUE_KEY = "cleanup:queue"
MAX_FAILED_JOINS = 5
JOIN_RATE_LIMIT_WINDOW_SECONDS = 300
MAX_ROOM_CREATES = 15
CREATE_RATE_LIMIT_WINDOW_SECONDS = 600
MAX_UPLOADS_PER_IP_PER_HOUR = 20
MAX_UPLOAD_BYTES_PER_IP_PER_HOUR = 100 * 1024 * 1024
UPLOAD_RATE_LIMIT_WINDOW_SECONDS = 3600


class RoomStore:
    def __init__(self, url: str, token: str):
        self.redis = Redis(url=url, token=token)

    def _meta_key(self, code: str) -> str:
        return f"room:{code}:meta"

    def _items_key(self, code: str) -> str:
        return f"room:{code}:items"

    def _file_count_key(self, code: str) -> str:
        return f"room:{code}:file_count"

    def _join_rate_key(self, ip: str) -> str:
        return f"rl:join:{ip}"

    def _create_rate_key(self, ip: str) -> str:
        return f"rl:create:{ip}"

    def _upload_count_key(self, ip: str) -> str:
        return f"rl:upload_count:{ip}"

    def _upload_bytes_key(self, ip: str) -> str:
        return f"rl:upload_bytes:{ip}"

    async def create_room(self, owner_id: str, plan: str = "free") -> dict:
        limits = get_plan_limits(plan)
        now = int(time.time())
        meta = {
            "owner_id": owner_id,
            "plan": plan,
            "locked": False,
            "token_version": 1,
            "file_count": 0,
            "created_at": now,
            "expires_at": now + limits.idle_ttl_seconds,
            "max_expires_at": now + limits.max_lifetime_seconds,
        }
        for _ in range(25):
            code = f"{secrets.randbelow(9000) + 1000}"
            claimed = await self.redis.set(
                self._meta_key(code),
                json.dumps(meta),
                ex=limits.idle_ttl_seconds,
                nx=True,
            )
            if claimed:
                return {"code": code, **meta}
        raise RuntimeError("Could not allocate a unique 4-digit room code")

    async def get_room(self, code: str) -> dict | None:
        raw = await self.redis.get(self._meta_key(code))
        if not raw:
            return None
        return json.loads(raw) if isinstance(raw, str) else raw

    async def update_room(self, code: str, meta: dict, ttl: int | None = None) -> int | None:
        limits = get_plan_limits(meta.get("plan"))
        now = int(time.time())
        max_exp = int(meta.get("max_expires_at", meta.get("created_at", now) + limits.max_lifetime_seconds))
        remaining_max = max_exp - now
        if remaining_max <= 0:
            return None

        requested_ttl = ttl if ttl is not None else limits.idle_ttl_seconds
        effective_ttl = max(1, min(requested_ttl, remaining_max))
        meta["expires_at"] = now + effective_ttl
        meta["max_expires_at"] = max_exp

        pipe = self.redis.pipeline()
        pipe.set(self._meta_key(code), json.dumps(meta), ex=effective_ttl)
        pipe.expire(self._items_key(code), effective_ttl)
        pipe.expire(self._file_count_key(code), effective_ttl)

        if meta.get("file_count", 0) > 0:
            await asyncio.gather(
                pipe.exec(),
                self.schedule_cleanup(code, meta["expires_at"]),
            )
        else:
            await pipe.exec()

        return meta["expires_at"]

    async def append_item(self, code: str, item: dict, meta: dict) -> int | None:
        limits = get_plan_limits(meta.get("plan"))
        now = int(time.time())
        max_exp = int(meta.get("max_expires_at", meta.get("created_at", now) + limits.max_lifetime_seconds))
        remaining_max = max_exp - now
        if remaining_max <= 0:
            return None

        effective_ttl = max(1, min(limits.idle_ttl_seconds, remaining_max))
        meta["expires_at"] = now + effective_ttl
        meta["max_expires_at"] = max_exp

        key = self._items_key(code)
        pipe = self.redis.pipeline()
        pipe.rpush(key, json.dumps(item))
        pipe.ltrim(key, -limits.max_items_per_room, -1)
        pipe.expire(key, effective_ttl)
        pipe.set(self._meta_key(code), json.dumps(meta), ex=effective_ttl)
        pipe.expire(self._file_count_key(code), effective_ttl)

        if meta.get("file_count", 0) > 0:
            await asyncio.gather(
                pipe.exec(),
                self.schedule_cleanup(code, meta["expires_at"]),
            )
        else:
            await pipe.exec()

        return meta["expires_at"]

    async def reserve_upload_slots(
        self,
        code: str,
        meta: dict,
        ip: str,
        file_count: int,
        total_bytes: int,
    ) -> tuple[int | None, int | None, str | None]:
        limits = get_plan_limits(meta.get("plan"))
        now = int(time.time())
        max_exp = int(meta.get("max_expires_at", meta.get("created_at", now) + limits.max_lifetime_seconds))
        remaining_max = max_exp - now
        if remaining_max <= 0:
            return None, 404, "Room expired"

        effective_ttl = max(1, min(limits.idle_ttl_seconds, remaining_max))
        fc_key = self._file_count_key(code)
        uc_key = self._upload_count_key(ip)
        ub_key = self._upload_bytes_key(ip)

        pipe = self.redis.pipeline()
        pipe.incrby(fc_key, file_count)
        pipe.expire(fc_key, effective_ttl)
        pipe.incrby(uc_key, file_count)
        pipe.expire(uc_key, UPLOAD_RATE_LIMIT_WINDOW_SECONDS, nx=True)
        pipe.incrby(ub_key, total_bytes)
        pipe.expire(ub_key, UPLOAD_RATE_LIMIT_WINDOW_SECONDS, nx=True)
        results = await pipe.exec()

        new_room_files = int(results[0] or 0)
        new_ip_files = int(results[2] or 0)
        new_ip_bytes = int(results[4] or 0)

        if new_room_files > limits.max_files_per_room:
            await self.release_upload_slots(code, ip, file_count, total_bytes)
            slots_left = max(0, limits.max_files_per_room - (new_room_files - file_count))
            if slots_left == 0:
                return None, 400, f"File limit reached for this session (max {limits.max_files_per_room})."
            return None, 400, f"Only {slots_left} file slot(s) left in this session (max {limits.max_files_per_room})."

        if (
            new_ip_files > MAX_UPLOADS_PER_IP_PER_HOUR
            or new_ip_bytes > MAX_UPLOAD_BYTES_PER_IP_PER_HOUR
        ):
            await self.release_upload_slots(code, ip, file_count, total_bytes)
            return None, 429, "Hourly upload limit reached for this network (max 20 files or 100 MB/hour)."

        meta["file_count"] = new_room_files
        meta["expires_at"] = now + effective_ttl
        meta["max_expires_at"] = max_exp

        pipe2 = self.redis.pipeline()
        pipe2.set(self._meta_key(code), json.dumps(meta), ex=effective_ttl)
        pipe2.expire(self._items_key(code), effective_ttl)
        await asyncio.gather(
            pipe2.exec(),
            self.schedule_cleanup(code, meta["expires_at"]),
        )
        return meta["expires_at"], None, None

    async def release_upload_slots(
        self,
        code: str,
        ip: str,
        file_count: int,
        total_bytes: int,
    ) -> None:
        pipe = self.redis.pipeline()
        pipe.decrby(self._file_count_key(code), file_count)
        pipe.decrby(self._upload_count_key(ip), file_count)
        pipe.decrby(self._upload_bytes_key(ip), total_bytes)
        await pipe.exec()

    async def get_items(self, code: str) -> list[dict]:
        raw_items = await self.redis.lrange(self._items_key(code), 0, -1)
        return [json.loads(i) if isinstance(i, str) else i for i in raw_items]

    async def burn_room(self, code: str) -> list[str]:
        items = await self.get_items(code)
        file_keys = [
            item["object_key"]
            for item in items
            if item.get("type") == "file" and item.get("object_key")
        ]
        await asyncio.gather(
            self.redis.delete(
                self._meta_key(code),
                self._items_key(code),
                self._file_count_key(code),
            ),
            self.unschedule_cleanup(code),
        )
        return file_keys

    async def schedule_cleanup(self, code: str, expires_at: int) -> None:
        await self.redis.execute(["ZADD", CLEANUP_QUEUE_KEY, str(int(expires_at)), code])

    async def unschedule_cleanup(self, code: str) -> None:
        await self.redis.execute(["ZREM", CLEANUP_QUEUE_KEY, code])

    async def get_due_cleanup_codes(self, now: int) -> list[str]:
        result = await self.redis.execute(["ZRANGEBYSCORE", CLEANUP_QUEUE_KEY, "-inf", str(int(now))])
        return [str(code) for code in (result or [])]

    async def is_rate_limited(self, ip: str) -> bool:
        count = await self.redis.get(self._join_rate_key(ip))
        return int(count or 0) >= MAX_FAILED_JOINS

    async def record_failed_join(self, ip: str) -> int:
        key = self._join_rate_key(ip)
        pipe = self.redis.pipeline()
        pipe.incr(key)
        pipe.expire(key, JOIN_RATE_LIMIT_WINDOW_SECONDS, nx=True)
        res = await pipe.exec()
        return int(res[0] or 0)

    async def is_create_rate_limited(self, ip: str) -> bool:
        count = await self.redis.get(self._create_rate_key(ip))
        return int(count or 0) >= MAX_ROOM_CREATES

    async def record_room_create(self, ip: str) -> int:
        key = self._create_rate_key(ip)
        pipe = self.redis.pipeline()
        pipe.incr(key)
        pipe.expire(key, CREATE_RATE_LIMIT_WINDOW_SECONDS, nx=True)
        res = await pipe.exec()
        return int(res[0] or 0)