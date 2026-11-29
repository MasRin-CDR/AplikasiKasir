import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../src/app.ts';

const app = createApp({ serveStatic: false });

export default function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.url && !req.url.startsWith('/api')) {
    req.url = `/api${req.url.startsWith('/') ? req.url : `/${req.url}`}`;
  }
  return app(req as unknown as Parameters<typeof app>[0], res as unknown as Parameters<typeof app>[1]);
}
