import 'reflect-metadata';
import { RequestMethod, type NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { AppModule } from './app-module';
import {
  AuditActions,
  AuditAttemptGuard,
  AuditExceptionFilter,
  PropertyAccessGuard,
} from './audit/audit-http';
import { apiPrefix, parsePort } from './environment';
import { metricsPath } from './shared/metrics';
import { JwtGuard, RolesGuard } from './shared/auth-guards';
import { SharedModule } from './shared/shared-module';

export async function createApp(options: NestApplicationOptions = {}) {
  const app = await NestFactory.create(AppModule, {
    abortOnError: false,
    bufferLogs: options.logger === undefined,
    ...options,
  });
  SharedModule.configure(app, options);
  app.useGlobalGuards(
    app.get(AuditAttemptGuard),
    app.get(JwtGuard),
    app.get(PropertyAccessGuard),
    app.get(RolesGuard),
  );
  app.useGlobalInterceptors(app.get(AuditActions));
  app.useGlobalFilters(app.get(AuditExceptionFilter));
  app.setGlobalPrefix(apiPrefix, {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: metricsPath, method: RequestMethod.GET },
    ],
  });

  return app;
}

async function bootstrap() {
  if (existsSync('.env')) loadEnvFile();

  const port = parsePort(process.env.PORT);
  const app = await createApp();
  app.enableShutdownHooks();
  await app.listen(port);
}

if (require.main === module) void bootstrap();
