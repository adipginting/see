import { Module } from '@nestjs/common';
import { ShareController } from './share.controller.ts';
import { ShareService } from './share.service.ts';

@Module({
  controllers: [ShareController],
  providers: [ShareService],
})
export class ShareModule {}
