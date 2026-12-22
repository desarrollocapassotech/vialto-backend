import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { EmailModule } from '../../shared/email/email.module';
import { AutoservicioController } from './autoservicio.controller';
import { AutoservicioService } from './autoservicio.service';
import { AutoservicioCronService } from './autoservicio-cron.service';
import { MetaCapiService } from './meta-capi.service';
import { PosthogService } from './posthog.service';
import { SoloLecturaInterceptor } from './solo-lectura.interceptor';

@Module({
  imports: [EmailModule],
  controllers: [AutoservicioController],
  providers: [
    AutoservicioService,
    AutoservicioCronService,
    MetaCapiService,
    PosthogService,
    { provide: APP_INTERCEPTOR, useClass: SoloLecturaInterceptor },
  ],
  exports: [AutoservicioService],
})
export class AutoservicioModule {}
