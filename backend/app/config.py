from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    app_secret: str
    frontend_origin: str = "http://localhost:3000"
    upstash_redis_rest_url: str
    upstash_redis_rest_token: str
    supabase_url: str
    supabase_service_role_key: str
    supabase_bucket: str = "covalync-files"

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")


settings = Settings()