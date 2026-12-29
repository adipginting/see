import {
  ExecutionContext,
  Injectable,
  Module,
  PayloadTooLargeException,
  type CallHandler,
  type DynamicModule,
  type NestInterceptor,
} from '@nestjs/common';
import { catchError, throwError, type Observable } from 'rxjs';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { AdminModule } from './admin/admin.module.ts';
import { isPayloadTooLarge } from './common/problem.filter.ts';
import { AuthModule } from './auth/auth.module.ts';
import { BoardsModule } from './boards/boards.module.ts';
import { ProblemFilter } from './common/problem.filter.ts';
import { CoreModule, type CoreOptions } from './config.module.ts';
import { HealthModule } from './health/health.module.ts';
import { MediaModule } from './media/media.module.ts';
import { PhotosModule } from './photos/photos.module.ts';
import { ShareModule } from './share/share.module.ts';
import { UsersModule } from './users/users.module.ts';

/**
 * Multer's file-size limit surfaces as a plain MulterError (413 mapping).
 * Normalising it here keeps the error filter a pure exception-to-problem map.
 */
@Injectable()
class PayloadTooLargeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((err: unknown) => {
        if (isPayloadTooLarge(err)) {
          return throwError(() => new PayloadTooLargeException());
        }
        return throwError(() => err);
      }),
    );
  }
}

/**
 * Root module. Pass `{ config, pool, storage }` to build an app in tests
 * against a pre-configured database and media directory.
 */
@Module({})
export class AppModule {
  static async forRoot(core: CoreOptions = {}): Promise<DynamicModule> {
    return {
      module: AppModule,
      imports: [
        await CoreModule.forRoot(core),
        HealthModule,
        AuthModule,
        UsersModule,
        AdminModule,
        PhotosModule,
        MediaModule,
        BoardsModule,
        ShareModule,
      ],
      providers: [
        { provide: APP_FILTER, useClass: ProblemFilter },
        { provide: APP_INTERCEPTOR, useClass: PayloadTooLargeInterceptor },
      ],
    };
  }
}
