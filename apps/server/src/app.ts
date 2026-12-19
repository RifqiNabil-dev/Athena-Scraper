import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  env,
  hasCustomAllowedOrigins,
  normalizeOriginValue,
  parseAllowedOrigins,
} from './config/env.js';
import { paths } from './config/paths.js';
import { apiRouter } from './routes/api.js';

export interface CreateAppOptions {
  allowedOrigins?: string[];
  strictCustomOrigins?: boolean;
  basicAuth?: string;
}

function timingSafeStringEqual(actual: string, expected: string): boolean {
  const actualDigest = crypto.createHash('sha256').update(actual, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(actualDigest, expectedDigest);
}

function parseBasicAuthCredentials(raw: string): { username: string; password: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0 || colonIdx >= trimmed.length - 1) {
    return null;
  }
  return {
    username: trimmed.slice(0, colonIdx),
    password: trimmed.slice(colonIdx + 1),
  };
}

function extractBasicAuthHeader(headerValue: string | undefined): {
  username: string;
  password: string;
} | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (!match) return null;

  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const colonIdx = decoded.indexOf(':');
    if (colonIdx < 0) return null;
    return {
      username: decoded.slice(0, colonIdx),
      password: decoded.slice(colonIdx + 1),
    };
  } catch {
    return null;
  }
}

export function createApp(options?: CreateAppOptions): express.Express {
  const app = express();

  app.disable('x-powered-by');

  // Baseline security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Strict CORS whitelist (allow requests without Origin such as curl/server-side/smoke tests)
  const configuredOrigins =
    options?.allowedOrigins ??
    (process.env.ALLOWED_ORIGINS !== undefined
      ? parseAllowedOrigins(process.env.ALLOWED_ORIGINS)
      : env.ALLOWED_ORIGINS);
  const allowedOriginsSet = new Set<string>(
    configuredOrigins
      .map((origin) => normalizeOriginValue(origin))
      .filter((origin): origin is string => Boolean(origin))
  );
  const isCustomWhitelist =
    options?.strictCustomOrigins ??
    (options?.allowedOrigins !== undefined ||
      Boolean(
        process.env.ALLOWED_ORIGINS &&
          process.env.ALLOWED_ORIGINS.split(',').some((item) => normalizeOriginValue(item) !== null)
      ) ||
      hasCustomAllowedOrigins);

  app.use((req, res, next) => {
    const rawOrigin = req.headers.origin;
    if (!rawOrigin) {
      next();
      return;
    }

    const normalizedOrigin = normalizeOriginValue(rawOrigin);
    const localPort = req.socket.localPort;
    const isSamePortLoopback =
      !isCustomWhitelist &&
      Boolean(localPort) &&
      (normalizedOrigin === `http://127.0.0.1:${localPort}` ||
        normalizedOrigin === `http://localhost:${localPort}`);

    if (!normalizedOrigin || (!allowedOriginsSet.has(normalizedOrigin) && !isSamePortLoopback)) {
      res.status(403).json({ error: 'Origin not allowed by CORS policy' });
      return;
    }

    cors({
      origin: normalizedOrigin,
      credentials: true,
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    })(req, res, next);
  });

  // Optional HTTP Basic Auth (protects Web UI & all /api/* including SSE, except GET /api/health)
  const configuredBasicAuth = parseBasicAuthCredentials(
    options?.basicAuth ?? process.env.ATHENA_BASIC_AUTH ?? env.ATHENA_BASIC_AUTH
  );

  if (configuredBasicAuth) {
    app.use((req, res, next) => {
      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        (req.path === '/api/health' || req.path === '/api/health/')
      ) {
        next();
        return;
      }

      const provided = extractBasicAuthHeader(req.headers.authorization);
      if (provided) {
        const userOk = timingSafeStringEqual(provided.username, configuredBasicAuth.username);
        const passOk = timingSafeStringEqual(provided.password, configuredBasicAuth.password);
        if (userOk && passOk) {
          next();
          return;
        }
      }

      res.setHeader('WWW-Authenticate', 'Basic realm="Athena Scraper", charset="UTF-8"');
      res.status(401).json({ error: 'Authentication required' });
    });
  }

  app.use(express.json({ limit: '5mb' }));

  app.use('/api', apiRouter);

  if (env.NODE_ENV === 'production') {
    const indexHtmlPath = path.join(paths.webDistDir, 'index.html');
    if (fs.existsSync(paths.webDistDir) && fs.existsSync(indexHtmlPath)) {
      app.use(express.static(paths.webDistDir));
      app.get('*', (req, res, next) => {
        if (req.path === '/api' || req.path.startsWith('/api/')) {
          next();
          return;
        }
        res.sendFile(indexHtmlPath);
      });
    } else {
      console.warn(
        `[athena-scraper] Warning: NODE_ENV=production but ${indexHtmlPath} was not found. Run "npm run build" first.`
      );
    }
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({ error: 'Invalid JSON payload' });
      return;
    }
    console.error('[server error]', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
