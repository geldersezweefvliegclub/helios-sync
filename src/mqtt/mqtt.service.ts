import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as mqtt from 'mqtt';
import { lastWill } from './heartbeat.bericht';
import { ContributieFactuurBericht, DdwvFactuurBericht, FACTUUR_CONTRIBUTIE, FACTUUR_DDWV, HeliosMqttType, RawHeliosMqttData, RawMqttMessage } from './mqtt.types';
import { MQTT_LEDEN, MQTT_STARTLIJST, MQTT_AANWEZIG, MQTT_DAGINFO, MQTT_VLIEGTUIGEN, HeliosMqttEvent, MQTT_VERBONDEN, MQTT_FACTUUR_CONTRIBUTIE, MQTT_FACTUUR_DDWV, ContributieFactuurEvent, DdwvFactuurEvent } from './mqtt.events';

// wachttijd tussen pogingen om een verbroken verbinding met de broker te herstellen
const RECONNECT_PERIOD = 5000;

@Injectable()
export class MqttService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MqttService.name);
  private client!: mqtt.MqttClient;
  private topic = '';   // MQTT_TOPIC, bijv. gezc/helios

  constructor(
     private readonly configService: ConfigService,
     private readonly eventEmitter: EventEmitter2,
  ) {}

  onApplicationBootstrap(): void {
    const brokerUrl = this.configService.get<string>('MQTT_BROKER_URL');
    if (!brokerUrl) {
      this.logger.warn('MQTT_BROKER_URL niet gezet, MQTT staat uit (geen synchronisatie bij wijzigingen en geen heartbeat)');
      return;
    }

    this.topic     = this.configService.get<string>('MQTT_TOPIC')!;
    // <topic>/# omvat ook <topic> zelf: database wijzigingen op gezc/helios, facturen op gezc/helios/factuur
    const abonnement = `${this.topic}/#`;
    const username = this.configService.get<string>('MQTT_USERNAME') || undefined;
    const password = this.configService.get<string>('MQTT_PASSWORD') || undefined;

    // na een verbroken verbinding herstelt de mqtt-library hem zelf, iedere RECONNECT_PERIOD ms. Valt de verbinding
    // onverwacht weg, dan verstuurt de broker namens ons de Last Will: een heartbeat met STATUS_GOED = false
    this.client = mqtt.connect(brokerUrl, { username, password, reconnectPeriod: RECONNECT_PERIOD, will: lastWill() });

    this.client.on('connect', () => {
      this.logger.log(`Connected to MQTT broker: ${brokerUrl}`);
      this.eventEmitter.emit(MQTT_VERBONDEN);
      this.client.subscribe(abonnement, (err) => {
        if (err) {
          this.logger.error(`Failed to subscribe to ${abonnement}: ${err.message}`);
        } else {
          this.logger.log(`Subscribed to topic: ${abonnement}`);
        }
      });
    });

    this.client.on('message', (receivedTopic, payload) => {
      this.handleMessage(receivedTopic, payload);
    });

    this.client.on('error', (err) => {
      this.logger.error(`MQTT error: ${err.message}`);
    });

    this.client.on('offline', () => {
      this.logger.warn(`MQTT broker niet bereikbaar, opnieuw verbinden iedere ${RECONNECT_PERIOD / 1000} seconden`);
    });

    this.client.on('disconnect', () => {
      this.logger.warn('MQTT connection lost');
    });
  }

  // is er nu een verbinding met de broker?
  isVerbonden(): boolean {
    return this.client?.connected ?? false;
  }

  // verstuurt een bericht als JSON op een topic (bijv. de heartbeat), zonder verbinding een fout. Met retain bewaart
  // de broker het bericht als laatste van dit topic
  async publishRaw(topic: string, bericht: unknown, retain = false): Promise<void> {
    if (!this.isVerbonden()) {
      throw new Error('Geen verbinding met de MQTT broker');
    }
    await this.client.publishAsync(topic, JSON.stringify(bericht), { qos: 0, retain });
  }

  onApplicationShutdown(): void {
    this.client?.end();
  }

  private handleMessage(topic: string, payload: Buffer): void
  {
    switch (topic) {
      case this.topic:              this.handleHeliosMessage(topic, payload); break;
      case `${this.topic}/factuur`: this.handleFactuurMessage(topic, payload); break;
      default:
        this.logger.debug(`No handler for topic: ${topic}`);
    }
  }

  // leest de envelope van een bericht van Helios.js, null bij ongeldige JSON
  private parse<T>(topic: string, payload: Buffer): RawMqttMessage<T> | null {
    try {
      return JSON.parse(payload.toString()) as RawMqttMessage<T>;
    } catch {
      this.logger.error(`Invalid JSON on ${topic}: ${payload.toString()}`);
      return null;
    }
  }

  // factuurberichten van FacturenService in Helios.js: het type bepaalt de soort factuur en het event
  //  - factuur_contributie: een contributiefactuur (oper_facturen)
  //  - factuur_ddwv:        een DDWV factuur uit transacties (oper_transacties)
  private handleFactuurMessage(topic: string, payload: Buffer): void {
    const raw = this.parse<ContributieFactuurBericht | DdwvFactuurBericht>(topic, payload);
    if (!raw) return;

    if (!raw.data) {
      this.logger.debug(`Geen data in ${raw.type} op ${topic}`);
      return;
    }

    switch (raw.type) {
      case FACTUUR_CONTRIBUTIE: {
        const bericht = raw.data as ContributieFactuurBericht;
        this.logger.verbose(`MQTT: ${raw.type} (lid: ${bericht.LIDNR}, factuur: ${bericht.FACTUUR_ID})`);
        this.eventEmitter.emit(MQTT_FACTUUR_CONTRIBUTIE, new ContributieFactuurEvent(bericht));
        break;
      }
      case FACTUUR_DDWV: {
        const bericht = raw.data as DdwvFactuurBericht;
        this.logger.verbose(`MQTT: ${raw.type} (lid: ${bericht.LIDNR}, vliegdag: ${bericht.DATUM}, regels: ${bericht.REGELS?.length ?? 0})`);
        this.eventEmitter.emit(MQTT_FACTUUR_DDWV, new DdwvFactuurEvent(bericht));
        break;
      }
      default:
        this.logger.debug(`No handler for type ${raw.type} on ${topic}`);
    }
  }

  private handleHeliosMessage(topic: string, payload: Buffer): void {
    const raw = this.parse<RawHeliosMqttData>(topic, payload);
    if (!raw) return;

    const data = raw.data;
    this.logger.verbose(`MQTT: ${raw.type} on ${raw.table} (id: ${data.record_id})`);

    const event = new HeliosMqttEvent(
       raw.type as HeliosMqttType,
       (data.voor?.[0]      ?? null) as Record<string, unknown> | null,
       (data.resultaat?.[0] ?? null) as Record<string, unknown> | null,
       data.record_id,
    );

    switch (raw.table) {
      case 'oper_startlijst':        this.eventEmitter.emit(MQTT_STARTLIJST,  event); break;
      case 'ref_vliegtuigen':        this.eventEmitter.emit(MQTT_VLIEGTUIGEN, event); break;
      case 'oper_daginfo':           this.eventEmitter.emit(MQTT_DAGINFO,     event); break;
      case 'oper_aanwezig_vliegtuigen': this.eventEmitter.emit(MQTT_AANWEZIG, event); break;
      case 'ref_leden':              this.eventEmitter.emit(MQTT_LEDEN,       event); break;
      default:
        this.logger.debug(`No handler for table: ${raw.table}`);
    }
  }
}
