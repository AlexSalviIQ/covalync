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
  Unlock,
  Upload,
  Users,
  X,
} from "lucide-react";
import {
  detectDropType,
  formatBytes,
  formatCountdown,
  requestDownloadUrl,
  requestUploadUrl,
  uploadFileWithProgress,
} from "@/lib/api";
import type { DropItem, DropType, RoomSession } from "@/lib/types";

const MAX_FILE_BYTES = 15 * 1024 * 1024;

interface LiveRoomProps {
  session: RoomSession;
  origin: string;
  items: DropItem[];
  deviceCount: number;
  deviceLabel: string;
  wsConnected: boolean;
  onSendDrop: (payload: {
    type: DropType;
    sender_device: string;
    content?: string;
    object_key?: string;
    filename?: string;
    size_bytes?: number;
    content_type?: string;
  }) => boolean;
  onToggleLock: () => Promise<void>;
  onExtend: () => Promise<void>;
  onBurn: () => Promise<void>;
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
  origin,
  items,
  deviceCount,
  deviceLabel,
  wsConnected,
  onSendDrop,
  onToggleLock,
  onExtend,
  onBurn,
}: LiveRoomProps) {
  const [text, setText] = useState("");
  const [forceCode, setForceCode] = useState(false);
  const [remaining, setRemaining] = useState(() =>
    Math.max(0, session.expires_at - Math.floor(Date.now() / 1000)),
  );
  const [showQr, setShowQr] = useState(false);
  const [confirmBurn, setConfirmBurn] = useState(false);
  const [isBurning, setIsBurning] = useState(false);
  const [isLocking, setIsLocking] = useState(false);
  const [isExtending, setIsExtending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [uploading, setUploading] = useState<{
    name: string;
    progress: number;
  } | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const requestedImagesRef = useRef<Set<string>>(new Set());

  const joinUrl = origin ? `${origin}/?join=${session.code}` : "";

  useEffect(() => {
    const tick = () => {
      setRemaining(
        Math.max(0, session.expires_at - Math.floor(Date.now() / 1000)),
      );
    };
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
    items.forEach((item) => {
      if (
        item.type === "file" &&
        item.object_key &&
        item.content_type?.startsWith("image/") &&
        !requestedImagesRef.current.has(item.id)
      ) {
        requestedImagesRef.current.add(item.id);
        requestDownloadUrl(session.code, session.token, item.object_key)
          .then((url) => {
            setImageUrls((prev) => ({ ...prev, [item.id]: url }));
          })
          .catch(() => {});
      }
    });
  }, [items, session.code, session.token]);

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

  function handleSendText() {
    const cleaned = text.trim();
    if (!cleaned) return;
    setError(null);
    const type: DropType = forceCode ? "code" : detectDropType(cleaned);
    const ok = onSendDrop({
      type,
      sender_device: deviceLabel,
      content: cleaned,
    });
    if (!ok) {
      setError("Connection lost. Wait for reconnection and retry.");
      return;
    }
    setText("");
  }

  async function handleFileUpload(file: File) {
    setError(null);
    if (file.size <= 0) {
      setError("Cannot upload an empty file.");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError(`${file.name} exceeds the 15 MB limit.`);
      return;
    }
    const contentType = file.type || "application/octet-stream";
    setUploading({ name: file.name, progress: 0 });
    try {
      const signed = await requestUploadUrl(session.code, session.token, {
        filename: file.name,
        size_bytes: file.size,
        content_type: contentType,
      });
      await uploadFileWithProgress(signed.upload_url, file, (progress) => {
        setUploading({ name: file.name, progress });
      });
      const ok = onSendDrop({
        type: "file",
        sender_device: deviceLabel,
        object_key: signed.object_key,
        filename: file.name,
        size_bytes: file.size,
        content_type: contentType,
      });
      if (!ok) {
        setError("File uploaded, but live sync disconnected.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(null);
    }
  }

  async function handleDownload(item: DropItem) {
    if (!item.object_key) return;
    setError(null);
    setDownloadingId(item.id);
    try {
      const url = await requestDownloadUrl(
        session.code,
        session.token,
        item.object_key,
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = item.filename || "download";
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not generate download link.",
      );
    } finally {
      setDownloadingId(null);
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const clipItems = Array.from(e.clipboardData.items);
    const fileItem = clipItems.find((item) => item.kind === "file");
    if (fileItem) {
      const rawFile = fileItem.getAsFile();
      if (rawFile) {
        e.preventDefault();
        const ext = rawFile.type.split("/")[1] || "bin";
        const namedFile =
          rawFile.name && rawFile.name !== "image.png"
            ? rawFile
            : new File([rawFile], `screenshot-${Date.now()}.${ext}`, {
                type: rawFile.type || "application/octet-stream",
              });
        void handleFileUpload(namedFile);
      }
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
    const file = e.dataTransfer.files?.[0];
    if (file) void handleFileUpload(file);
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
              Drop file to share instantly
            </p>
            <p className="text-xs text-zinc-400">Max 15 MB per file</p>
          </div>
        </div>
      )}

      <header className="sticky top-0 z-20 border-b border-zinc-800 bg-zinc-950/95 backdrop-blur">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
          <div className="flex items-center gap-2">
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
              title="Show QR code"
            >
              <QrCode className="h-4 w-4" />
            </button>

            <span className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300">
              <span
                className={`h-2 w-2 rounded-full ${wsConnected ? "bg-emerald-400" : "bg-amber-400 animate-pulse"}`}
              />
              <Users className="h-3.5 w-3.5 text-zinc-500" />
              {deviceCount} {deviceCount === 1 ? "device" : "devices"}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <div className="inline-flex items-center overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900 text-xs">
              <span
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 font-mono ${remaining < 120 ? "text-amber-300" : "text-zinc-300"}`}
              >
                <Clock className="h-3.5 w-3.5" />
                {formatCountdown(remaining)}
              </span>
              <button
                onClick={handleExtendClick}
                disabled={isExtending}
                className="border-l border-zinc-700 px-2 py-1.5 font-medium text-emerald-400 hover:bg-zinc-800 disabled:opacity-50"
                title="Reset timer to 15 minutes"
              >
                +15m
              </button>
            </div>

            {session.is_owner ? (
              <button
                onClick={handleLockClick}
                disabled={isLocking}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  session.locked
                    ? "border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/20"
                    : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                }`}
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
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                confirmBurn
                  ? "bg-red-500 text-white hover:bg-red-400"
                  : "border border-red-500/40 bg-red-500/15 text-red-300 hover:bg-red-500/25"
              }`}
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
          {items.length === 0 ? (
            <div className="mt-14 flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 px-6 py-14 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-400">
                <Upload className="h-5 w-5" />
              </div>
              <p className="mt-4 text-sm font-medium text-zinc-200">
                Session is live
              </p>
              <p className="mt-1 max-w-md text-xs text-zinc-400">
                Paste text, code snippets, screenshots (Ctrl+V), or
                drag-and-drop any file up to 15 MB. Everything clears
                automatically on Burn or after 15 minutes idle.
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

              return (
                <article
                  key={item.id}
                  className={`rounded-2xl border p-4 ${
                    isMine
                      ? "border-emerald-500/25 bg-zinc-900/90"
                      : "border-zinc-800 bg-zinc-900/55"
                  }`}
                >
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span
                        className={`rounded-md px-2 py-0.5 font-medium ${
                          isMine
                            ? "bg-emerald-500/15 text-emerald-300"
                            : "bg-zinc-800 text-zinc-300"
                        }`}
                      >
                        {isMine
                          ? `You · ${item.sender_device}`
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

                    {(item.type === "text" || item.type === "code") &&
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

                  {item.type === "code" && (
                    <pre className="max-h-96 overflow-auto rounded-xl border border-zinc-800 bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed text-zinc-200 sm:text-sm">
                      <code>{item.content}</code>
                    </pre>
                  )}

                  {item.type === "text" && (
                    <p
                      className={`whitespace-pre-wrap break-words text-sm leading-relaxed ${
                        isUrl
                          ? "text-emerald-400 underline decoration-emerald-500/40"
                          : "text-zinc-100"
                      }`}
                    >
                      {item.content}
                    </p>
                  )}

                  {item.type === "file" && (
                    <div className="space-y-3">
                      {isImage && imageUrls[item.id] && (
                        <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
                          <img
                            src={imageUrls[item.id]}
                            alt={item.filename || "Shared image"}
                            className="max-h-80 w-auto object-contain"
                          />
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950 px-3.5 py-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300">
                            <FileText className="h-4 w-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-zinc-100">
                              {item.filename || "file"}
                            </p>
                            <p className="text-xs text-zinc-500">
                              {formatBytes(item.size_bytes || 0)}
                            </p>
                          </div>
                        </div>
                        <button
                          onClick={() => void handleDownload(item)}
                          disabled={downloadingId === item.id}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700 disabled:opacity-50"
                        >
                          {downloadingId === item.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Download className="h-3.5 w-3.5" />
                          )}
                          Download
                        </button>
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
          {error && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              <span>{error}</span>
              <button
                onClick={() => setError(null)}
                className="text-red-300 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {uploading && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2">
              <div className="mb-1 flex items-center justify-between text-xs text-zinc-300">
                <span className="truncate pr-3">
                  Uploading {uploading.name}
                </span>
                <span className="font-mono">{uploading.progress}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  className="h-full bg-emerald-500 transition-all"
                  style={{ width: `${uploading.progress}%` }}
                />
              </div>
            </div>
          )}

          <div className="flex items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFileUpload(file);
                e.target.value = "";
              }}
            />

            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={Boolean(uploading)}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-zinc-700 bg-zinc-900 text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-40"
              title="Attach file (max 15 MB)"
            >
              <Paperclip className="h-4 w-4" />
            </button>

            <button
              onClick={() => setForceCode((prev) => !prev)}
              className={`flex h-11 shrink-0 items-center justify-center gap-1 rounded-xl border px-3 text-xs font-medium transition ${
                forceCode
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                  : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:bg-zinc-800"
              }`}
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
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  handleSendText();
                }
              }}
              placeholder="Paste text, code, links, or Ctrl+V a screenshot... (Ctrl+Enter to send)"
              className={`max-h-40 min-h-[44px] flex-1 resize-y rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2.5 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-emerald-400 ${
                forceCode ? "font-mono text-xs" : ""
              }`}
            />

            <button
              onClick={handleSendText}
              disabled={!text.trim() || !wsConnected}
              className="flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Send className="h-4 w-4" />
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
            <p className="mb-4 font-mono text-3xl font-bold tracking-[0.25em] text-zinc-50">
              {session.code}
            </p>
            {joinUrl && (
              <div className="mx-auto inline-block rounded-xl bg-white p-3">
                <QRCodeSVG value={joinUrl} size={170} level="M" />
              </div>
            )}
            <p className="mt-4 text-xs text-zinc-400">
              Scan with phone camera or enter the 4-digit code on Covalync.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
