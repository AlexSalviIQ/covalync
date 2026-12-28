export interface RoomSession {
  code: string;
  token: string;
  device_id: string;
  is_owner: boolean;
  locked: boolean;
  expires_at: number;
}

export type DropType = "text" | "code" | "file";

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
}

export interface UploadUrlResponse {
  upload_url: string;
  token: string;
  object_key: string;
}

export type ServerStatus = "checking" | "online" | "waking";
export type AppView = "home" | "room" | "burned" | "expired";