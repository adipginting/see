import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, SessionGuard } from '../common/guards.ts';
import type { UserRow } from '../common/types.ts';
import { MediaService } from './media.service.ts';

// Media bytes. Content-addressed and immutable, but access is per-photo:
// community photos are visible to any member; private ones only to the owner.
// Unauthorized requests return 404 (not 403) so existence is not leaked.

@Controller('media/:aa/:sha')
@UseGuards(SessionGuard)
export class MediaController {
  constructor(private readonly media: MediaService) {}

  @Get()
  async original(
    @CurrentUser() user: UserRow,
    @Param('sha') sha: string,
    @Res() res: Response,
  ): Promise<void> {
    const { bytes, mime, filename } = await this.media.original(user.id, sha);
    res
      .status(200)
      .set({
        'Content-Type': mime,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Content-Disposition': `attachment; filename="${filename}"`,
      })
      .send(Buffer.from(bytes));
  }

  @Get(':file')
  async derivative(
    @CurrentUser() user: UserRow,
    @Param('sha') sha: string,
    @Param('file') file: string,
    @Res() res: Response,
  ): Promise<void> {
    const bytes = await this.media.derivative(user.id, sha, file);
    res
      .status(200)
      .set({
        'Content-Type': 'image/webp',
        // Immutable: the URL contains the content hash, so a change means a new URL.
        'Cache-Control': 'private, max-age=31536000, immutable',
        ETag: `"${sha}"`,
      })
      .send(Buffer.from(bytes));
  }
}
