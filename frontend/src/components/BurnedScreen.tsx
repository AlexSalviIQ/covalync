"use client";

import { Clock, Flame, RefreshCw, ShieldAlert, UserX } from "lucide-react";

interface BurnedScreenProps {
  mode: "burned" | "expired" | "revoked" | "replaced";
  onRestart: () => void;
}

const COPY = {
  burned: {
    title: "Session burned",
    body: "All encrypted messages, files, and local keys have been wiped from this session.",
    style: "border-red-500/30 bg-red-500/10 text-red-400",
    Icon: Flame,
  },
  expired: {
    title: "Session expired",
    body: "This room reached its idle timer or 1-hour lifetime limit and purged automatically.",
    style: "border-amber-500/30 bg-amber-500/10 text-amber-400",
    Icon: Clock,
  },
  revoked: {
    title: "Access revoked",
    body: "The room host kicked guest devices and locked this session.",
    style: "border-amber-500/30 bg-amber-500/10 text-amber-400",
    Icon: UserX,
  },
  replaced: {
    title: "Disconnected",
    body: "This device session was opened in another tab or window.",
    style: "border-zinc-700 bg-zinc-900 text-zinc-300",
    Icon: ShieldAlert,
  },
};

export default function BurnedScreen({ mode, onRestart }: BurnedScreenProps) {
  const { title, body, style, Icon } = COPY[mode];

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-zinc-950 px-4 text-center text-zinc-100">
      <div
        className={`flex h-14 w-14 items-center justify-center rounded-2xl border ${style}`}
      >
        <Icon className="h-7 w-7" />
      </div>
      <h1 className="mt-5 text-2xl font-semibold tracking-tight text-zinc-50">
        {title}
      </h1>
      <p className="mt-2 max-w-sm text-sm text-zinc-400">{body}</p>
      <button
        onClick={onRestart}
        className="mt-7 inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400"
      >
        <RefreshCw className="h-4 w-4" />
        Back to Home
      </button>
    </div>
  );
}
