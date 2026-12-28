"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import BurnedScreen from "@/components/BurnedScreen";
import LiveRoom from "@/components/LiveRoom";
import PairingHome from "@/components/PairingHome";
import {
  burnRoom,
  checkHealth,
  createRoom,
  detectDeviceLabel,
  extendRoom,
  getWsUrl,
  joinRoom,
  toggleRoomLock,
} from "@/lib/api";
import type {
  AppView,
  DropItem,
  DropType,
  RoomSession,
  ServerStatus,
} from "@/lib/types";

export default function HomePage() {
  const [serverStatus, setServerStatus] = useState<ServerStatus>("checking");
  const [view, setView] = useState<AppView>("home");
  const [session, setSession] = useState<RoomSession | null>(null);
  const [items, setItems] = useState<DropItem[]>([]);
  const [deviceCount, setDeviceCount] = useState(1);
  const [deviceLabel, setDeviceLabel] = useState("PC");
  const [origin, setOrigin] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const viewRef = useRef<AppView>("home");
  const burnedRef = useRef(false);
  const initRanRef = useRef(false);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const handleCreateRoom = useCallback(async () => {
    setCreateError(null);
    setIsCreating(true);
    burnedRef.current = false;
    try {
      const created = await createRoom();
      setItems([]);
      setDeviceCount(1);
      setSession(created);
    } catch (err) {
      setCreateError(
        err instanceof Error ? err.message : "Could not create session.",
      );
    } finally {
      setIsCreating(false);
    }
  }, []);

  const handleJoinRoom = useCallback(async (rawCode: string) => {
    const code = rawCode.trim();
    if (!/^\d{4}$/.test(code)) {
      setJoinError("Enter a valid 4-digit code.");
      return;
    }
    setJoinError(null);
    setIsJoining(true);
    burnedRef.current = false;
    try {
      const joined = await joinRoom(code);
      setItems([]);
      setDeviceCount(2);
      setSession(joined);
      setView("room");
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : "Could not join room.");
    } finally {
      setIsJoining(false);
    }
  }, []);

  useEffect(() => {
    setOrigin(window.location.origin);
    setDeviceLabel(detectDeviceLabel());

    let cancelled = false;
    const slowTimer = setTimeout(() => {
      if (!cancelled) {
        setServerStatus((prev) => (prev === "checking" ? "waking" : prev));
      }
    }, 2500);

    const runHealth = async () => {
      const ok = await checkHealth();
      if (cancelled) return;
      clearTimeout(slowTimer);
      if (ok) {
        setServerStatus("online");
      } else {
        setServerStatus("waking");
        setTimeout(() => {
          if (!cancelled) void runHealth();
        }, 5000);
      }
    };
    void runHealth();

    if (!initRanRef.current) {
      initRanRef.current = true;
      const params = new URLSearchParams(window.location.search);
      const joinParam = params.get("join");
      if (joinParam && /^\d{4}$/.test(joinParam)) {
        window.history.replaceState({}, "", "/");
        void handleJoinRoom(joinParam);
      } else if (window.innerWidth >= 768) {
        void handleCreateRoom();
      }
    }

    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
    };
  }, [handleCreateRoom, handleJoinRoom]);

  useEffect(() => {
    if (!session) return;

    const ws = new WebSocket(getWsUrl(session.code, session.token));
    wsRef.current = ws;

    const pingId = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ action: "ping" }));
      }
    }, 30000);

    ws.onopen = () => {
      setWsConnected(true);
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.event === "SYNC") {
          setItems(Array.isArray(data.items) ? data.items : []);
          setDeviceCount(Number(data.device_count || 1));
          setSession((prev) =>
            prev
              ? {
                  ...prev,
                  locked: Boolean(data.locked),
                  expires_at: Number(data.expires_at || prev.expires_at),
                }
              : prev,
          );
          if (
            viewRef.current === "home" &&
            Number(data.device_count || 1) >= 2
          ) {
            setView("room");
          }
        } else if (data.event === "PRESENCE") {
          const count = Number(data.device_count || 1);
          setDeviceCount(count);
          if (viewRef.current === "home" && count >= 2) {
            setView("room");
          }
        } else if (data.event === "ITEM_ADDED" && data.item) {
          setItems((prev) =>
            prev.some((existing) => existing.id === data.item.id)
              ? prev
              : [...prev, data.item as DropItem],
          );
          if (data.expires_at) {
            setSession((prev) =>
              prev ? { ...prev, expires_at: Number(data.expires_at) } : prev,
            );
          }
        } else if (data.event === "ROOM_UPDATED") {
          setSession((prev) =>
            prev
              ? {
                  ...prev,
                  locked: Boolean(data.locked),
                  expires_at: Number(data.expires_at || prev.expires_at),
                }
              : prev,
          );
        } else if (data.event === "ROOM_BURNED") {
          burnedRef.current = true;
          setItems([]);
          setSession(null);
          setView("burned");
        } else if (data.event === "ROOM_EXPIRED") {
          burnedRef.current = true;
          setItems([]);
          setSession(null);
          setView("expired");
        }
      } catch {}
    };

    ws.onclose = (event) => {
      setWsConnected(false);
      if (wsRef.current === ws) wsRef.current = null;
      if (!burnedRef.current && event.code === 4004) {
        burnedRef.current = true;
        setItems([]);
        setSession(null);
        setView("expired");
      }
    };

    return () => {
      clearInterval(pingId);
      setWsConnected(false);
      ws.close();
      if (wsRef.current === ws) wsRef.current = null;
    };
  }, [session?.code, session?.token]);

  const handleSendDrop = useCallback(
    (payload: {
      type: DropType;
      sender_device: string;
      content?: string;
      object_key?: string;
      filename?: string;
      size_bytes?: number;
      content_type?: string;
    }): boolean => {
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        return false;
      }
      wsRef.current.send(JSON.stringify({ action: "drop", ...payload }));
      return true;
    },
    [],
  );

  const handleToggleLock = useCallback(async () => {
    if (!session) return;
    const res = await toggleRoomLock(
      session.code,
      session.token,
      !session.locked,
    );
    setSession((prev) =>
      prev ? { ...prev, locked: res.locked, expires_at: res.expires_at } : prev,
    );
  }, [session]);

  const handleExtend = useCallback(async () => {
    if (!session) return;
    const res = await extendRoom(session.code, session.token);
    setSession((prev) =>
      prev ? { ...prev, expires_at: res.expires_at } : prev,
    );
  }, [session]);

  const handleBurn = useCallback(async () => {
    if (!session) return;
    burnedRef.current = true;
    await burnRoom(session.code, session.token);
    setItems([]);
    setSession(null);
    setView("burned");
  }, [session]);

  const handleRestart = useCallback(() => {
    burnedRef.current = false;
    setJoinError(null);
    setCreateError(null);
    setItems([]);
    setSession(null);
    setView("home");
    if (window.innerWidth >= 768) {
      void handleCreateRoom();
    }
  }, [handleCreateRoom]);

  if (view === "burned" || view === "expired") {
    return <BurnedScreen mode={view} onRestart={handleRestart} />;
  }

  if (view === "room" && session) {
    return (
      <LiveRoom
        session={session}
        origin={origin}
        items={items}
        deviceCount={deviceCount}
        deviceLabel={deviceLabel}
        wsConnected={wsConnected}
        onSendDrop={handleSendDrop}
        onToggleLock={handleToggleLock}
        onExtend={handleExtend}
        onBurn={handleBurn}
      />
    );
  }

  return (
    <PairingHome
      serverStatus={serverStatus}
      session={session}
      origin={origin}
      isCreating={isCreating}
      isJoining={isJoining}
      joinError={joinError}
      createError={createError}
      onCreateRoom={() => void handleCreateRoom()}
      onEnterRoom={() => setView("room")}
      onJoinRoom={(code) => void handleJoinRoom(code)}
      onClearJoinError={() => setJoinError(null)}
    />
  );
}
