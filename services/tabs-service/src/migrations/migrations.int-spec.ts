/**
 * Las migraciones contra un PostgreSQL REAL. Comprueban que:
 * - en una base vacía dejan exactamente el esquema que describen las entidades: si alguien cambia una entidad y
 *   se olvida de generar la migración, esto falla (y CI con él);
 * - se pueden revertir del todo y volver a aplicar.
 *
 * Cómo correrlas:  npm run infra:up  y después  npm run test:integration
 * Cada caso usa su propio schema temporal (it_mig_...), que se borra al final.
 */
import { ConfigService } from '@nestjs/config';
import { DataSource, DataSourceOptions } from 'typeorm';
import { typeOrmOptions } from '../database.config';
import { migrations } from './index';

const PREFIX = `it_mig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const ALL = migrations.map((migration) => migration.name);

describe('migraciones de tabs-service (PostgreSQL real)', () => {
  let admin: DataSource;
  const opened: DataSource[] = [];
  const schemas: string[] = [];

  /** Las mismas opciones que usa la app, en otro schema y sin aplicar nada al conectar. */
  function options(schema: string): DataSourceOptions {
    process.env.DB_SCHEMA = schema;
    return { ...typeOrmOptions(new ConfigService()), migrationsRun: false } as DataSourceOptions;
  }

  async function connect(schema: string): Promise<DataSource> {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemas.push(schema);
    const ds = await new DataSource(options(schema)).initialize();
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
      DB_PORT: env.TEST_DB_PORT ?? '5436',
      DB_USER: env.TEST_DB_USER ?? 'tabs',
      DB_PASSWORD: env.TEST_DB_PASSWORD ?? 'tabs_password',
      DB_NAME: env.TEST_DB_NAME ?? 'tabs_db',
    });
    admin = await new DataSource({ ...options(''), migrations: [] }).initialize();
  });

  afterAll(async () => {
    await Promise.all(opened.filter((ds) => ds.isInitialized).map((ds) => ds.destroy()));
    for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.destroy();
  });

  it('en una base vacía crean exactamente el esquema de las entidades, con los índices únicos parciales', async () => {
    const ds = await connect(`${PREFIX}_new`);

    const applied = await ds.runMigrations();

    expect(applied.map((migration) => migration.name)).toEqual(ALL);
    expect(await pendingChanges(ds)).toEqual([]);
    const indexes = (await ds.query(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'tabs'`)) as { indexname: string; indexdef: string }[];
    const def = (name: string) => indexes.find((index) => index.indexname === name)?.indexdef ?? '';
    expect(def('tabs_one_active_per_table')).toMatch(/UNIQUE.*WHERE.*OPEN.*CLOSED/);
    expect(def('tabs_one_per_reservation')).toMatch(/UNIQUE.*WHERE.*CANCELLED/);
    // Y volver a correrlas no hace nada
    expect(await ds.runMigrations()).toEqual([]);
  });

  it('se pueden revertir del todo y volver a aplicar', async () => {
    const schema = `${PREFIX}_undo`;
    const ds = await connect(schema);
    await ds.runMigrations();

    for (let i = 0; i < ALL.length; i++) await ds.undoLastMigration();

    expect(await leftovers(ds, schema)).toEqual([]);
    await ds.runMigrations();
    expect(await pendingChanges(ds)).toEqual([]);
  });
});
