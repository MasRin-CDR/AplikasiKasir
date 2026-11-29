import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

let realtimeServer: WebSocketServer | null = null;

export function attachRealtimeServer(server: Server) {
  realtimeServer = new WebSocketServer({ server, path: '/realtime' });
  realtimeServer.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() }));
  });
  return realtimeServer;
}

export function broadcastRealtime(event: Record<string, unknown>) {
  if (!realtimeServer) return;
  const payload = JSON.stringify(event);
  realtimeServer.clients.forEach((socket) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(payload);
  });
}
