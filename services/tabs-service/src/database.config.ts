import { ConfigService } from '@nestjs/config';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { OutboxMessage } from './messaging/entities/outbox-message.entity';
import { ProcessedMessage } from './messaging/entities/processed-message.entity';
import { migrations } from './migrations';
import { TabItem } from './tabs/entities/tab-item.entity';
import { Tab } from './tabs/entities/tab.entity';

/**
 * Opciones de conexión a PostgreSQL. Las usan la app y la CLI de migraciones (data-source.ts).
 * DB_* lo define docker-compose para el contenedor; TABS_DB_* viene del .env de la raíz.
 */
export function typeOrmOptions(config: ConfigService): TypeOrmModuleOptions {
  const db = (name: string) => config.get<string>(`DB_${name}`) ?? config.get<string>(`TABS_DB_${name}`);
  const schema = db('SCHEMA') || undefined;

  return {
    type: 'postgres',
    host: db('HOST') ?? 'localhost',
    port: Number(db('PORT') ?? 5436),
    username: db('USER') ?? 'tabs',
    password: db('PASSWORD') ?? 'tabs_password',
    database: db('NAME') ?? 'tabs_db',
    // Schema propio del servicio (vacío = "public"). Los tests de integración usan uno temporal. Tiene que existir de antemano.
    schema,
    // Las migraciones escriben "tabs", no "<schema>"."tabs": con el search_path en el schema del servicio, sus tablas
    // caen ahí. public va después para seguir viendo las extensiones.
    extra: schema ? { options: `-c search_path=${schema},public` } : undefined,
    entities: [Tab, TabItem, OutboxMessage, ProcessedMessage],
    // El esquema lo definen las migraciones (src/migrations), que se aplican al arrancar; synchronize no se usa nunca.
    migrations,
    migrationsRun: true,
    // Las extensiones las crea la migración inicial (ver el comentario en payments-service).
    installExtensions: false,
    synchronize: false,
  };
}
