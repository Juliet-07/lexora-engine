import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import * as fs from 'fs';
import { join } from 'path';
import { NestExpressApplication } from '@nestjs/platform-express';
import { IoAdapter } from '@nestjs/platform-socket.io';
import * as express from 'express';
import { installDefaultTimezone } from './common/utils/timezone.util';

import {
  STORAGE_ROOT,
  STORAGE_ROOT_SOURCE,
  uploadsPath,
} from './common/upload/storage-paths';
// Dates printed by the server (emails, PDFs, notifications) use the platform
// time zone rather than the host's UTC.
installDefaultTimezone();

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log', 'debug'],
  });

  const configService = app.get(ConfigService);
  const port = configService.get<number>('app.port', 3000);
  const appName = configService.get<string>('app.name', 'Lexora Engine');
  const nodeEnv = configService.get<string>('app.nodeEnv', 'development');

  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true, limit: '15mb' }));

  // ─── Real-time (Socket.IO) ──────────────────────────────────
  // Explicit, rather than relying on Nest's default — this is the
  // platform's first WebSocket gateway (RealtimeGateway, for the
  // board portal's live notifications/messaging), so there's no
  // prior setup to fall back on.
  app.useWebSocketAdapter(new IoAdapter(app));

  // ─── Global Prefix ──────────────────────────────────────────
  app.setGlobalPrefix('api');

  // ─── CORS ───────────────────────────────────────────────────
  app.enableCors({
    origin: nodeEnv === 'production' ? [] : '*',
    allowedHeaders: ['Content-Type', 'Authorization'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  // ─── Global Validation Pipe ─────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const uploadDirs = [
    uploadsPath('onboarding'),
    uploadsPath('avatars'),
    uploadsPath('engagement'),
    uploadsPath('engagement', 'signed'),
    uploadsPath('employee', 'onboarding'),
    uploadsPath('employee', 'certificates'),
    uploadsPath('employee', 'documents'),
    uploadsPath('disputes', 'documents'),
    uploadsPath('learning', 'courses'),
    uploadsPath('leave', 'documents'),
    uploadsPath('grc', 'meetings', 'board-pack'),
    uploadsPath('super-admin', 'media'),
    uploadsPath('hr', 'notices'),
  ];
  for (const dir of uploadDirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  app.useStaticAssets(uploadsPath(), {
    prefix: '/uploads',
  });

  // ─── Swagger Documentation ──────────────────────────────────
  if (nodeEnv !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle(appName)
      .setDescription('LEXORA API DOCUMENTATION')
      .setVersion('1.0')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          name: 'Authorization',
          in: 'header',
        },
        'bearerAuth',
      )
      .addTag('Auth', 'Authentication & User Management')
      .addTag(
        'SuperAdmin',
        'Super Admin System | Manages Tenants, Subscriptions, General System Settings',
      )
      .addTag('Tenant', 'Tenant Management System')
      .addTag('KYC / AML', 'KYC submission, risk scoring, screening')
      .addTag('HR', 'Employement Management, Payroll, Leave Management')
      .addTag('CRM', 'Pipeline Management, Projects, Billing')
      .build();

    const document = SwaggerModule.createDocument(app, swaggerConfig);

    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
        tagsSorter: 'alpha',
        operationsSorter: 'alpha',
        docExpansion: 'none',
        // filter: true,
        showExtensions: true,
      },
      customSiteTitle: `${appName} — API Docs`,
      customCss: `
        .swagger-ui .topbar { background-color: #1a1a2e; }
        .swagger-ui .topbar .download-url-wrapper { display: none; }
        .swagger-ui .info .title { color: #1a1a2e; }
      `,
    });

    logger.log(
      `📚 Swagger docs available at: http://localhost:${port}/api/docs`,
    );
  }

  // Large documents on slow connections can take a while to arrive. Node
  // drops any request still in flight after 5 minutes by default, which
  // would cut such an upload off part-way; allow up to 30.
  const http = app.getHttpServer();
  http.requestTimeout = 30 * 60 * 1000;
  http.headersTimeout = 60 * 1000;

  await app.listen(port);
  logger.log(`🗄️  File storage: ${STORAGE_ROOT} (${STORAGE_ROOT_SOURCE})`);
  if (STORAGE_ROOT_SOURCE === 'legacy-in-app') {
    logger.warn(
      'Uploads are still stored inside the application folder. Set STORAGE_ROOT in .env (e.g. /home/<user>/lexora-storage) and move the uploads/ and private-uploads/ folders there — see deploy/STORAGE.md.',
    );
  }
  logger.log(`🚀 ${appName} running on http://localhost:${port}/api`);
  logger.log(`🌍 Environment: ${nodeEnv}`);
}

bootstrap();
