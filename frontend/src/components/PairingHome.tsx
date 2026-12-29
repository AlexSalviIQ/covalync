"use client";

import { useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import {
  ArrowRight,
  Check,
  Copy,
  Flame,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import type { RoomSession, ServerStatus } from "@/lib/types";

interface PairingHomeProps {
  serverStatus: ServerStatus;
  session: RoomSession | null;
  exportedKey: string | null;
  fingerprint: string | null;
  origin: string;
  isCreating: boolean;
  isJoining: boolean;
  joinError: string | null;
  createError: string | null;
  onCreateRoom: () => void;
  onEnterRoom: () => void;
  onJoinRoom: (code: string) => void;
  onClearJoinError: () => void;
}

const FAQS = [
  {
    q: "Is Covalync really end-to-end encrypted?",
    a: "Yes. Your browser creates a 256-bit AES-GCM key locally in RAM. Text, code, filenames, and file contents are encrypted before leaving your device. QR codes pass the key in the #k fragment (never sent to any server), and manual 4-digit pairing uses ECDH P-256 verified by a 4-emoji fingerprint.",
  },
  {
    q: "Are my files and code wiped after I leave the computer?",
    a: "Yes. Clicking Burn wipes Redis, deletes all encrypted storage blobs, and clears connected browsers immediately. Idle rooms expire after 15 minutes (hard cap 1 hour) and expired files are purged automatically within ~60 seconds.",
  },
  {
    q: "Can another student guess my 4-digit code and peek inside?",
    a: "Failed join attempts are IP rate-limited. Once your second device connects, toggle Lock to block new devices—or click Kick Guests to revoke all guest tokens and lock the room instantly.",
  },
  {
    q: "What file types and sizes are supported?",
    a: "Text, code blocks, pasted screenshots (Ctrl+V), PDFs, archives, and source files up to ~15 MB each (10 files per session).",
  },
];

export default function PairingHome({
  serverStatus,
  session,
  exportedKey,
  fingerprint,
  origin,
  isCreating,
  isJoining,
  joinError,
  createError,
  onCreateRoom,
  onEnterRoom,
  onJoinRoom,
  onClearJoinError,
}: PairingHomeProps) {
  const [digits, setDigits] = useState<string[]>(["", "", "", ""]);
  const [copiedCode, setCopiedCode] = useState(false);
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);

  const joinUrl =
    session && origin
      ? `${origin}/?join=${session.code}${exportedKey ? `#k=${exportedKey}` : ""}`
      : "";

  function updateDigit(index: number, raw: string) {
    if (joinError) onClearJoinError();
    const cleaned = raw.replace(/\D/g, "");
    const next = [...digits];
    next[index] = cleaned ? cleaned.slice(-1) : "";
    setDigits(next);
    if (cleaned && index < 3) inputRefs.current[index + 1]?.focus();
    const combined = next.join("");
    if (combined.length === 4 && !next.includes("")) onJoinRoom(combined);
  }

  function handleKeyDown(
    index: number,
    e: React.KeyboardEvent<HTMLInputElement>,
  ) {
    if (e.key === "Backspace" && !digits[index] && index > 0)
      inputRefs.current[index - 1]?.focus();
    if (e.key === "Enter" && digits.join("").length === 4)
      onJoinRoom(digits.join(""));
  }

  function handlePaste(e: React.ClipboardEvent<HTMLInputElement>) {
    const pasted = e.clipboardData
      .getData("text")
      .replace(/\D/g, "")
      .slice(0, 4);
    if (!pasted) return;
    e.preventDefault();
    if (joinError) onClearJoinError();
    const next = ["", "", "", ""];
    for (let i = 0; i < pasted.length; i++) next[i] = pasted[i];
    setDigits(next);
    inputRefs.current[Math.min(pasted.length, 3)]?.focus();
    if (pasted.length === 4) onJoinRoom(pasted);
  }

  async function copyRoomCode() {
    if (!session) return;
    await navigator.clipboard.writeText(session.code);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 1800);
  }

  const statusPill =
    serverStatus === "online"
      ? {
          dot: "bg-emerald-400",
          text: "Relay Ready",
          style: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
        }
      : serverStatus === "waking"
        ? {
            dot: "bg-amber-400 animate-pulse",
            text: "Waking relay server...",
            style: "border-amber-500/30 bg-amber-500/10 text-amber-300",
          }
        : {
            dot: "bg-zinc-400 animate-pulse",
            text: "Checking relay...",
            style: "border-zinc-700 bg-zinc-900 text-zinc-400",
          };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <Flame className="h-4 w-4" />
            </div>
            <span className="text-lg font-semibold tracking-tight">
              Covalync
            </span>
          </div>
          <div
            className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${statusPill.style}`}
          >
            <span className={`h-2 w-2 rounded-full ${statusPill.dot}`} />
            {statusPill.text}
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-5xl flex-col px-4 py-10 md:min-h-[calc(100vh-4rem)] md:justify-center">
        <div className="mb-8 text-center">
          <div className="mb-3 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
            <Lock className="h-3 w-3" />
            End-to-End Encrypted · AES-256-GCM
          </div>
          <h1 className="text-3xl font-semibold tracking-tight text-zinc-50 md:text-4xl">
            Two-way lab clipboard. Zero login.
          </h1>
          <p className="mt-2.5 text-sm text-zinc-400 md:text-base">
            Pair your phone and any public PC with a 4-digit code. Encrypted in
            your browser, auto-wiped in 15m idle (1h max) or on Burn.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <section className="order-2 flex flex-col justify-between rounded-2xl border border-zinc-800 bg-zinc-900/70 p-6 md:order-1">
            <div>
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-medium uppercase tracking-wider text-zinc-400">
                  Start Session Here
                </h2>
                {session && (
                  <button
                    onClick={onCreateRoom}
                    disabled={isCreating}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${isCreating ? "animate-spin" : ""}`}
                    />
                    New Code
                  </button>
                )}
              </div>

              {session ? (
                <div className="mt-6 flex flex-col items-center gap-5 sm:flex-row sm:justify-between">
                  <div className="flex flex-col items-center sm:items-start">
                    <button
                      onClick={copyRoomCode}
                      className="group inline-flex items-center gap-3 rounded-xl border border-zinc-700 bg-zinc-950 px-5 py-3 font-mono text-4xl font-bold tracking-[0.28em] text-zinc-50 transition hover:border-emerald-500/50"
                      title="Copy 4-digit code"
                    >
                      <span>{session.code}</span>
                      {copiedCode ? (
                        <Check className="h-5 w-5 text-emerald-400" />
                      ) : (
                        <Copy className="h-5 w-5 text-zinc-500 group-hover:text-zinc-300" />
                      )}
                    </button>
                    {fingerprint && (
                      <p className="mt-2.5 inline-flex items-center gap-1.5 rounded-md border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1 text-xs text-emerald-300">
                        <Lock className="h-3 w-3" />
                        <span>Key ID: {fingerprint}</span>
                      </p>
                    )}
                    <p className="mt-2.5 flex items-center gap-2 text-xs text-zinc-400">
                      <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                      Waiting for second device to join...
                    </p>
                  </div>
                  {joinUrl && (
                    <div className="rounded-xl bg-white p-2.5 shadow-sm">
                      <QRCodeSVG value={joinUrl} size={124} level="M" />
                    </div>
                  )}
                </div>
              ) : (
                <div className="mt-6 flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-700 bg-zinc-950/60 px-4 py-10 text-center">
                  {isCreating ? (
                    <div className="flex items-center gap-2 text-sm text-zinc-300">
                      <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                      Generating encrypted 4-digit session...
                    </div>
                  ) : (
                    <>
                      <p className="text-sm text-zinc-400">
                        Create an end-to-end encrypted room and pair your phone
                        or lab PC in seconds.
                      </p>
                      <button
                        onClick={onCreateRoom}
                        className="mt-4 inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400"
                      >
                        Create Encrypted Room
                        <ArrowRight className="h-4 w-4" />
                      </button>
                    </>
                  )}
                </div>
              )}

              {createError && (
                <p className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                  {createError}
                </p>
              )}
            </div>

            {session && (
              <button
                onClick={onEnterRoom}
                className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400"
              >
                Open Room Now
                <ArrowRight className="h-4 w-4" />
              </button>
            )}
          </section>

          <section className="order-1 flex flex-col justify-between rounded-2xl border border-zinc-800 bg-zinc-900/70 p-6 md:order-2">
            <div>
              <h2 className="text-sm font-medium uppercase tracking-wider text-zinc-400">
                Join Existing Room
              </h2>
              <p className="mt-2 text-sm text-zinc-400">
                Enter the 4-digit code shown on the other screen.
              </p>

              <div className="mt-6 flex justify-center gap-3">
                {digits.map((digit, i) => (
                  <input
                    key={i}
                    ref={(el) => {
                      inputRefs.current[i] = el;
                    }}
                    type="text"
                    inputMode="numeric"
                    maxLength={1}
                    value={digit}
                    disabled={isJoining}
                    onChange={(e) => updateDigit(i, e.target.value)}
                    onKeyDown={(e) => handleKeyDown(i, e)}
                    onPaste={handlePaste}
                    aria-label={`Digit ${i + 1}`}
                    className="h-16 w-14 rounded-xl border border-zinc-700 bg-zinc-950 text-center font-mono text-3xl font-bold text-zinc-50 outline-none transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20 disabled:opacity-50 sm:h-18 sm:w-16"
                  />
                ))}
              </div>

              {joinError && (
                <p className="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-center text-xs text-red-300">
                  {joinError}
                </p>
              )}
            </div>

            <button
              onClick={() => onJoinRoom(digits.join(""))}
              disabled={isJoining || digits.join("").length !== 4}
              className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-3 text-sm font-semibold text-zinc-100 transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isJoining ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Connecting...
                </>
              ) : (
                <>
                  Join Room
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
          </section>
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-xs text-zinc-500">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-500/80" />
            Zero-knowledge AES-256-GCM
          </span>
          <span>15 MB max file size</span>
          <span>1-hour max room cap</span>
          <span>Host lock &amp; guest kick</span>
        </div>
      </main>

      <section className="border-t border-zinc-800/80 bg-zinc-950 py-14">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-xl font-semibold text-zinc-100">
            Frequently Asked Questions
          </h2>
          <div className="mt-6 space-y-4">
            {FAQS.map((item) => (
              <div
                key={item.q}
                className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5"
              >
                <h3 className="text-sm font-medium text-zinc-100">{item.q}</h3>
                <p className="mt-2 text-sm leading-relaxed text-zinc-400">
                  {item.a}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
