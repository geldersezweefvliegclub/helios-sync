import { Module } from '@nestjs/common';
import { ImmichApiService } from './immich-api.service';
import { FotoboekWorker } from './fotoboek.worker';
import { ErrorMailService } from '../common/error-mail.service';
import { GoogleModule } from '../google/google.module';
import { HeliosModule } from '../helios/helios.module';

@Module({
  imports: [GoogleModule, HeliosModule],
  providers: [ImmichApiService, FotoboekWorker, ErrorMailService],
})
export class FotoboekModule {}
