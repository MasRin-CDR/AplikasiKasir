import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { getAuthMode, isAddressAllowed, parseOpenLanCidrs } from './accessMode.ts';

let realtimeServer: WebSocketServer | null = null;

export function attachRealtimeServer(server: Server) {
  const networks = getAuthMode() === 'disabled' ? parseOpenLanCidrs(process.env.OPEN_LAN_CIDRS) : null;
  realtimeServer = new WebSocketServer({
    server,
    path: '/realtime',
    verifyClient: ({ req }, done) => {
      if (!networks || isAddressAllowed(req.socket.remoteAddress, networks)) {
        done(true);
      } else {
        done(false, 403, 'Jaringan tidak diizinkan untuk koneksi realtime.');
      }
    },
  });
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
