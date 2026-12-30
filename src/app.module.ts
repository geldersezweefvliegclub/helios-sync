import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import * as Joi from 'joi';
import { GoogleModule } from './google/google.module';
import { CronModule } from './cron/cron.module';
import { MqttModule } from './mqtt/mqtt.module';
import { EboekhoudenModule } from './e-boekhouden/eboekhouden.module';
import { GlidernetModule } from './glidernet/glidernet.module';
import { FotoboekModule } from './fotoboek/fotoboek.module';

@Module({
  imports: [
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: Joi.object({
        // MQTT
        MQTT_BROKER_URL: Joi.string().optional().allow(''),   // leeg = MQTT uit
        MQTT_TOPIC: Joi.string().empty('').default('gezc/helios'),   // leeg = gezc/helios
        MQTT_USERNAME: Joi.string().optional().allow(''),
        MQTT_PASSWORD: Joi.string().optional().allow(''),

        // Helios API
        HELIOS_URL: Joi.string().uri().required(),
        HELIOS_USERNAME: Joi.string().required(),
        HELIOS_SLEUTEL_PATH: Joi.string().required(),

        // Google Gmail
        GOOGLE_CREDENTIALS_PATH: Joi.string().required(),
        GOOGLE_ADMIN_EMAIL: Joi.string().email().required(),

        // Google Workspace accounts (leeg GOOGLE_DOMAIN = uitgeschakeld)
        GOOGLE_DOMAIN: Joi.string().optional().allow(''),
        GOOGLE_DIRECTORY_ADMIN: Joi.string().email().optional().allow(''),
        GOOGLE_ORG_UNIT: Joi.string().optional().allow(''),
        GOOGLE_LICENTIE_SKU: Joi.string().optional().allow(''),       // leeg = licenties niet beheren
        GOOGLE_LICENTIE_PRODUCT: Joi.string().optional().allow(''),   // standaard Google-Apps

        // Error notifications
        ICT_EMAIL: Joi.string().email().default('ict@gezc.org'),
        NODE_ENV: Joi.string().optional().allow(''),   // alleen production of productie verstuurt e-mail
        MAIL_LOG_DIR: Joi.string().optional().allow(''),   // niet verstuurde mails als HTML, standaard ./mail-log/

        // e-Boekhouden REST API
        EB_BASE_URL: Joi.string().default('https://api.e-boekhouden.nl'),
        EB_ACCESS_TOKEN: Joi.string().optional().allow(''),
        EB_BETAALTERMIJN: Joi.number().integer().min(0).optional(),
        EB_SJABLOON_CONTRIBUTIE: Joi.string().optional(),
        EB_SJABLOON_DDWV: Joi.string().optional(),
        EB_DDWV_EMAIL: Joi.string().email().optional(),
        EB_DDWV_EMAIL_NAAM: Joi.string().optional(),
        EB_TEGENREKENING_CONTRIBUTIE: Joi.string().optional(),
        EB_SOURCE: Joi.string().default('helios'),

        // Fotoboek (Immich), leeg IMMICH_USERNAME of IMMICH_PASSWORD = uitgeschakeld
        IMMICH_URL: Joi.string().uri().default('https://fotoboek.gezc.org'),
        IMMICH_USERNAME: Joi.string().optional().allow(''),
        IMMICH_PASSWORD: Joi.string().optional().allow(''),
        FOTOBOEK_QUOTA_GB: Joi.number().min(0).optional(),
        FOTOBOEK_EDITOR_JAREN: Joi.number().integer().min(0).empty('').optional(),
        FOTOBOEK_ALBUMS: Joi.string().optional().allow(''),
        FOTOBOEK_MAX_TE_VERWIJDEREN: Joi.number().integer().min(0).optional(),

        // Cron schedules
        CRON_EB_BULKSYNC: Joi.string().optional(),
        CRON_GOOGLE_BULKSYNC: Joi.string().optional(),
        GOOGLE_MAX_WEES_ACCOUNTS: Joi.number().integer().min(0).optional(),
        CRON_GLIDERNET_BULKSYNC: Joi.string().optional(),
        CRON_FOTOBOEK_BULKSYNC: Joi.string().optional(),
        TZ: Joi.string().default('Europe/Amsterdam'),

        // Logging
        LOGGER_SERVER_URL: Joi.string().optional(),
        LOGGER_API_KEY: Joi.string().optional(),
        LOGGER_FILE_DIR: Joi.string().optional().allow(''),     // logbestand, zie common/file-log.ts
        LOGGER_FILE_LEVEL: Joi.string().optional().allow(''),
        INSTANCE: Joi.string().optional(),
      }),
    }),
    GoogleModule,
    CronModule,                  // cron jobs met de hand starten: cron run <naam>
    MqttModule,
    EboekhoudenModule,
    GlidernetModule,
    FotoboekModule,
  ],
})
export class AppModule {}
