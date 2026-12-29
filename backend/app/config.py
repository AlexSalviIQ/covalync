from dataclasses import dataclass
from pydantic_settings import BaseSettings, SettingsConfigDict


@dataclass(frozen=True)
class PlanLimits:
    idle_ttl_seconds: int
    max_lifetime_seconds: int
    max_items_per_room: int
    max_files_per_room: int
    max_file_size_bytes: int
    max_devices_per_room: int


PLAN_LIMITS: dict[str, PlanLimits] = {
    "free": PlanLimits(
        idle_ttl_seconds=900,
        max_lifetime_seconds=3600,
        max_items_per_room=30,
        max_files_per_room=10,
        max_file_size_bytes=15 * 1024 * 1024,
        max_devices_per_room=10,
    ),
    "pro": PlanLimits(
        idle_ttl_seconds=3600,
        max_lifetime_seconds=86400,
        max_items_per_room=150,
        max_files_per_room=50,
        max_file_size_bytes=100 * 1024 * 1024,
        max_devices_per_room=50,
    ),
}

ABSOLUTE_MAX_FILE_SIZE_BYTES = max(p.max_file_size_bytes for p in PLAN_LIMITS.values())


def get_plan_limits(plan: str | None) -> PlanLimits:
    return PLAN_LIMITS.get(plan or "free", PLAN_LIMITS["free"])


class Settings(BaseSettings):
    app_secret: str
    frontend_origin: str = "http://localhost:3000"
    trust_proxy: bool = False
    upstash_redis_rest_url: str
    upstash_redis_rest_token: str
    supabase_url: str
    supabase_service_role_key: str
    supabase_bucket: str = "covalync-files"

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")


settings = Settings()