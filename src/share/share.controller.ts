import { Body, Controller, Get, Param, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { parseBody, uuid } from '../common/body.ts';
import { CsrfGuard, CurrentUser, SessionGuard } from '../common/guards.ts';
import type { ShareLinkResponse, ShareView, UserRow } from '../common/types.ts';
import { ShareService } from './share.service.ts';

const CreateShareLink = z.object({ scope: z.string(), id: uuid });

@Controller()
export class ShareController {
  constructor(private readonly share: ShareService) {}

  @Post('api/share-links')
  @UseGuards(SessionGuard, CsrfGuard)
  create(@CurrentUser() user: UserRow, @Body() raw: unknown): Promise<ShareLinkResponse> {
    const body = parseBody(raw, CreateShareLink);
    return this.share.create(user.id, body.scope, body.id);
  }

  @Get('api/share/:token')
  view(@Param('token') token: string): Promise<ShareView> {
    return this.share.view(token);
  }

  /** Token-scoped derivative bytes for the public share view. */
  @Get('s/:token/:aa/:sha/:file')
  async media(
    @Param('token') token: string,
    @Param('sha') sha: string,
    @Param('file') file: string,
    @Res() res: Response,
  ): Promise<void> {
    const bytes = await this.share.media(token, sha, file);
    res
      .status(200)
      .set({
        'Content-Type': 'image/webp',
        // Short TTL: the bytes are immutable, but the token can be revoked.
        'Cache-Control': 'private, max-age=300',
      })
      .send(Buffer.from(bytes));
  }
}
