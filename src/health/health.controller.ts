import { Controller, Get, HttpCode, HttpStatus, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { DATABASE_POOL, ping, type Pool } from '../database/db.ts';
import { log } from '../log.ts';

@Controller()
export class HealthController {
  constructor(@Inject(DATABASE_POOL) private readonly db: Pool) {}

  /** Liveness: is the process up? */
  @Get('healthz')
  @HttpCode(HttpStatus.OK)
  healthz(@Res() res: Response): void {
    res.status(HttpStatus.OK).end();
  }

  /** Readiness: can we serve traffic (database reachable)? */
  @Get('readyz')
  async readyz(@Res() res: Response): Promise<void> {
    try {
      await ping(this.db);
      res.status(HttpStatus.OK).end();
    } catch (e) {
      log.warn({ err: e }, 'readiness check failed');
      res.status(HttpStatus.SERVICE_UNAVAILABLE).end();
    }
  }
}
