"use client";

import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import {
  Check,
  Clock,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Flame,
  Loader2,
  Lock,
  Paperclip,
  QrCode,
  Send,
  ShieldCheck,
  Unlock,
  Upload,
  UserX,
  Users,
  X,
} from "lucide-react";
import {
  detectDropType,
  downloadBufferWithProgress,
  formatBytes,
  formatCountdown,
  requestBatchUploadUrls,
  requestDownloadUrl,
  uploadBlobWithProgress,
} from "@/lib/api";
import { decryptFileBytes, encryptFileBytes, encryptJson } from "@/lib/crypto";
import type { DecryptedPayload, DropItem, RoomSession } from "@/lib/types";

const AES_GCM_TAG_BYTES = 16;
const MAX_PLAIN_FILE_BYTES = 15 * 1024 * 1024 - 1024;
const MAX_FILES_PER_ROOM = 10;
const MAX_BATCH_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_CONCURRENT_UPLOADS = 3;
const MAX_PLAIN_TEXT_CHARS = 50000;

interface ActiveUpload {
  id: string;
  name: string;
  stage: "Queued" | "Encrypting" | "Uploading";
  progress: number;
}

interface ActiveDownload {
  stage: "Downloading" | "Decrypting";
  progress: number;
}

interface LiveRoomProps {
  session: RoomSession;
  roomKey: CryptoKey | null;
  exportedKey: string | null;
  fingerprint: string | null;
  origin: string;
  items: DropItem[];
  deviceCount: number;
  deviceLabel: string;
  wsConnected: boolean;
  serverNotice: string | null;
  onClearNotice: () => void;
  onSendEncryptedDrop: (payload: {
    type: "encrypted" | "file";
    iv: string;
    ct: string;
    object_key?: string;
  }) => boolean;
  onToggleLock: () => Promise<void>;
  onRevokeGuests: () => Promise<void>;
  onExtend: () => Promise<void>;
  onBurn: () => Promise<void>;
}

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

function formatTime(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isSingleUrl(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text.trim());
}

export default function LiveRoom({
  session,
  roomKey,
  exportedKey,
  fingerprint,
  origin,
  items,
  deviceCount,
  deviceLabel,
  wsConnected,
  serverNotice,
  onClearNotice,
  onSendEncryptedDrop,
  onToggleLock,
  onRevokeGuests,
  onExtend,
  onBurn,
}: LiveRoomProps) {
  const [text, setText] = useState("");
  const [forceCode, setForceCode] = useState(false);
  const [remaining, setRemaining] = useState(() =>
    Math.max(0, session.expires_at - Math.floor(Date.now() / 1000)),
  );
  const [showQr, setShowQr] = useState(false);
  const [showSecurityInfo, setShowSecurityInfo] = useState(false);
  const [confirmBurn, setConfirmBurn] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [isBurning, setIsBurning] = useState(false);
  const [isLocking, setIsLocking] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [isExtending, setIsExtending] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [uploads, setUploads] = useState<ActiveUpload[]>([]);
  const [downloads, setDownloads] = useState<Record<string, ActiveDownload>>(
    {},
  );
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const requestedImagesRef = useRef(new Set<string>());
  const localBlobUrlsRef = useRef(new Map<string, string>());
  const activeUploadCountRef = useRef(0);

  const uploadedRoomFiles = items.filter((item) => item.type === "file").length;
  const remainingFileSlots = Math.max(
    0,
    MAX_FILES_PER_ROOM - uploadedRoomFiles - uploads.length,
  );

  const joinUrl = origin
    ? origin +
      "/?join=" +
      session.code +
      (exportedKey ? "#k=" + exportedKey : "")
    : "";

  useEffect(() => {
    const tick = () =>
      setRemaining(
        Math.max(0, session.expires_at - Math.floor(Date.now() / 1000)),
      );
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [session.expires_at]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [items.length]);

  useEffect(() => {
    if (!confirmBurn) return;
    const t = setTimeout(() => setConfirmBurn(false), 3500);
    return () => clearTimeout(t);
  }, [confirmBurn]);

  useEffect(() => {
    if (!confirmRevoke) return;
    const t = setTimeout(() => setConfirmRevoke(false), 3500);
    return () => clearTimeout(t);
  }, [confirmRevoke]);

  useEffect(() => {
    const urls = localBlobUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  useEffect(() => {
    if (!roomKey) return;
    const requested = requestedImagesRef.current;
    const blobMap = localBlobUrlsRef.current;

    items.forEach((item) => {
      if (
        item.type === "file" &&
        item.object_key &&
        item.file_iv &&
        item.content_type?.startsWith("image/") &&
        !requested.has(item.object_key)
      ) {
        const key = item.object_key;
        const fileIv = item.file_iv;
        const mime = item.content_type;
        requested.add(key);
        if (blobMap.has(key)) return;

        requestDownloadUrl(session.code, session.token, key)
          .then((signedUrl) => fetch(signedUrl))
          .then((res) => {
            if (!res.ok) throw new Error("Fetch failed");
            return res.arrayBuffer();
          })
          .then((buf) => decryptFileBytes(roomKey, buf, fileIv, mime))
          .then((plainBlob) => {
            const url = URL.createObjectURL(plainBlob);
            localBlobUrlsRef.current.set(key, url);
            setImageUrls((prev) => ({ ...prev, [key]: url }));
          })
          .catch(() => {
            requestedImagesRef.current.delete(key);
          });
      }
    });
  }, [items, roomKey, session.code, session.token]);

  function clearLocalBlob(key: string, url: string) {
    URL.revokeObjectURL(url);
    localBlobUrlsRef.current.delete(key);
    requestedImagesRef.current.delete(key);
    setImageUrls((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function updateUploadRow(
    id: string,
    patch: Partial<Pick<ActiveUpload, "stage" | "progress">>,
  ) {
    setUploads((prev) =>
      prev.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  }

  function removeUploadRows(ids: Set<string>) {
    setUploads((prev) => prev.filter((row) => !ids.has(row.id)));
  }

  async function copyText(id: string, value: string) {
    await navigator.clipboard.writeText(value);
    setCopiedId(id);
    setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1600);
  }

  async function copyRoomCode() {
    await navigator.clipboard.writeText(session.code);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 1600);
  }

  async function handleSendText() {
    const cleaned = text.trim();
    if (!cleaned || !roomKey || isSending) return;
    if (cleaned.length > MAX_PLAIN_TEXT_CHARS) {
      setError(
        "Message exceeds " +
          MAX_PLAIN_TEXT_CHARS.toLocaleString() +
          " characters.",
      );
      return;
    }
    setError(null);
    setIsSending(true);
    try {
      const payload: DecryptedPayload = {
        type: forceCode ? "code" : detectDropType(cleaned),
        sender_device: deviceLabel,
        content: cleaned,
      };
      const { iv, ct } = await encryptJson(roomKey, payload);
      const ok = onSendEncryptedDrop({ type: "encrypted", iv, ct });
      if (!ok) {
        setError("Connection lost. Wait for reconnection and retry.");
        return;
      }
      setText("");
    } catch {
      setError("Encryption failed.");
    } finally {
      setIsSending(false);
    }
  }

  async function handleFilesUpload(rawFiles: File[]) {
    if (!rawFiles.length) return;
    if (!roomKey) {
      setError("Waiting for room encryption key before sending files.");
      return;
    }
    setError(null);

    const slotsAvailable =
      MAX_FILES_PER_ROOM - uploadedRoomFiles - activeUploadCountRef.current;
    if (slotsAvailable <= 0) {
      setError("File limit reached for this session (max 10 files).");
      return;
    }
    if (rawFiles.length > slotsAvailable) {
      setError(
        "You selected " +
          rawFiles.length +
          " files, but only " +
          slotsAvailable +
          " slot(s) remain in this session (max 10).",
      );
      return;
    }

    let totalEncryptedBytes = 0;
    for (const file of rawFiles) {
      if (file.size <= 0) {
        setError(file.name + " is empty and cannot be uploaded.");
        return;
      }
      if (file.size > MAX_PLAIN_FILE_BYTES) {
        setError(file.name + " exceeds the 15 MB per-file limit.");
        return;
      }
      totalEncryptedBytes += file.size + AES_GCM_TAG_BYTES;
    }

    if (totalEncryptedBytes > MAX_BATCH_TOTAL_BYTES) {
      setError("Total batch size exceeds the 100 MB hourly network limit.");
      return;
    }

    const batchIdPrefix =
      Date.now() + "-" + Math.random().toString(36).slice(2, 7);
    const entries = rawFiles.map((file, idx) => ({
      id: batchIdPrefix + "-" + idx,
      file,
      idx,
    }));
    const entryIdSet = new Set(entries.map((e) => e.id));

    activeUploadCountRef.current += entries.length;
    setUploads((prev) => [
      ...prev,
      ...entries.map((e) => ({
        id: e.id,
        name: e.file.name,
        stage: "Queued" as const,
        progress: 0,
      })),
    ]);

    const batchMeta = entries.map((e) => ({
      filename: "blob.enc",
      size_bytes: e.file.size + AES_GCM_TAG_BYTES,
      content_type: "application/octet-stream",
    }));

    const signedBatchPromise = requestBatchUploadUrls(
      session.code,
      session.token,
      batchMeta,
    );
    signedBatchPromise.catch(() => {});

    let cursor = 0;
    const errors: string[] = [];

    async function worker() {
      while (cursor < entries.length) {
        const entry = entries[cursor];
        cursor += 1;
        const { file, id, idx } = entry;
        const contentType = file.type || "application/octet-stream";
        let localUrl: string | null = null;
        let uploadedKey: string | null = null;

        try {
          updateUploadRow(id, { stage: "Encrypting", progress: 0 });
          const [encrypted, signedList] = await Promise.all([
            encryptFileBytes(roomKey as CryptoKey, file),
            signedBatchPromise,
          ]);
          const signed = signedList[idx];
          if (!signed) {
            throw new Error("Missing upload URL for " + file.name);
          }
          uploadedKey = signed.object_key;
          updateUploadRow(id, { stage: "Uploading", progress: 0 });

          await uploadBlobWithProgress(
            signed.upload_url,
            encrypted.encryptedBlob,
            (progress) => updateUploadRow(id, { stage: "Uploading", progress }),
          );

          if (contentType.startsWith("image/")) {
            const previewUrl = URL.createObjectURL(file);
            localUrl = previewUrl;
            localBlobUrlsRef.current.set(signed.object_key, previewUrl);
            requestedImagesRef.current.add(signed.object_key);
            setImageUrls((prev) => ({
              ...prev,
              [signed.object_key]: previewUrl,
            }));
          }

          const metaPayload: DecryptedPayload = {
            type: "file",
            sender_device: deviceLabel,
            filename: file.name,
            size_bytes: file.size,
            content_type: contentType,
            file_iv: encrypted.fileIv,
          };
          const { iv, ct } = await encryptJson(
            roomKey as CryptoKey,
            metaPayload,
          );
          const ok = onSendEncryptedDrop({
            type: "file",
            iv,
            ct,
            object_key: signed.object_key,
          });
          if (!ok) {
            if (localUrl && uploadedKey) clearLocalBlob(uploadedKey, localUrl);
            errors.push(file.name + ": uploaded, but live sync disconnected.");
          }
        } catch (err) {
          if (localUrl && uploadedKey) clearLocalBlob(uploadedKey, localUrl);
          const msg = err instanceof Error ? err.message : "Upload failed.";
          if (!errors.includes(msg)) errors.push(msg);
        } finally {
          activeUploadCountRef.current = Math.max(
            0,
            activeUploadCountRef.current - 1,
          );
          removeUploadRows(new Set([id]));
        }
      }
    }

    const workerCount = Math.min(MAX_CONCURRENT_UPLOADS, entries.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    removeUploadRows(entryIdSet);

    if (errors.length > 0) {
      setError(errors[0]);
    }
  }

  async function handleDownload(item: DropItem) {
    if (!item.object_key || !item.file_iv || !roomKey) return;
    setError(null);
    const cachedUrl = localBlobUrlsRef.current.get(item.object_key);
    if (cachedUrl) {
      const a = document.createElement("a");
      a.href = cachedUrl;
      a.download = item.filename || "download";
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }

    setDownloads((prev) => ({
      ...prev,
      [item.id]: { stage: "Downloading", progress: 0 },
    }));
    try {
      const signedUrl = await requestDownloadUrl(
        session.code,
        session.token,
        item.object_key,
      );
      const encryptedBuf = await downloadBufferWithProgress(
        signedUrl,
        (progress) => {
          setDownloads((prev) => ({
            ...prev,
            [item.id]: { stage: "Downloading", progress },
          }));
        },
      );
      setDownloads((prev) => ({
        ...prev,
        [item.id]: { stage: "Decrypting", progress: 100 },
      }));
      const plainBlob = await decryptFileBytes(
        roomKey,
        encryptedBuf,
        item.file_iv,
        item.content_type || "application/octet-stream",
      );
      const blobUrl = URL.createObjectURL(plainBlob);
      localBlobUrlsRef.current.set(item.object_key, blobUrl);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = item.filename || "download";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not decrypt and download file.",
      );
    } finally {
      setDownloads((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const fileItems = Array.from(e.clipboardData.items).filter(
      (i) => i.kind === "file",
    );
    if (!fileItems.length) return;
    const files: File[] = [];
    const stamp = Date.now();
    fileItems.forEach((fileItem, idx) => {
      const rawFile = fileItem.getAsFile();
      if (!rawFile) return;
      const ext = rawFile.type.split("/")[1] || "bin";
      const namedFile =
        rawFile.name && rawFile.name !== "image.png"
          ? rawFile
          : new File(
              [rawFile],
              "screenshot-" + stamp + "-" + (idx + 1) + "." + ext,
              {
                type: rawFile.type || "application/octet-stream",
              },
            );
      files.push(namedFile);
    });
    if (files.length > 0) {
      e.preventDefault();
      void handleFilesUpload(files);
    }
  }

  function handleDragEnter(e: React.DragEvent) {
    e.preventDefault();
    dragDepthRef.current += 1;
    if (e.dataTransfer.types.includes("Files")) setIsDragging(true);
  }

  function handleDragLeave(e: React.DragEvent) {
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length > 0) void handleFilesUpload(files);
  }

  async function handleLockClick() {
    if (!session.is_owner || isLocking) return;
    setError(null);
    setIsLocking(true);
    try {
      await onToggleLock();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not update room lock.",
      );
    } finally {
      setIsLocking(false);
    }
  }

  async function handleRevokeClick() {
    if (!session.is_owner || isRevoking) return;
    if (!confirmRevoke) {
      setConfirmRevoke(true);
      return;
    }
    setError(null);
    setIsRevoking(true);
    try {
      await onRevokeGuests();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not revoke guest access.",
      );
    } finally {
      setIsRevoking(false);
      setConfirmRevoke(false);
    }
  }

  async function handleExtendClick() {
    if (isExtending) return;
    setError(null);
    setIsExtending(true);
    try {
      await onExtend();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not extend timer.");
    } finally {
      setIsExtending(false);
    }
  }

  async function handleBurnClick() {
    if (!confirmBurn) {
      setConfirmBurn(true);
      return;
    }
    setIsBurning(true);
    try {
      await onBurn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not burn session.");
      setIsBurning(false);
      setConfirmBurn(false);
    }
  }

  const activeError = error || serverNotice;

  return (
    <div
      className="relative flex h-screen flex-col bg-zinc-950 text-zinc-100"
      onDragEnter={handleDragEnter}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/85 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-emerald-400 bg-zinc-900 px-10 py-8 text-center">
            <Upload className="h-8 w-8 text-emerald-400" />
            <p className="text-base font-medium text-zinc-100">
              Drop files to encrypt &amp; share
            </p>
            <p className="text-xs text-zinc-400">
              AES-256-GCM · Max 15 MB/file · {remainingFileSlots} slot(s) left
            </p>
          </div>
        </div>
      )}

      <header className="sticky top-0 z-20 border-b border-zinc-800 bg-zinc-950/95 backdrop-blur">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={copyRoomCode}
              className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-sm font-bold tracking-[0.2em] text-zinc-50 hover:border-emerald-500/40"
              title="Copy room code"
            >
              <span>{session.code}</span>
              {copiedCode ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5 text-zinc-500" />
              )}
            </button>

            <button
              onClick={() => setShowQr(true)}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
              title="Show E2EE QR code"
            >
              <QrCode className="h-4 w-4" />
            </button>

            <span className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300">
              <span
                className={cx(
                  "h-2 w-2 rounded-full",
                  wsConnected ? "bg-emerald-400" : "bg-amber-400 animate-pulse",
                )}
              />
              <Users className="h-3.5 w-3.5 text-zinc-500" />
              {deviceCount}
            </span>

            {fingerprint ? (
              <button
                onClick={() => setShowSecurityInfo(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
                title="Verify end-to-end encryption fingerprint"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>{fingerprint}</span>
              </button>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-300">
                <Loader2 className="h-3 w-3 animate-spin" />
                Syncing key...
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900 text-xs">
              <span
                className={cx(
                  "inline-flex items-center gap-1 px-2.5 py-1.5 font-mono",
                  remaining < 120 ? "text-amber-300" : "text-zinc-300",
                )}
              >
                <Clock className="h-3.5 w-3.5" />
                {formatCountdown(remaining)}
              </span>
              <button
                onClick={handleExtendClick}
                disabled={isExtending}
                className="border-l border-zinc-700 px-2 py-1.5 font-medium text-emerald-400 hover:bg-zinc-800 disabled:opacity-50"
                title="Extend timer (1 hour hard max)"
              >
                +15m
              </button>
            </div>

            {session.is_owner ? (
              <>
                <button
                  onClick={handleLockClick}
                  disabled={isLocking}
                  className={cx(
                    "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition",
                    session.locked
                      ? "border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/20"
                      : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800",
                  )}
                >
                  {session.locked ? (
                    <Lock className="h-3.5 w-3.5" />
                  ) : (
                    <Unlock className="h-3.5 w-3.5" />
                  )}
                  <span className="hidden sm:inline">
                    {session.locked ? "Locked" : "Lock"}
                  </span>
                </button>

                {deviceCount > 1 && (
                  <button
                    onClick={handleRevokeClick}
                    disabled={isRevoking}
                    className={cx(
                      "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition",
                      confirmRevoke
                        ? "border-amber-400 bg-amber-500 text-zinc-950"
                        : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800",
                    )}
                    title="Kick all guest devices and lock room"
                  >
                    {isRevoking ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <UserX className="h-3.5 w-3.5" />
                    )}
                    <span className="hidden sm:inline">
                      {confirmRevoke ? "Confirm Kick?" : "Kick"}
                    </span>
                  </button>
                )}
              </>
            ) : (
              session.locked && (
                <span className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-300">
                  <Lock className="h-3.5 w-3.5" />
                  Locked
                </span>
              )
            )}

            <button
              onClick={handleBurnClick}
              disabled={isBurning}
              className={cx(
                "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition",
                confirmBurn
                  ? "bg-red-500 text-white hover:bg-red-400"
                  : "border border-red-500/40 bg-red-500/15 text-red-300 hover:bg-red-500/25",
              )}
            >
              {isBurning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Flame className="h-3.5 w-3.5" />
              )}
              <span>{confirmBurn ? "Confirm Burn?" : "Burn"}</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto px-3 py-5 sm:px-4">
        <div className="mx-auto flex max-w-4xl flex-col gap-3">
          {!roomKey && (
            <div className="flex items-center gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-400" />
              <span>
                Waiting for the room&apos;s encryption key from a paired
                device... Keep the other screen open.
              </span>
            </div>
          )}

          {items.length === 0 ? (
            <div className="mt-14 flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 px-6 py-14 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-400">
                <Lock className="h-5 w-5" />
              </div>
              <p className="mt-4 text-sm font-medium text-zinc-200">
                End-to-end encrypted session is live
              </p>
              <p className="mt-1 max-w-md text-xs text-zinc-400">
                Paste text, code, screenshots (Ctrl+V), or drop multiple files
                (up to 15 MB each, 10 files max). Everything is encrypted in
                your browser and wiped on Burn or after 15m idle (1h max).
              </p>
            </div>
          ) : (
            items.map((item) => {
              const isMine = item.sender_id === session.device_id;
              const isCode = item.type === "code";
              const isUrl =
                item.type === "text" && item.content
                  ? isSingleUrl(item.content)
                  : false;
              const isImage =
                item.type === "file" &&
                Boolean(item.content_type?.startsWith("image/"));
              const dlState = downloads[item.id];

              return (
                <article
                  key={item.id}
                  className={cx(
                    "rounded-2xl border p-4",
                    isMine
                      ? "border-emerald-500/25 bg-zinc-900/90"
                      : "border-zinc-800 bg-zinc-900/55",
                  )}
                >
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span
                        className={cx(
                          "rounded-md px-2 py-0.5 font-medium",
                          isMine
                            ? "bg-emerald-500/15 text-emerald-300"
                            : "bg-zinc-800 text-zinc-300",
                        )}
                      >
                        {isMine
                          ? "You · " + item.sender_device
                          : item.sender_device}
                      </span>
                      {isCode && (
                        <span className="inline-flex items-center gap-1 rounded-md bg-zinc-800/80 px-2 py-0.5 text-zinc-400">
                          <Code2 className="h-3 w-3" />
                          Code
                        </span>
                      )}
                      <span className="text-zinc-500">
                        {formatTime(item.ts)}
                      </span>
                    </div>

                    {!item.decryptError &&
                      (item.type === "text" || item.type === "code") &&
                      item.content && (
                        <div className="flex items-center gap-1.5">
                          {isUrl && (
                            <a
                              href={item.content}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
                            >
                              <ExternalLink className="h-3 w-3" />
                              Open
                            </a>
                          )}
                          <button
                            onClick={() =>
                              void copyText(item.id, item.content || "")
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
                          >
                            {copiedId === item.id ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-400" />
                                Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                Copy
                              </>
                            )}
                          </button>
                        </div>
                      )}
                  </div>

                  {item.decryptError ? (
                    <p className="text-xs italic text-zinc-500">
                      Encrypted item — awaiting matching room key.
                    </p>
                  ) : item.type === "code" ? (
                    <pre className="max-h-96 overflow-auto rounded-xl border border-zinc-800 bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed text-zinc-200 sm:text-sm">
                      <code>{item.content}</code>
                    </pre>
                  ) : item.type === "text" ? (
                    <p
                      className={cx(
                        "whitespace-pre-wrap break-words text-sm leading-relaxed",
                        isUrl
                          ? "text-emerald-400 underline decoration-emerald-500/40"
                          : "text-zinc-100",
                      )}
                    >
                      {item.content}
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {isImage &&
                        item.object_key &&
                        imageUrls[item.object_key] && (
                          <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
                            <img
                              src={imageUrls[item.object_key]}
                              alt={item.filename || "Shared image"}
                              className="max-h-80 w-auto object-contain"
                            />
                          </div>
                        )}
                      <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950 px-3.5 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-3">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300">
                              <FileText className="h-4 w-4" />
                            </div>
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-zinc-100">
                                {item.filename || "file"}
                              </p>
                              <p className="text-xs text-zinc-500">
                                {formatBytes(item.size_bytes || 0)} · E2EE
                              </p>
                            </div>
                          </div>
                          <button
                            onClick={() => void handleDownload(item)}
                            disabled={Boolean(dlState) || !roomKey}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700 disabled:opacity-50"
                          >
                            {dlState ? (
                              <>
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                <span>
                                  {dlState.stage === "Decrypting"
                                    ? "Decrypting..."
                                    : dlState.progress + "%"}
                                </span>
                              </>
                            ) : (
                              <>
                                <Download className="h-3.5 w-3.5" />
                                <span>Decrypt &amp; Download</span>
                              </>
                            )}
                          </button>
                        </div>
                        {dlState && (
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className="h-full bg-emerald-500 transition-all"
                              style={{ width: dlState.progress + "%" }}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            })
          )}
          <div ref={feedEndRef} />
        </div>
      </main>

      <footer className="sticky bottom-0 z-20 border-t border-zinc-800 bg-zinc-950/95 px-3 py-3 backdrop-blur sm:px-4">
        <div className="mx-auto max-w-4xl space-y-2">
          {activeError && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              <span>{activeError}</span>
              <button
                onClick={() => {
                  setError(null);
                  onClearNotice();
                }}
                className="text-red-300 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {uploads.length > 0 && (
            <div className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900 p-2.5">
              {uploads.map((u) => (
                <div key={u.id}>
                  <div className="mb-1 flex items-center justify-between text-xs text-zinc-300">
                    <span className="truncate pr-3">
                      {u.stage}... {u.name}
                    </span>
                    <span className="font-mono">{u.progress}%</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className="h-full bg-emerald-500 transition-all"
                      style={{ width: u.progress + "%" }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const files = Array.from(e.target.files || []);
                if (files.length > 0) void handleFilesUpload(files);
                e.target.value = "";
              }}
            />

            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={!roomKey || remainingFileSlots <= 0}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-zinc-700 bg-zinc-900 text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-40"
              title={
                "Attach files (" +
                remainingFileSlots +
                " slot(s) left · max 15 MB/file, encrypted before upload)"
              }
            >
              <Paperclip className="h-4 w-4" />
            </button>

            <button
              onClick={() => setForceCode((prev) => !prev)}
              className={cx(
                "flex h-11 shrink-0 items-center justify-center gap-1 rounded-xl border px-3 text-xs font-medium transition",
                forceCode
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                  : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:bg-zinc-800",
              )}
              title="Toggle monospace code mode"
            >
              <Code2 className="h-4 w-4" />
              <span className="hidden sm:inline">Code</span>
            </button>

            <textarea
              rows={2}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={handlePaste}
              disabled={!roomKey}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSendText();
                }
              }}
              placeholder={
                roomKey
                  ? "Paste text, code, links, or Ctrl+V a screenshot... (Ctrl+Enter to send)"
                  : "Waiting for encryption key from paired device..."
              }
              className={cx(
                "max-h-40 min-h-[44px] flex-1 resize-y rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2.5 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-emerald-400 disabled:opacity-50",
                forceCode && "font-mono text-xs",
              )}
            />

            <button
              onClick={() => void handleSendText()}
              disabled={!text.trim() || !wsConnected || !roomKey || isSending}
              className="flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isSending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
              <span className="hidden sm:inline">Send</span>
            </button>
          </div>
        </div>
      </footer>

      {showQr && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setShowQr(false)}
        >
          <div
            className="w-full max-w-xs rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between">
              <span className="text-sm font-medium text-zinc-200">
                Pair another device
              </span>
              <button
                onClick={() => setShowQr(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-2 font-mono text-3xl font-bold tracking-[0.25em] text-zinc-50">
              {session.code}
            </p>
            {fingerprint && (
              <p className="mb-4 text-xs text-emerald-300">
                Key ID: {fingerprint}
              </p>
            )}
            {joinUrl && (
              <div className="mx-auto inline-block rounded-xl bg-white p-3">
                <QRCodeSVG value={joinUrl} size={176} level="M" />
              </div>
            )}
            <p className="mt-4 text-xs text-zinc-400">
              QR includes the AES-256 key in its private #k fragment (never sent
              to servers).
            </p>
          </div>
        </div>
      )}

      {showSecurityInfo && fingerprint && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setShowSecurityInfo(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-medium text-emerald-300">
                <ShieldCheck className="h-4 w-4" />
                End-to-End Encrypted
              </span>
              <button
                onClick={() => setShowSecurityInfo(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="my-4 rounded-xl border border-emerald-500/20 bg-zinc-950 py-4 text-2xl tracking-widest">
              {fingerprint}
            </div>
            <p className="text-xs leading-relaxed text-zinc-400">
              Confirm these 4 emojis match on both devices. Your 256-bit AES-GCM
              key stays only in browser RAM—never on FastAPI, Redis, or
              Supabase.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
