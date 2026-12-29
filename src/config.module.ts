import { Global, Module } from '@nestjs/common';
import { loadConfig, type Config } from './config.ts';
import { DATABASE_POOL, connect, migrate, type Pool } from './database/db.ts';
import { Storage } from './storage.ts';

/** DI token for the immutable Config. */
export const APP_CONFIG = Symbol('APP_CONFIG');
/** DI token for the Storage. */
export const APP_STORAGE = Symbol('APP_STORAGE');

export interface CoreOptions {
  config?: Config;
  pool?: Pool;
  storage?: Storage;
}

/** Provides Config, the Postgres pool and Storage to every module. */
@Global()
@Module({})
export class CoreModule {
  static async forRoot(options: CoreOptions = {}) {
    const config = options.config ?? loadConfig();
    const pool = options.pool ?? (await connect(config.databaseUrl));
    await migrate(pool);
    const storage = options.storage ?? (await Storage.create(config.mediaRoot, config.r2));

    return {
      module: CoreModule,
      global: true,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: DATABASE_POOL, useValue: pool },
        { provide: APP_STORAGE, useValue: storage },
      ],
      exports: [APP_CONFIG, DATABASE_POOL, APP_STORAGE],
    };
  }
}
