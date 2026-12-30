import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { WinstonModule } from 'nest-winston';
import * as winston from 'winston';
import { HeartbeatTransport } from './mqtt/heartbeat.transport';
import { APPLICATIE } from './mqtt/heartbeat.bericht';
import { maakFileTransports, seqNiveau } from './common/file-log';
import { metCronLog } from './cron/cron.log';
import { SeqTransport } from '@datalust/winston-seq';

const createLogger = () => WinstonModule.createLogger({
  level: process.env.LOGGER_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.errors({ stack: true }),
    winston.format.json(),
  ),
  defaultMeta: {
    Application: APPLICATIE,
    Instance: process.env.INSTANCE || 'Local',
    Environment: process.env.NODE_ENV || 'Local',
  },
  transports: [
    new HeartbeatTransport(),          // iedere ERROR geeft een heartbeat (zie HeartbeatService)
    new winston.transports.Console({
      level: 'info',                   // verbose en debug gaan alleen naar het logbestand
      format: winston.format.combine(
        winston.format.colorize({ all: true }),
        winston.format.simple(),
      ),
    }),
    ...maakFileTransports('helios-sync.log'),   // alleen als LOGGER_FILE_DIR gezet is
    ...(process.env.LOGGER_SERVER_URL ? [new SeqTransport({
      level: seqNiveau(),
      serverUrl: process.env.LOGGER_SERVER_URL,
      apiKey: process.env.LOGGER_API_KEY,
      onError: (e: Error) => { console.error(e); },
      handleExceptions: true,
      handleRejections: true,
    })] : []),
  ],
});

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: metCronLog(createLogger()),   // meldingen van "cron run" ook naar de opdrachtregel
  });
  const logger = new Logger('Application');

  logger.log('helios-sync started');

  const shutdown = async (signal: string) => {
    logger.log(`Received ${signal}, shutting down gracefully...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('Failed to start application:', err);
  process.exit(1);
});