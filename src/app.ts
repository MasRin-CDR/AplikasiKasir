import cors from 'cors';
import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAllowedCorsOrigins, validateProductionSecurityConfig } from './lib/security.ts';
import { getAuthMode, isAddressAllowed, parseOpenLanCidrs } from './lib/accessMode.ts';
import { createOpenLanRateLimiter } from './lib/rateLimit.ts';
import { apiRouter } from './routes/api.ts';

if (process.env.VERCEL !== '1') {
  dotenv.config();
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export interface CreateAppOptions {
  serveStatic?: boolean;
}

export function isOriginAllowedForRequest(
  req: { headers: Request['headers'] },
  origin: string,
  configuredOrigins: string[]
): boolean {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  // Exact match against explicit allowlist (CORS_ALLOWED_ORIGINS, APP_BASE_URL, APP_URL, VERCEL_URL)
  if (configuredOrigins.includes(parsedOrigin.origin)) {
    return true;
  }

  // Same-origin match against incoming Host / X-Forwarded-Host
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
  const host = (forwardedHost || String(req.headers.host || '')).toLowerCase();
  if (host && parsedOrigin.host.toLowerCase() === host) {
    return true;
  }

  // In non-production development/test, allow loopback origins on explicit localhost ports
  if (process.env.NODE_ENV !== 'production') {
    const h = parsedOrigin.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1') {
      return true;
    }
  }

  return false;
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  validateProductionSecurityConfig();
  const authMode = getAuthMode();

  const serveStatic = options.serveStatic ?? true;
  const app = express();
  const allowedOrigins = getAllowedCorsOrigins();
  const openLanNetworks = authMode === 'disabled' ? parseOpenLanCidrs(process.env.OPEN_LAN_CIDRS) : [];
  const openLanRateLimiter = authMode === 'disabled' ? createOpenLanRateLimiter() : null;

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Security headers compatible with AI Studio iframe, Vercel & camera/PWA requirements
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');
    res.setHeader('X-XSS-Protection', '0');
    next();
  });

  app.use((req, res, next) => {
    if (authMode !== 'disabled' || isAddressAllowed(req.socket.remoteAddress, openLanNetworks)) {
      return next();
    }
    return res.status(403).json({ error: 'Akses mode OPEN_LAN hanya tersedia dari jaringan LAN/VPN yang diizinkan.' });
  });

  // Strict CORS guard for /api (never uses wildcard '*' on authenticated endpoints)
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !isOriginAllowedForRequest(req, origin, allowedOrigins)) {
      res.setHeader('Vary', 'Origin');
      return res.status(403).json({ error: 'Origin tidak diizinkan oleh kebijakan CORS.' });
    }
    return next();
  });

  if (openLanRateLimiter) app.use('/api', openLanRateLimiter);

  app.use(
    '/api',
    cors((req, callback) => {
      const origin = req.headers.origin;
      if (!origin) {
        return callback(null, { origin: false, credentials: true });
      }
      const allowed = isOriginAllowedForRequest(req, origin, allowedOrigins);
      return callback(null, {
        origin: allowed ? origin : false,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: [
          'Content-Type',
          'Authorization',
          'X-Requested-With',
          'X-POS-Device-ID',
          'X-POS-Device-Name',
          'X-POS-Device-Type',
        ],
        exposedHeaders: ['RateLimit', 'RateLimit-Policy', 'Retry-After'],
      });
    })
  );

  app.use(express.json({ limit: '12mb' }));

  // API Routes
  app.use('/api', apiRouter);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
  });

  if (serveStatic) {
    // PWA Manifest & Service Worker (served from root scope)
    app.get('/manifest.webmanifest', (_req, res) => {
      res.type('application/manifest+json');
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(ROOT_DIR, 'public', 'manifest.webmanifest'));
    });

    app.get('/sw.js', (_req, res) => {
      res.type('application/javascript');
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(ROOT_DIR, 'public', 'sw.js'));
    });

    // Core 3-file Vanilla Frontend assets
    app.get('/style.css', (_req, res) => {
      res.type('text/css');
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(ROOT_DIR, 'style.css'));
    });

    app.get('/script.js', (_req, res) => {
      res.type('application/javascript');
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(ROOT_DIR, 'script.js'));
    });

    // Static Vendor JS & Product Images & Icons
    app.use(
      '/vendor',
      express.static(path.join(ROOT_DIR, 'public', 'vendor'), {
        maxAge: '7d',
      })
    );

    app.use(
      '/src/assets',
      express.static(path.join(ROOT_DIR, 'src', 'assets'), {
        maxAge: '7d',
      })
    );

    app.use(
      express.static(path.join(ROOT_DIR, 'public'), {
        maxAge: '1h',
        index: false,
      })
    );

    // Root & SPA fallback to index.html
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
      }
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(path.join(ROOT_DIR, 'index.html'));
    });
  }

  // Centralized error boundary so malformed JSON or middleware errors return JSON cleanly
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      return res.status(400).json({ error: 'Format payload JSON tidak valid.' });
    }
    console.error('Unhandled Express error:', err);
    return res.status(500).json({ error: 'Terjadi kesalahan internal server.' });
  });

  return app;
}
