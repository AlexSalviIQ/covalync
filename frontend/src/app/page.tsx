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
  revokeGuests,
  toggleRoomLock,
} from "@/lib/api";
import {
  computeKeyFingerprint,
  decryptJson,
  exportPublicKeyJwk,
  exportRoomKey,
  generateEcdhKeyPair,
  generateRoomKey,
  importRoomKey,
  unwrapRoomKeyFromPeer,
  wrapRoomKeyForPeer,
} from "@/lib/crypto";
import type {
  AppView,
  DecryptedPayload,
  DropItem,
  RawDropItem,
  RoomSession,
  ServerStatus,
} from "@/lib/types";

export default function HomePage() {
  const [serverStatus, setServerStatus] = useState<ServerStatus>("checking");
  const [view, setView] = useState<AppView>("home");
  const [session, setSession] = useState<RoomSession | null>(null);
  const [roomKey, setRoomKey] = useState<CryptoKey | null>(null);
  const [exportedKey, setExportedKey] = useState<string | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [rawItems, setRawItems] = useState<RawDropItem[]>([]);
  const [items, setItems] = useState<DropItem[]>([]);
  const [deviceCount, setDeviceCount] = useState(1);
  const [deviceLabel, setDeviceLabel] = useState("PC");
  const [origin, setOrigin] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [serverNotice, setServerNotice] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const viewRef = useRef<AppView>("home");
  const terminalRef = useRef(false);
  const initRanRef = useRef(false);
  const roomKeyRef = useRef<CryptoKey | null>(null);
  const ecdhPairRef = useRef<CryptoKeyPair | null>(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    roomKeyRef.current = roomKey;
  }, [roomKey]);

  const clearCryptoState = useCallback(() => {
    roomKeyRef.current = null;
    ecdhPairRef.current = null;
    setRoomKey(null);
    setExportedKey(null);
    setFingerprint(null);
  }, []);

  const applyRoomKey = useCallback(async (key: CryptoKey) => {
    const [b64, fp] = await Promise.all([
      exportRoomKey(key),
      computeKeyFingerprint(key),
    ]);
    roomKeyRef.current = key;
    setRoomKey(key);
    setExportedKey(b64);
    setFingerprint(fp);
  }, []);

  const requestKeyOverEcdh = useCallback(async (ws: WebSocket) => {
    if (roomKeyRef.current || ws.readyState !== WebSocket.OPEN) return;
    if (!ecdhPairRef.current) {
      ecdhPairRef.current = await generateEcdhKeyPair();
    }
    const pubJwk = await exportPublicKeyJwk(ecdhPairRef.current.publicKey);
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ action: "key_request", pub_jwk: pubJwk }));
    }
  }, []);

  const handleCreateRoom = useCallback(async () => {
    setCreateError(null);
    setServerNotice(null);
    setIsCreating(true);
    terminalRef.current = false;
    try {
      const key = await generateRoomKey();
      const created = await createRoom();
      setRawItems([]);
      setItems([]);
      setDeviceCount(1);
      await applyRoomKey(key);
      setSession(created);
    } catch (err) {
      clearCryptoState();
      setCreateError(
        err instanceof Error ? err.message : "Could not create session.",
      );
    } finally {
      setIsCreating(false);
    }
  }, [applyRoomKey, clearCryptoState]);

  const handleJoinRoom = useCallback(
    async (rawCode: string, fragmentKey?: string | null) => {
      const code = rawCode.trim();
      if (!/^\d{4}$/.test(code)) {
        setJoinError("Enter a valid 4-digit code.");
        return;
      }
      setJoinError(null);
      setServerNotice(null);
      setIsJoining(true);
      terminalRef.current = false;
      clearCryptoState();
      try {
        let importedKey: CryptoKey | null = null;
        if (fragmentKey) {
          try {
            importedKey = await importRoomKey(fragmentKey);
          } catch {
            importedKey = null;
          }
        }
        const joined = await joinRoom(code);
        setRawItems([]);
        setItems([]);
        setDeviceCount(2);
        if (importedKey) await applyRoomKey(importedKey);
        setSession(joined);
        setView("room");
      } catch (err) {
        clearCryptoState();
        setJoinError(
          err instanceof Error ? err.message : "Could not join room.",
        );
      } finally {
        setIsJoining(false);
      }
    },
    [applyRoomKey, clearCryptoState],
  );

  useEffect(() => {
    let cancelled = false;
    async function decryptAll() {
      if (!roomKey) {
        setItems(
          rawItems.map((raw) => ({
            id: raw.id,
            type: raw.type === "file" ? "file" : "text",
            sender_id: raw.sender_id,
            sender_device: "Device",
            ts: raw.ts,
            object_key: raw.object_key,
            decryptError: true,
          })),
        );
        return;
      }
      const decrypted = await Promise.all(
        rawItems.map(async (raw): Promise<DropItem> => {
          try {
            const payload = await decryptJson<DecryptedPayload>(
              roomKey,
              raw.iv,
              raw.ct,
            );
            return {
              id: raw.id,
              type: payload.type,
              sender_id: raw.sender_id,
              sender_device: payload.sender_device || "Device",
              ts: raw.ts,
              content: payload.content,
              object_key: raw.object_key,
              filename: payload.filename,
              size_bytes: payload.size_bytes,
              content_type: payload.content_type,
              file_iv: payload.file_iv,
            };
          } catch {
            return {
              id: raw.id,
              type: raw.type === "file" ? "file" : "text",
              sender_id: raw.sender_id,
              sender_device: "Device",
              ts: raw.ts,
              object_key: raw.object_key,
              decryptError: true,
            };
          }
        }),
      );
      if (!cancelled) setItems(decrypted);
    }
    void decryptAll();
    return () => {
      cancelled = true;
    };
  }, [rawItems, roomKey]);

  useEffect(() => {
    setOrigin(window.location.origin);
    setDeviceLabel(detectDeviceLabel());

    let cancelled = false;
    const slowTimer = setTimeout(() => {
      if (!cancelled)
        setServerStatus((prev) => (prev === "checking" ? "waking" : prev));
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
      const hashMatch = window.location.hash.match(/k=([A-Za-z0-9_-]+)/);
      const fragmentKey = hashMatch ? hashMatch[1] : null;
      if (joinParam && /^\d{4}$/.test(joinParam)) {
        window.history.replaceState({}, "", "/");
        void handleJoinRoom(joinParam, fragmentKey);
      }
    }

    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
    };
  }, [handleJoinRoom]);

  useEffect(() => {
    if (!session) return;
    const { code, token } = session;
    const ws = new WebSocket(getWsUrl(code));
    wsRef.current = ws;

    const pingId = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ action: "ping" }));
      }
    }, 30000);

    ws.onopen = () => {
      if (wsRef.current !== ws) return;
      ws.send(JSON.stringify({ action: "auth", token }));
      setWsConnected(true);
    };

    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return;
      try {
        const data = JSON.parse(event.data);
        if (data.event === "SYNC") {
          setRawItems(Array.isArray(data.items) ? data.items : []);
          const count = Number(data.device_count || 1);
          setDeviceCount(count);
          setSession((prev) =>
            prev
              ? {
                  ...prev,
                  locked: Boolean(data.locked),
                  expires_at: Number(data.expires_at || prev.expires_at),
                }
              : prev,
          );
          if (viewRef.current === "home" && count >= 2) setView("room");
          if (!roomKeyRef.current) void requestKeyOverEcdh(ws);
        } else if (data.event === "PRESENCE") {
          const count = Number(data.device_count || 1);
          setDeviceCount(count);
          if (viewRef.current === "home" && count >= 2) setView("room");
          if (!roomKeyRef.current && count >= 2) void requestKeyOverEcdh(ws);
        } else if (
          data.event === "KEY_REQUEST" &&
          data.requester_id &&
          data.pub_jwk
        ) {
          const activeKey = roomKeyRef.current;
          if (activeKey) {
            void wrapRoomKeyForPeer(activeKey, data.pub_jwk)
              .then((wrapped) => {
                if (wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
                  ws.send(
                    JSON.stringify({
                      action: "key_response",
                      target_id: data.requester_id,
                      ...wrapped,
                    }),
                  );
                }
              })
              .catch(() => {});
          }
        } else if (
          data.event === "KEY_RESPONSE" &&
          data.pub_jwk &&
          data.iv &&
          data.wrapped_key
        ) {
          const pair = ecdhPairRef.current;
          if (pair && !roomKeyRef.current) {
            void unwrapRoomKeyFromPeer(
              pair.privateKey,
              data.pub_jwk,
              data.iv,
              data.wrapped_key,
            )
              .then(async (unwrapped) => {
                ecdhPairRef.current = null;
                await applyRoomKey(unwrapped);
              })
              .catch(() =>
                setServerNotice(
                  "Could not complete encrypted handshake. Try scanning the QR code.",
                ),
              );
          }
        } else if (data.event === "ITEM_ADDED" && data.item) {
          setRawItems((prev) =>
            prev.some((existing) => existing.id === data.item.id)
              ? prev
              : [...prev, data.item as RawDropItem],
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
        } else if (data.event === "RATE_LIMITED") {
          setServerNotice(
            typeof data.detail === "string"
              ? data.detail
              : "Slow down — too many drops.",
          );
        } else if (
          data.event === "ROOM_BURNED" ||
          data.event === "ROOM_EXPIRED" ||
          data.event === "ACCESS_REVOKED" ||
          data.event === "SESSION_REPLACED"
        ) {
          terminalRef.current = true;
          clearCryptoState();
          setRawItems([]);
          setItems([]);
          setSession(null);
          const nextView: AppView =
            data.event === "ROOM_BURNED"
              ? "burned"
              : data.event === "ROOM_EXPIRED"
                ? "expired"
                : data.event === "ACCESS_REVOKED"
                  ? "revoked"
                  : "replaced";
          setView(nextView);
        }
      } catch {}
    };

    ws.onclose = (event) => {
      if (wsRef.current !== ws) return;
      setWsConnected(false);
      wsRef.current = null;
      if (terminalRef.current) return;

      if (event.code === 4004) {
        terminalRef.current = true;
        clearCryptoState();
        setRawItems([]);
        setItems([]);
        setSession(null);
        setView("expired");
      } else if (event.code === 4003) {
        terminalRef.current = true;
        clearCryptoState();
        setRawItems([]);
        setItems([]);
        setSession(null);
        setView("revoked");
      } else if (event.code === 4009) {
        terminalRef.current = true;
        clearCryptoState();
        setRawItems([]);
        setItems([]);
        setSession(null);
        setView("replaced");
      } else if (event.code === 4008) {
        terminalRef.current = true;
        clearCryptoState();
        setRawItems([]);
        setItems([]);
        setSession(null);
        setJoinError(
          "Room is full or too many open connections from this network.",
        );
        setView("home");
      }
    };

    return () => {
      clearInterval(pingId);
      if (wsRef.current === ws) {
        wsRef.current = null;
        setWsConnected(false);
      }
      ws.close();
    };
  }, [
    session?.code,
    session?.token,
    applyRoomKey,
    clearCryptoState,
    requestKeyOverEcdh,
  ]);

  const handleSendEncryptedDrop = useCallback(
    (payload: {
      type: "encrypted" | "file";
      iv: string;
      ct: string;
      object_key?: string;
    }): boolean => {
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN)
        return false;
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

  const handleRevokeGuests = useCallback(async () => {
    if (!session) return;
    const res = await revokeGuests(session.code, session.token);
    setDeviceCount(res.device_count);
    setSession((prev) =>
      prev
        ? {
            ...prev,
            token: res.token,
            locked: res.locked,
            expires_at: res.expires_at,
          }
        : prev,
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
    terminalRef.current = true;
    await burnRoom(session.code, session.token);
    clearCryptoState();
    setRawItems([]);
    setItems([]);
    setSession(null);
    setView("burned");
  }, [session, clearCryptoState]);

  const handleRestart = useCallback(() => {
    terminalRef.current = false;
    setJoinError(null);
    setCreateError(null);
    setServerNotice(null);
    clearCryptoState();
    setRawItems([]);
    setItems([]);
    setSession(null);
    setView("home");
  }, [clearCryptoState]);

  if (
    view === "burned" ||
    view === "expired" ||
    view === "revoked" ||
    view === "replaced"
  ) {
    return <BurnedScreen mode={view} onRestart={handleRestart} />;
  }

  if (view === "room" && session) {
    return (
      <LiveRoom
        session={session}
        roomKey={roomKey}
        exportedKey={exportedKey}
        fingerprint={fingerprint}
        origin={origin}
        items={items}
        deviceCount={deviceCount}
        deviceLabel={deviceLabel}
        wsConnected={wsConnected}
        serverNotice={serverNotice}
        onClearNotice={() => setServerNotice(null)}
        onSendEncryptedDrop={handleSendEncryptedDrop}
        onToggleLock={handleToggleLock}
        onRevokeGuests={handleRevokeGuests}
        onExtend={handleExtend}
        onBurn={handleBurn}
      />
    );
  }

  return (
    <PairingHome
      serverStatus={serverStatus}
      session={session}
      exportedKey={exportedKey}
      fingerprint={fingerprint}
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
