import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { createLogger } from './observability/json-logger';

async function bootstrap() {
  // bufferLogs: los logs del arranque esperan a que esté listo el logger JSON
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(createLogger('tabs-service'));

  configureApp(app);
  app.enableShutdownHooks();

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Tabs Service')
    .setDescription('La cuenta de cada mesa: lo que se consumió, la seña descontada y el código para pagar con QR.')
    .setVersion('0.1.0')
    .addBearerAuth()
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, swaggerConfig));

  const port = Number(process.env.PORT ?? 3006);
  await app.listen(port);
  Logger.log(`tabs-service escuchando en http://localhost:${port} (Swagger en /docs)`, 'Bootstrap');
}

bootstrap().catch((error: unknown) => {
  Logger.error(`No se pudo iniciar: ${error instanceof Error ? error.message : String(error)}`, undefined, 'Bootstrap');
  process.exit(1);
});
