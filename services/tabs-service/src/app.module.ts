import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { typeOrmOptions } from './database.config';
import { HealthController } from './health/health.controller';
import { MessagingModule } from './messaging/messaging.module';
import { TabsModule } from './tabs/tabs.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // Con `npm run dev:tabs` el directorio actual es services/tabs-service: también se lee el .env de la raíz.
      envFilePath: ['.env', '../../.env'],
    }),
    TypeOrmModule.forRootAsync({ inject: [ConfigService], useFactory: typeOrmOptions }),
    MessagingModule,
    TabsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
