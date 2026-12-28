"use client";

import { Clock, Flame, RefreshCw } from "lucide-react";

interface BurnedScreenProps {
  mode: "burned" | "expired";
  onRestart: () => void;
}

export default function BurnedScreen({ mode, onRestart }: BurnedScreenProps) {
  const isBurned = mode === "burned";

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-zinc-950 px-4 text-center text-zinc-100">
      <div
        className={`flex h-14 w-14 items-center justify-center rounded-2xl border ${
          isBurned
            ? "border-red-500/30 bg-red-500/10 text-red-400"
            : "border-amber-500/30 bg-amber-500/10 text-amber-400"
        }`}
      >
        {isBurned ? (
          <Flame className="h-7 w-7" />
        ) : (
          <Clock className="h-7 w-7" />
        )}
      </div>
      <h1 className="mt-5 text-2xl font-semibold tracking-tight text-zinc-50">
        {isBurned ? "Session burned" : "Session expired"}
      </h1>
      <p className="mt-2 max-w-sm text-sm text-zinc-400">
        {isBurned
          ? "All text, code snippets, and uploaded files have been wiped from this session."
          : "This room stayed idle past its timer and closed automatically."}
      </p>
      <button
        onClick={onRestart}
        className="mt-7 inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400"
      >
        <RefreshCw className="h-4 w-4" />
        Start New Session
      </button>
    </div>
  );
}
