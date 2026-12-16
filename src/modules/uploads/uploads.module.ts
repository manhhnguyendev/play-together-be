import { Module } from '@nestjs/common';
import { OrphanSweepService } from './orphan-sweep.service';
import { UploadsController } from './uploads.controller';

@Module({
  controllers: [UploadsController],
  providers: [OrphanSweepService],
  exports: [OrphanSweepService],
})
export class UploadsModule {}
