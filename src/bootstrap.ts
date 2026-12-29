import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express from 'express';
import { AppModule } from './app.module.ts';
import type { CoreOptions } from './config.module.ts';
import { MAX_UPLOAD_BYTES } from './common/limits.ts';
import { log } from './log.ts';

export interface AppOverrides {
  /** Replace request logging (tests pass a no-op). */
  requestLogging?: boolean;
}

/** Create the Nest HTTP application. */
export async function createApp(
  options: CoreOptions = {},
  overrides: AppOverrides = {},
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(await AppModule.forRoot(options), {
    bodyParser: false,
    logger: ['error', 'warn'],
  });

  app.disable('x-powered-by');
  // `cookies` for the session/CSRF guards and the logout handler.
  app.use(cookieParser());
  // JSON/urlencoded bodies for the API; multipart is parsed by Multer in the
  // upload controller and capped there (MAX_UPLOAD_BYTES).
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  if (overrides.requestLogging ?? true) {
    app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
      const started = performance.now();
      res.on('finish', () => {
        log.info(
          { method: req.method, path: req.path, status: res.statusCode, ms: Math.round(performance.now() - started) },
          'request',
        );
      });
      next();
    });
  }

  return app;
}

export { MAX_UPLOAD_BYTES };
