/**
 * Utilidades para las pruebas de integración. Necesitan un PostgreSQL 17
 * DESECHABLE con un superusuario: crean y borran bases de datos.
 *
 *   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { DatabaseService } from '../../src/database/database.service';

export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const APP_ROLE = 'facturacion_app_test';
export const APP_PASSWORD = 'app-test';

export interface TestDatabase {
  name: string;
  host: string;
  port: number;
  adminUser: string;
  adminPassword: string;
}

const SQL = (file: string) =>
  // Las líneas con meta-comandos de psql (\echo) no son SQL
  readFileSync(join(__dirname, '../../database', file), 'utf8').replace(
    /^\\.*$/gm,
    '',
  );

export async function withClient<T>(
  db: TestDatabase | 'maintenance',
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const url = new URL(ADMIN_URL!);
  if (db !== 'maintenance') url.pathname = `/${db.name}`;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export const runSql = (db: TestDatabase, file: string) =>
  withClient(db, (c) => c.query(SQL(file)));

/** Base nueva con el esquema original (sin migraciones). */
export async function createDatabase(prefix: string): Promise<TestDatabase> {
  const url = new URL(ADMIN_URL!);
  const db: TestDatabase = {
    name: `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
    host: url.hostname,
    port: Number(url.port || 5432),
    adminUser: decodeURIComponent(url.username),
    adminPassword: decodeURIComponent(url.password),
  };
  await withClient('maintenance', (c) => c.query(`CREATE DATABASE ${db.name}`));
  await withClient(db, (c) =>
    c.query(
      'CREATE SCHEMA extensions; CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;',
    ),
  );
  await runSql(db, 'init.sql');
  return db;
}

/** Rol de aplicación sin privilegios, como el que exige RLS. */
export async function createAppRole(db: TestDatabase): Promise<void> {
  await withClient(db, (c) =>
    c.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
          CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA public, extensions TO ${APP_ROLE};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public, extensions TO ${APP_ROLE};
    `),
  );
}

export async function dropDatabase(db: TestDatabase | undefined) {
  if (!db) return;
  await withClient('maintenance', (c) =>
    c.query(`DROP DATABASE IF EXISTS ${db.name} WITH (FORCE)`),
  );
}

/** DatabaseService real apuntando a la base de prueba. */
export async function connectService(
  db: TestDatabase,
  options: { rls: boolean; asAdmin?: boolean },
): Promise<DatabaseService> {
  const useApp = options.rls && !options.asAdmin;
  const config: Record<string, unknown> = {
    'database.host': db.host,
    'database.port': db.port,
    'database.name': db.name,
    'database.user': useApp ? APP_ROLE : db.adminUser,
    'database.password': useApp ? APP_PASSWORD : db.adminPassword,
    'database.ssl': 'false',
    'database.rls': options.rls,
  };
  const service = new DatabaseService({
    get: (key: string, def?: unknown) => config[key] ?? def,
  } as any);
  await service.onModuleInit();
  return service;
}
