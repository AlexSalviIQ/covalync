export interface RoomSession {
  code: string;
  token: string;
  device_id: string;
  is_owner: boolean;
  locked: boolean;
  expires_at: number;
  max_expires_at?: number;
  plan?: string;
}

export type DropType = "text" | "code" | "file";

export interface RawDropItem {
  id: string;
  type: "encrypted" | "file";
  sender_id: string;
  ts: number;
  iv: string;
  ct: string;
  object_key?: string;
}

export interface DecryptedPayload {
  type: DropType;
  sender_device: string;
  content?: string;
  filename?: string;
  size_bytes?: number;
  content_type?: string;
  file_iv?: string;
}

export interface DropItem {
  id: string;
  type: DropType;
  sender_id: string;
  sender_device: string;
  ts: number;
  content?: string;
  object_key?: string;
  filename?: string;
  size_bytes?: number;
  content_type?: string;
  file_iv?: string;
  decryptError?: boolean;
}

export interface UploadUrlResponse {
  upload_url: string;
  token: string;
  object_key: string;
}

export type ServerStatus = "checking" | "online" | "waking";
export type AppView = "home" | "room" | "burned" | "expired" | "revoked" | "replaced";