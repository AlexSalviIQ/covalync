from dataclasses import dataclass
from fastapi import WebSocket

MAX_WS_PER_IP = 10


@dataclass
class PeerConnection:
    websocket: WebSocket
    device_id: str
    is_owner: bool
    ip: str


class ConnectionManager:
    def __init__(self):
        self.rooms: dict[str, dict[str, PeerConnection]] = {}
        self.ip_counts: dict[str, int] = {}

    async def register(
        self,
        code: str,
        websocket: WebSocket,
        device_id: str,
        is_owner: bool,
        ip: str,
        max_devices: int,
    ) -> tuple[int, str | None]:
        room_peers = self.rooms.setdefault(code, {})
        existing = room_peers.get(device_id)

        if existing is None:
            if len(room_peers) >= max_devices:
                return 0, "room_full"
            if self.ip_counts.get(ip, 0) >= MAX_WS_PER_IP:
                return 0, "ip_limit"
        else:
            self._decrement_ip(existing.ip)
            try:
                await existing.websocket.send_json({"event": "SESSION_REPLACED"})
            except Exception:
                pass
            try:
                await existing.websocket.close(code=4009)
            except Exception:
                pass

        room_peers[device_id] = PeerConnection(
            websocket=websocket,
            device_id=device_id,
            is_owner=is_owner,
            ip=ip,
        )
        self.ip_counts[ip] = self.ip_counts.get(ip, 0) + 1
        return len(room_peers), None

    def _decrement_ip(self, ip: str) -> None:
        remaining = self.ip_counts.get(ip, 0) - 1
        if remaining <= 0:
            self.ip_counts.pop(ip, None)
        else:
            self.ip_counts[ip] = remaining

    def disconnect(self, code: str, device_id: str, websocket: WebSocket) -> int:
        room_peers = self.rooms.get(code)
        if not room_peers:
            return 0
        current = room_peers.get(device_id)
        if current and current.websocket is websocket:
            room_peers.pop(device_id, None)
            self._decrement_ip(current.ip)
        if not room_peers:
            self.rooms.pop(code, None)
            return 0
        return len(room_peers)

    async def broadcast(self, code: str, message: dict) -> None:
        room_peers = self.rooms.get(code)
        if not room_peers:
            return
        stale: list[tuple[str, WebSocket]] = []
        for device_id, peer in list(room_peers.items()):
            try:
                await peer.websocket.send_json(message)
            except Exception:
                stale.append((device_id, peer.websocket))
        for device_id, ws in stale:
            self.disconnect(code, device_id, ws)

    async def send_to_device(self, code: str, target_device_id: str, message: dict) -> bool:
        room_peers = self.rooms.get(code)
        if not room_peers:
            return False
        peer = room_peers.get(target_device_id)
        if not peer:
            return False
        try:
            await peer.websocket.send_json(message)
            return True
        except Exception:
            self.disconnect(code, target_device_id, peer.websocket)
            return False

    async def relay_key_request(self, code: str, requester_id: str, pub_jwk: dict) -> bool:
        room_peers = self.rooms.get(code)
        if not room_peers:
            return False
        candidates = [p for p in room_peers.values() if p.device_id != requester_id]
        candidates.sort(key=lambda p: not p.is_owner)
        for peer in candidates:
            ok = await self.send_to_device(
                code,
                peer.device_id,
                {"event": "KEY_REQUEST", "requester_id": requester_id, "pub_jwk": pub_jwk},
            )
            if ok:
                return True
        return False

    async def kick_guests(self, code: str) -> int:
        room_peers = self.rooms.get(code)
        if not room_peers:
            return 0
        guests = [p for p in list(room_peers.values()) if not p.is_owner]
        for peer in guests:
            try:
                await peer.websocket.send_json({"event": "ACCESS_REVOKED"})
            except Exception:
                pass
            try:
                await peer.websocket.close(code=4003)
            except Exception:
                pass
            self.disconnect(code, peer.device_id, peer.websocket)
        return len(self.rooms.get(code, {}))

    async def close_room(self, code: str, reason: str = "ROOM_BURNED") -> None:
        room_peers = self.rooms.pop(code, {})
        for peer in list(room_peers.values()):
            self._decrement_ip(peer.ip)
            try:
                await peer.websocket.send_json({"event": reason})
            except Exception:
                pass
            try:
                await peer.websocket.close(code=1000)
            except Exception:
                pass