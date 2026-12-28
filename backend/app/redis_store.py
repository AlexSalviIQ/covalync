import json
import secrets
import time
from upstash_redis.asyncio import Redis

from app.config import get_plan_limits

MAX_FAILED_JOINS = 5
JOIN_RATE_LIMIT_WINDOW_SECONDS = 300
MAX_ROOM_CREATES = 5
CREATE_RATE_LIMIT_WINDOW_SECONDS = 600


class RoomStore:
    def __init__(self, url: str, token: str):
        self.redis = Redis(url=url, token=token)

    def _meta_key(self, code: str) -> str:
        return f"room:{code}:meta"

    def _items_key(self, code: str) -> str:
        return f"room:{code}:items"

    def _join_rate_key(self, ip: str) -> str:
        return f"rl:join:{ip}"

    def _create_rate_key(self, ip: str) -> str:
        return f"rl:create:{ip}"

    async def create_room(self, owner_id: str, plan: str = "free") -> dict:
        limits = get_plan_limits(plan)
        now = int(time.time())
        meta = {
            "owner_id": owner_id,
            "plan": plan,
            "locked": False,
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

        await self.redis.set(self._meta_key(code), json.dumps(meta), ex=effective_ttl)
        await self.redis.expire(self._items_key(code), effective_ttl)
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
        await self.redis.rpush(key, json.dumps(item))
        await self.redis.ltrim(key, -limits.max_items_per_room, -1)
        await self.redis.expire(key, effective_ttl)
        await self.redis.set(self._meta_key(code), json.dumps(meta), ex=effective_ttl)
        return meta["expires_at"]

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
        await self.redis.delete(self._meta_key(code), self._items_key(code))
        return file_keys

    async def is_rate_limited(self, ip: str) -> bool:
        count = await self.redis.get(self._join_rate_key(ip))
        return int(count or 0) >= MAX_FAILED_JOINS

    async def record_failed_join(self, ip: str) -> int:
        key = self._join_rate_key(ip)
        count = await self.redis.incr(key)
        if count == 1:
            await self.redis.expire(key, JOIN_RATE_LIMIT_WINDOW_SECONDS)
        return count

    async def is_create_rate_limited(self, ip: str) -> bool:
        count = await self.redis.get(self._create_rate_key(ip))
        return int(count or 0) >= MAX_ROOM_CREATES

    async def record_room_create(self, ip: str) -> int:
        key = self._create_rate_key(ip)
        count = await self.redis.incr(key)
        if count == 1:
            await self.redis.expire(key, CREATE_RATE_LIMIT_WINDOW_SECONDS)
        return count