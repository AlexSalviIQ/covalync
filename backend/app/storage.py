from abc import ABC, abstractmethod
from datetime import datetime, timedelta, timezone
from supabase import create_client, Client


class StorageProvider(ABC):
    @abstractmethod
    def create_upload_url(self, object_key: str) -> dict:
        pass

    @abstractmethod
    def create_download_url(self, object_key: str, expires_in: int = 300) -> str:
        pass

    @abstractmethod
    def delete_files(self, object_keys: list[str]) -> None:
        pass

    @abstractmethod
    def delete_room_files(self, code: str) -> int:
        pass

    @abstractmethod
    def cleanup_expired_files(self, max_age_seconds: int = 3600) -> int:
        pass


class SupabaseStorageProvider(StorageProvider):
    def __init__(self, url: str, service_role_key: str, bucket: str):
        self.client: Client = create_client(url, service_role_key)
        self.bucket = bucket

    def create_upload_url(self, object_key: str) -> dict:
        res = self.client.storage.from_(self.bucket).create_signed_upload_url(object_key)
        return {
            "upload_url": res.get("signed_url") or res.get("signedUrl"),
            "token": res.get("token"),
            "object_key": object_key,
        }

    def create_download_url(self, object_key: str, expires_in: int = 300) -> str:
        res = self.client.storage.from_(self.bucket).create_signed_url(
            object_key,
            expires_in,
            {"download": True},
        )
        return res.get("signedURL") or res.get("signed_url")

    def delete_files(self, object_keys: list[str]) -> None:
        if not object_keys:
            return
        self.client.storage.from_(self.bucket).remove(object_keys)

    def delete_room_files(self, code: str) -> int:
        bucket = self.client.storage.from_(self.bucket)
        entries = bucket.list(code, {"limit": 1000}) or []
        keys = [
            f"{code}/{entry['name']}"
            for entry in entries
            if entry.get("name") and entry.get("id")
        ]
        for i in range(0, len(keys), 100):
            self.delete_files(keys[i : i + 100])
        return len(keys)

    def _is_expired(self, raw_timestamp: str | None, cutoff: datetime) -> bool:
        if not raw_timestamp:
            return False
        try:
            created = datetime.fromisoformat(raw_timestamp.replace("Z", "+00:00"))
            return created < cutoff
        except ValueError:
            return False

    def cleanup_expired_files(self, max_age_seconds: int = 3600) -> int:
        cutoff = datetime.now(timezone.utc) - timedelta(seconds=max_age_seconds)
        bucket = self.client.storage.from_(self.bucket)
        root_entries = bucket.list(options={"limit": 1000}) or []
        stale_keys: list[str] = []

        for entry in root_entries:
            name = entry.get("name")
            if not name:
                continue
            if entry.get("id"):
                if self._is_expired(entry.get("created_at") or entry.get("updated_at"), cutoff):
                    stale_keys.append(name)
            else:
                children = bucket.list(name, {"limit": 1000}) or []
                for child in children:
                    child_name = child.get("name")
                    if not child_name or not child.get("id"):
                        continue
                    if self._is_expired(child.get("created_at") or child.get("updated_at"), cutoff):
                        stale_keys.append(f"{name}/{child_name}")

        for i in range(0, len(stale_keys), 100):
            self.delete_files(stale_keys[i : i + 100])

        return len(stale_keys)