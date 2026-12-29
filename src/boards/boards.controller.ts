import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { parseBody, uuid } from '../common/body.ts';
import { CsrfGuard, CurrentUser, SessionGuard } from '../common/guards.ts';
import { notFound } from '../common/http.ts';
import type { BoardDetail, BoardDto, UserRow } from '../common/types.ts';
import { isUuid } from '../ids.ts';
import { BoardsService } from './boards.service.ts';

function uuidParam(id: string): string {
  if (!isUuid(id)) throw notFound();
  return id;
}

const CreateBoard = z.object({ name: z.string(), description: z.string().nullable().optional() });
const UpdateBoard = z.object({ name: z.string().optional(), description: z.string().nullable().optional() });
const AddPhotoToBoard = z.object({ photo_id: uuid });

@Controller('api/boards')
@UseGuards(SessionGuard)
export class BoardsController {
  constructor(private readonly boards: BoardsService) {}

  @Get()
  list(@CurrentUser() user: UserRow): Promise<BoardDto[]> {
    return this.boards.list(user.id);
  }

  @Post()
  @UseGuards(CsrfGuard)
  create(@CurrentUser() user: UserRow, @Body() raw: unknown): Promise<BoardDto> {
    const body = parseBody(raw, CreateBoard);
    return this.boards.create(user.id, body.name, body.description);
  }

  @Get(':id')
  detail(@CurrentUser() user: UserRow, @Param('id') id: string): Promise<BoardDetail> {
    return this.boards.detail(user.id, uuidParam(id));
  }

  @Patch(':id')
  @UseGuards(CsrfGuard)
  update(
    @CurrentUser() user: UserRow,
    @Param('id') id: string,
    @Body() raw: unknown,
  ): Promise<BoardDto> {
    const body = parseBody(raw, UpdateBoard);
    return this.boards.update(user.id, uuidParam(id), body.name, body.description);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CsrfGuard)
  async remove(@CurrentUser() user: UserRow, @Param('id') id: string): Promise<void> {
    await this.boards.remove(user.id, uuidParam(id));
  }

  @Post(':id/photos')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CsrfGuard)
  async addPhoto(
    @CurrentUser() user: UserRow,
    @Param('id') id: string,
    @Body() raw: unknown,
  ): Promise<void> {
    const body = parseBody(raw, AddPhotoToBoard);
    await this.boards.addPhoto(user.id, uuidParam(id), body.photo_id);
  }

  @Delete(':id/photos/:photo_id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CsrfGuard)
  async removePhoto(
    @CurrentUser() user: UserRow,
    @Param('id') id: string,
    @Param('photo_id') photoId: string,
  ): Promise<void> {
    await this.boards.removePhoto(user.id, uuidParam(id), uuidParam(photoId));
  }
}
