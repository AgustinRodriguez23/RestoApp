/**
 * Las migraciones contra un PostgreSQL REAL. Comprueban que:
 * - en una base vacía dejan exactamente el esquema que describen las entidades: si alguien cambia una entidad y
 *   se olvida de generar la migración, esto falla (y CI con él);
 * - se pueden revertir del todo y volver a aplicar;
 * - en una base de antes de las migraciones (las tablas las creaba synchronize) quedan registradas sin tocar los datos.
 *
 * Cómo correrlas:  npm run infra:up  y después  npm run test:integration
 * Cada caso usa su propio schema temporal (it_mig_...), que se borra al final.
 */
import { ConfigService } from '@nestjs/config';
import { DataSource, DataSourceOptions } from 'typeorm';
import { typeOrmOptions } from '../database.config';
import { migrations } from './index';

const PREFIX = `it_mig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const ALL = ['InitialSchema1761700000000', 'ReservationOwner1795600000000'];

describe('migraciones de reservations-service (PostgreSQL real)', () => {
  let admin: DataSource;
  const opened: DataSource[] = [];
  const schemas: string[] = [];

  /** Las mismas opciones que usa la app, en otro schema y sin aplicar nada al conectar. */
  function options(schema: string): DataSourceOptions {
    process.env.DB_SCHEMA = schema;
    return { ...typeOrmOptions(new ConfigService()), migrationsRun: false } as DataSourceOptions;
  }

  async function connect(schema: string, overrides: Partial<DataSourceOptions> = {}): Promise<DataSource> {
    if (!schemas.includes(schema)) {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      schemas.push(schema);
    }
    const ds = await new DataSource({ ...options(schema), ...overrides } as DataSourceOptions).initialize();
    opened.push(ds);
    return ds;
  }

  /** Lo que TypeORM cambiaría para que la base coincida con las entidades. Vacío = coinciden. */
  async function pendingChanges(ds: DataSource): Promise<string[]> {
    const sql = await ds.driver.createSchemaBuilder().log();
    return sql.upQueries.map((query) => query.query);
  }

  const leftovers = (ds: DataSource, schema: string) =>
    ds.query(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_name <> 'migrations'
       UNION ALL SELECT typname FROM pg_type WHERE typnamespace = $1::regnamespace AND typtype = 'e'`,
      [schema],
    );

  beforeAll(async () => {
    const env = process.env;
    Object.assign(process.env, {
      DB_HOST: env.TEST_DB_HOST ?? 'localhost',
      DB_PORT: env.TEST_DB_PORT ?? '5434',
      DB_USER: env.TEST_DB_USER ?? 'reservations',
      DB_PASSWORD: env.TEST_DB_PASSWORD ?? 'reservations_password',
      DB_NAME: env.TEST_DB_NAME ?? 'reservations_db',
    });
    admin = await new DataSource({ ...options(''), migrations: [] }).initialize();
  });

  afterAll(async () => {
    await Promise.all(opened.filter((ds) => ds.isInitialized).map((ds) => ds.destroy()));
    for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.destroy();
  });

  it('en una base vacía crean exactamente el esquema de las entidades, con la restricción de exclusión', async () => {
    const ds = await connect(`${PREFIX}_new`);

    const applied = await ds.runMigrations();

    expect(applied.map((migration) => migration.name)).toEqual(ALL);
    expect(await pendingChanges(ds)).toEqual([]);
    const [constraint] = await ds.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'reservations_no_overlap'
       AND conrelid = 'reservations'::regclass`,
    );
    expect(constraint.def).toContain('EXCLUDE USING gist');
    expect(constraint.def).toContain('PENDING_PAYMENT');
    // Y volver a correrlas no hace nada
    expect(await ds.runMigrations()).toEqual([]);
  });

  it('se pueden revertir del todo y volver a aplicar', async () => {
    const schema = `${PREFIX}_undo`;
    const ds = await connect(schema);
    await ds.runMigrations();

    // undoLastMigration revierte de a una: se repite tantas veces como migraciones haya
    for (let i = 0; i < ALL.length; i++) await ds.undoLastMigration();

    expect(await leftovers(ds, schema)).toEqual([]);
    await ds.runMigrations();
    expect(await pendingChanges(ds)).toEqual([]);
  });

  it('en una base creada con synchronize (de antes de las migraciones) se registran sin tocar los datos', async () => {
    const schema = `${PREFIX}_legacy`;
    // Lo que hacía la app antes: el driver instalaba las extensiones y synchronize creaba las tablas
    await admin.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public');
    await admin.query('CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public');
    const legacy = await connect(schema, { migrations: [], synchronize: true });
    await legacy.query(
      `INSERT INTO reservations (restaurant_id, table_number, customer_id, party_size, starts_at, ends_at)
       VALUES ('64b7f0c2a1b2c3d4e5f60718', 1, 'c1', 2, now(), now() + interval '2 hours')`,
    );
    await legacy.destroy();

    const ds = await connect(schema);
    const applied = await ds.runMigrations();

    expect(applied.map((migration) => migration.name)).toEqual(ALL);
    expect(await pendingChanges(ds)).toEqual([]);
    expect(await ds.query('SELECT customer_id FROM reservations')).toEqual([{ customer_id: 'c1' }]);
  });

  it('en una base que ya tenía la primera migración, agrega owner_id y las reservas existentes quedan con null', async () => {
    const schema = `${PREFIX}_owner`;
    // Como producción antes de este cambio: solo la migración inicial, con una reserva
    const old = await connect(schema, { migrations: migrations.slice(0, 1) });
    await old.runMigrations();
    await old.query(
      `INSERT INTO reservations (restaurant_id, table_number, customer_id, party_size, starts_at, ends_at)
       VALUES ('64b7f0c2a1b2c3d4e5f60718', 1, 'c1', 2, now(), now() + interval '2 hours')`,
    );
    await old.destroy();

    const ds = await connect(schema);
    const applied = await ds.runMigrations();

    expect(applied.map((migration) => migration.name)).toEqual([ALL[1]]);
    expect(await pendingChanges(ds)).toEqual([]);
    expect(await ds.query('SELECT customer_id, owner_id FROM reservations')).toEqual([{ customer_id: 'c1', owner_id: null }]);
  });
});
