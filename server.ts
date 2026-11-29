import dotenv from 'dotenv';
import { createApp } from './src/app.ts';
import { attachRealtimeServer } from './src/lib/realtime.ts';

dotenv.config();

async function startServer() {
  const app = createApp({ serveStatic: true });
  const PORT = Number(process.env.PORT || 3000);

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`KasirKita POS server running on http://0.0.0.0:${PORT}`);
  });
  attachRealtimeServer(server);
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
