import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller.ts';
import { MeController } from './me.controller.ts';

@Module({ controllers: [AuthController, MeController] })
export class AuthModule {}
