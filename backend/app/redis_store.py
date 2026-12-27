import json
import secrets
import time
from upstash_redis.asyncio import Redis

ROOM_TTL_SECONDS = 900
MAX_ITEMS_PER_ROOM = 30
MAX_FILES_PER_ROOM = 10
MAX_FAILED_JOINS = 5
RATE_LIMIT_WINDOW_SECONDS = 300


class RoomStore:
    def __init__(self, url: str, token: str):
        self.redis = Redis(url=url, token=token)

    def _meta_key(self, code: str) -> str:
        return f"room:{code}:meta"

    def _items_key(self, code: str) -> str:
        return f"room:{code}:items"

    def _rate_key(self, ip: str) -> str:
        return f"rl:join:{ip}"

    async def create_room(self, owner_id: str) -> dict:
        now = int(time.time())
        meta = {
            "owner_id": owner_id,
            "locked": False,
            "file_count": 0,
            "created_at": now,
            "expires_at": now + ROOM_TTL_SECONDS,
        }
        for _ in range(25):
            code = f"{secrets.randbelow(9000) + 1000}"
            claimed = await self.redis.set(
                self._meta_key(code),
                json.dumps(meta),
                ex=ROOM_TTL_SECONDS,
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

    async def update_room(self, code: str, meta: dict, ttl: int = ROOM_TTL_SECONDS) -> None:
        meta["expires_at"] = int(time.time()) + ttl
        await self.redis.set(self._meta_key(code), json.dumps(meta), ex=ttl)
        await self.redis.expire(self._items_key(code), ttl)

    async def append_item(self, code: str, item: dict) -> list[dict]:
        key = self._items_key(code)
        await self.redis.rpush(key, json.dumps(item))
        await self.redis.ltrim(key, -MAX_ITEMS_PER_ROOM, -1)
        await self.redis.expire(key, ROOM_TTL_SECONDS)
        await self.redis.expire(self._meta_key(code), ROOM_TTL_SECONDS)
        return await self.get_items(code)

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
        count = await self.redis.get(self._rate_key(ip))
        return int(count or 0) >= MAX_FAILED_JOINS

    async def record_failed_join(self, ip: str) -> int:
        key = self._rate_key(ip)
        count = await self.redis.incr(key)
        if count == 1:
            await self.redis.expire(key, RATE_LIMIT_WINDOW_SECONDS)
        return count