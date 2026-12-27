from abc import ABC, abstractmethod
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