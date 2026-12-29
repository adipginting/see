import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { MAX_UPLOAD_BYTES } from '../common/limits.ts';
import { CsrfGuard, CurrentUser, SessionGuard } from '../common/guards.ts';
import { notFound } from '../common/http.ts';
import type { PhotoDto, UserRow } from '../common/types.ts';
import { isUuid } from '../ids.ts';
import { PhotosService } from './photos.service.ts';

function uuidParam(id: string): string {
  if (!isUuid(id)) throw notFound();
  return id;
}

@Controller('api/photos')
@UseGuards(SessionGuard)
export class PhotosController {
  constructor(private readonly photos: PhotosService) {}

  @Get()
  feed(
    @CurrentUser() user: UserRow,
    @Query('limit') limit?: string,
  ): Promise<PhotoDto[]> {
    return this.photos.feed(user.id, limit === undefined ? undefined : Number(limit));
  }

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(CsrfGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    }),
  )
  upload(
    @CurrentUser() user: UserRow,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: { visibility?: string },
  ): Promise<PhotoDto> {
    return this.photos.upload(user, file, body?.visibility ?? 'community');
  }

  @Get(':id')
  detail(@CurrentUser() user: UserRow, @Param('id') id: string): Promise<PhotoDto> {
    return this.photos.detail(user.id, uuidParam(id));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CsrfGuard)
  async remove(@CurrentUser() user: UserRow, @Param('id') id: string): Promise<void> {
    await this.photos.remove(user, uuidParam(id));
  }
}
