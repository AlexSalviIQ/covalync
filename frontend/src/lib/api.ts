import type { DropType, RoomSession, UploadUrlResponse } from "./types";

const API_BASE = (process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000").replace(/\/$/, "");

export function getWsUrl(code: string): string {
  const wsBase = API_BASE.replace(/^http/, "ws");
  return wsBase + "/ws/" + code;
}

async function parseError(res: Response): Promise<string> {
  try {
    const data = await res.json();
    if (typeof data?.detail === "string") return data.detail;
  } catch {}
  return "Request failed (" + res.status + ")";
}

export async function checkHealth(): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(API_BASE + "/health", { cache: "no-store", signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export async function createRoom(): Promise<RoomSession> {
  const res = await fetch(API_BASE + "/api/rooms", { method: "POST" });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

export async function joinRoom(code: string): Promise<RoomSession> {
  const res = await fetch(API_BASE + "/api/rooms/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

export async function toggleRoomLock(
  code: string,
  token: string,
  locked: boolean
): Promise<{ locked: boolean; expires_at: number }> {
  const res = await fetch(API_BASE + "/api/rooms/" + code + "/lock", {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify({ locked }),
  });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

export async function revokeGuests(
  code: string,
  token: string
): Promise<{ token: string; locked: boolean; expires_at: number; device_count: number }> {
  const res = await fetch(API_BASE + "/api/rooms/" + code + "/revoke", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
  });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

export async function extendRoom(code: string, token: string): Promise<{ expires_at: number }> {
  const res = await fetch(API_BASE + "/api/rooms/" + code + "/extend", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
  });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

export async function requestUploadUrl(
  code: string,
  token: string,
  file: { filename: string; size_bytes: number; content_type: string }
): Promise<UploadUrlResponse> {
  const res = await fetch(API_BASE + "/api/rooms/" + code + "/upload-url", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify(file),
  });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json();
}

export async function requestBatchUploadUrls(
  code: string,
  token: string,
  files: Array<{ filename: string; size_bytes: number; content_type: string }>
): Promise<UploadUrlResponse[]> {
  const res = await fetch(API_BASE + "/api/rooms/" + code + "/upload-urls", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify({ files }),
  });
  if (!res.ok) throw new Error(await parseError(res));
  const data = await res.json();
  return Array.isArray(data?.uploads) ? data.uploads : [];
}

export function uploadBlobWithProgress(
  uploadUrl: string,
  blob: Blob,
  onProgress: (percent: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl, true);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve();
      } else {
        reject(new Error("Storage upload failed (" + xhr.status + ")"));
      }
    };
    xhr.onerror = () => reject(new Error("Network error during file upload"));
    xhr.send(blob);
  });
}

export function downloadBufferWithProgress(
  downloadUrl: string,
  onProgress: (percent: number) => void
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", downloadUrl, true);
    xhr.responseType = "arraybuffer";
    xhr.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response instanceof ArrayBuffer) {
        onProgress(100);
        resolve(xhr.response);
      } else {
        reject(new Error("Download failed (" + xhr.status + ")"));
      }
    };
    xhr.onerror = () => reject(new Error("Network error during download"));
    xhr.send();
  });
}

export async function requestDownloadUrl(
  code: string,
  token: string,
  objectKey: string
): Promise<string> {
  const res = await fetch(
    API_BASE + "/api/rooms/" + code + "/download-url?object_key=" + encodeURIComponent(objectKey),
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!res.ok) throw new Error(await parseError(res));
  const data = await res.json();
  return data.download_url;
}

export async function burnRoom(code: string, token: string): Promise<void> {
  const res = await fetch(API_BASE + "/api/rooms/" + code, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + token },
  });
  if (!res.ok && res.status !== 404) throw new Error(await parseError(res));
}

export function detectDeviceLabel(): string {
  if (typeof navigator === "undefined") return "Device";
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ? "Phone" : "PC";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(2) + " MB";
}

export function formatCountdown(seconds: number): string {
  const safe = Math.max(0, seconds);
  return (
    String(Math.floor(safe / 60)).padStart(2, "0") +
    ":" +
    String(safe % 60).padStart(2, "0")
  );
}

export function detectDropType(content: string): DropType {
  const hasNewline = content.includes("\n");
  const codePattern =
    /(def |class |function |const |let |var |import |from |#include|SELECT |public static|=>|\{\s*$|\}\s*$|;\s*$)/m;
  return hasNewline && codePattern.test(content) ? "code" : "text";
}