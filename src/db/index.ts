import { neonConfig, Pool as NeonPool } from '@neondatabase/serverless';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzleNode } from 'drizzle-orm/node-postgres';
import { Pool as PgPool } from 'pg';
import ws from 'ws';
import * as schema from './schema.ts';

type UnifiedDb = ReturnType<typeof drizzleNode<typeof schema>>;
type UnifiedPool = PgPool | NeonPool;

declare global {
  var _postgresPool: UnifiedPool | undefined;
  var _kasirkitaDb: UnifiedDb | undefined;
}

function resolveConnectionUrl(): string | undefined {
  const raw = process.env.DATABASE_URL?.trim() || process.env.POSTGRES_URL?.trim();
  return raw || undefined;
}

function shouldUseNeonDriver(connectionUrl: string | undefined): boolean {
  if (!connectionUrl) return false;
  if (process.env.USE_NEON_SERVERLESS === '1') return true;
  return connectionUrl.includes('neon.tech') || connectionUrl.includes('neon.');
}

function shouldUseSsl(connectionUrl: string | undefined): boolean | { rejectUnauthorized: false } {
  if (!connectionUrl) return false;
  if (connectionUrl.includes('localhost') || connectionUrl.includes('127.0.0.1') || connectionUrl.includes('sslmode=disable')) {
    return false;
  }
  return { rejectUnauthorized: false };
}

export const createDbAndPool = (): { pool: UnifiedPool; db: UnifiedDb } => {
  if (global._postgresPool && global._kasirkitaDb) {
    return { pool: global._postgresPool, db: global._kasirkitaDb };
  }

  const connectionUrl = resolveConnectionUrl();
  const isServerlessRuntime = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

  if (connectionUrl && shouldUseNeonDriver(connectionUrl)) {
    neonConfig.webSocketConstructor = ws;
    const neonPool = new NeonPool({
      connectionString: connectionUrl,
      max: isServerlessRuntime ? 3 : 10,
      connectionTimeoutMillis: 15000,
    });
    neonPool.on('error', (err: unknown) => {
      console.error('Unexpected error on idle Neon pool client:', err);
    });
    global._postgresPool = neonPool;
    global._kasirkitaDb = drizzleNeon(neonPool, { schema }) as unknown as UnifiedDb;
    return { pool: global._postgresPool, db: global._kasirkitaDb };
  }

  const pgPool = connectionUrl
    ? new PgPool({
        connectionString: connectionUrl,
        max: isServerlessRuntime ? 3 : 10,
        connectionTimeoutMillis: 15000,
        ssl: shouldUseSsl(connectionUrl),
      })
    : new PgPool({
        host: process.env.SQL_HOST,
        port: process.env.SQL_PORT ? Number(process.env.SQL_PORT) : 5432,
        user: process.env.SQL_USER,
        password: process.env.SQL_PASSWORD,
        database: process.env.SQL_DB_NAME,
        max: 10,
        connectionTimeoutMillis: 15000,
      });

  pgPool.on('error', (err) => {
    console.error('Unexpected error on idle SQL pool client:', err);
  });

  global._postgresPool = pgPool;
  global._kasirkitaDb = drizzleNode(pgPool, { schema });
  return { pool: global._postgresPool, db: global._kasirkitaDb };
};

export const createPool = () => createDbAndPool().pool;

const { pool, db } = createDbAndPool();

export { db, pool };
