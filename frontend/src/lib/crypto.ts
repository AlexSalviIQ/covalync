const FINGERPRINT_EMOJIS = [
  "🦊", "⚡", "🌿", "🔷", "🔥", "🌙", "🎯", "🛡️",
  "🌊", "🍀", "⭐", "💎", "🧭", "🔑", "🚀", "🌵",
  "🦉", "🐙", "🎵", "🧊", "🌈", "🪐", "🦋", "🌋",
  "⚓", "🧩", "🧲", "🎲", "🌻", "🐬", "🏔️", "🪁",
];

function getSubtle(): SubtleCrypto {
  if (typeof window === "undefined" || !window.crypto?.subtle) {
    throw new Error("Web Crypto API requires HTTPS or localhost.");
  }
  return window.crypto.subtle;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToArrayBuffer(str: string): ArrayBuffer {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return buffer;
}

function randomIvBuffer(): ArrayBuffer {
  const buffer = new ArrayBuffer(12);
  window.crypto.getRandomValues(new Uint8Array(buffer));
  return buffer;
}

export async function generateRoomKey(): Promise<CryptoKey> {
  return getSubtle().generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

export async function exportRoomKey(key: CryptoKey): Promise<string> {
  const raw = await getSubtle().exportKey("raw", key);
  return bytesToBase64Url(new Uint8Array(raw));
}

export async function importRoomKey(encoded: string): Promise<CryptoKey> {
  const raw = base64UrlToArrayBuffer(encoded);
  if (raw.byteLength !== 32) {
    throw new Error("Invalid encryption key.");
  }
  return getSubtle().importKey("raw", raw, { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
}

export async function computeKeyFingerprint(key: CryptoKey): Promise<string> {
  const raw = await getSubtle().exportKey("raw", key);
  const digest = new Uint8Array(await getSubtle().digest("SHA-256", raw));
  return [0, 1, 2, 3].map((i) => FINGERPRINT_EMOJIS[digest[i] % FINGERPRINT_EMOJIS.length]).join(" ");
}

export async function encryptJson(key: CryptoKey, data: unknown): Promise<{ iv: string; ct: string }> {
  const iv = randomIvBuffer();
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  const encrypted = await getSubtle().encrypt({ name: "AES-GCM", iv }, key, encoded);
  return {
    iv: bytesToBase64Url(new Uint8Array(iv)),
    ct: bytesToBase64Url(new Uint8Array(encrypted)),
  };
}

export async function decryptJson<T>(key: CryptoKey, ivB64: string, ctB64: string): Promise<T> {
  const iv = base64UrlToArrayBuffer(ivB64);
  const ct = base64UrlToArrayBuffer(ctB64);
  const decrypted = await getSubtle().decrypt({ name: "AES-GCM", iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(decrypted)) as T;
}

export async function encryptFileBytes(
  key: CryptoKey,
  file: File
): Promise<{ encryptedBlob: Blob; fileIv: string }> {
  const iv = randomIvBuffer();
  const plainBuffer = await file.arrayBuffer();
  const encryptedBuffer = await getSubtle().encrypt({ name: "AES-GCM", iv }, key, plainBuffer);
  return {
    encryptedBlob: new Blob([encryptedBuffer], { type: "application/octet-stream" }),
    fileIv: bytesToBase64Url(new Uint8Array(iv)),
  };
}

export async function decryptFileBytes(
  key: CryptoKey,
  encryptedBuffer: ArrayBuffer,
  fileIvB64: string,
  contentType: string
): Promise<Blob> {
  const iv = base64UrlToArrayBuffer(fileIvB64);
  const plainBuffer = await getSubtle().decrypt({ name: "AES-GCM", iv }, key, encryptedBuffer);
  return new Blob([plainBuffer], { type: contentType || "application/octet-stream" });
}

export async function generateEcdhKeyPair(): Promise<CryptoKeyPair> {
  return getSubtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
}

export async function exportPublicKeyJwk(publicKey: CryptoKey): Promise<JsonWebKey> {
  return getSubtle().exportKey("jwk", publicKey);
}

async function deriveSharedAesKey(privateKey: CryptoKey, peerPublicJwk: JsonWebKey): Promise<CryptoKey> {
  const peerPublicKey = await getSubtle().importKey(
    "jwk",
    peerPublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  return getSubtle().deriveKey(
    { name: "ECDH", public: peerPublicKey },
    privateKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function wrapRoomKeyForPeer(
  roomKey: CryptoKey,
  peerPublicJwk: JsonWebKey
): Promise<{ pub_jwk: JsonWebKey; iv: string; wrapped_key: string }> {
  const ephemeral = await generateEcdhKeyPair();
  const sharedKey = await deriveSharedAesKey(ephemeral.privateKey, peerPublicJwk);
  const rawRoomKey = await getSubtle().exportKey("raw", roomKey);
  const iv = randomIvBuffer();
  const wrapped = await getSubtle().encrypt({ name: "AES-GCM", iv }, sharedKey, rawRoomKey);
  return {
    pub_jwk: await exportPublicKeyJwk(ephemeral.publicKey),
    iv: bytesToBase64Url(new Uint8Array(iv)),
    wrapped_key: bytesToBase64Url(new Uint8Array(wrapped)),
  };
}

export async function unwrapRoomKeyFromPeer(
  privateKey: CryptoKey,
  peerPublicJwk: JsonWebKey,
  ivB64: string,
  wrappedKeyB64: string
): Promise<CryptoKey> {
  const sharedKey = await deriveSharedAesKey(privateKey, peerPublicJwk);
  const iv = base64UrlToArrayBuffer(ivB64);
  const wrapped = base64UrlToArrayBuffer(wrappedKeyB64);
  const rawRoomKey = await getSubtle().decrypt({ name: "AES-GCM", iv }, sharedKey, wrapped);
  return getSubtle().importKey("raw", rawRoomKey, { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
}