from collections import defaultdict
from fastapi import WebSocket


class ConnectionManager:
    def __init__(self):
        self.rooms: dict[str, set[WebSocket]] = defaultdict(set)

    async def connect(self, code: str, websocket: WebSocket) -> int:
        await websocket.accept()
        self.rooms[code].add(websocket)
        return len(self.rooms[code])

    def disconnect(self, code: str, websocket: WebSocket) -> int:
        if code in self.rooms:
            self.rooms[code].discard(websocket)
            if not self.rooms[code]:
                del self.rooms[code]
                return 0
            return len(self.rooms[code])
        return 0

    async def broadcast(self, code: str, message: dict) -> None:
        stale = []
        for ws in list(self.rooms.get(code, set())):
            try:
                await ws.send_json(message)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.disconnect(code, ws)

    async def close_room(self, code: str, reason: str = "ROOM_BURNED") -> None:
        sockets = list(self.rooms.pop(code, set()))
        for ws in sockets:
            try:
                await ws.send_json({"event": reason})
                await ws.close(code=1000)
            except Exception:
                pass