import { ContributieFactuurBericht, DdwvFactuurBericht, HeliosMqttType } from './mqtt.types';

export const MQTT_STARTLIJST  = 'mqtt.startlijst';
export const MQTT_LEDEN       = 'mqtt.leden';
export const MQTT_VLIEGTUIGEN = 'mqtt.vliegtuigen';
export const MQTT_DAGINFO     = 'mqtt.daginfo';
export const MQTT_AANWEZIG    = 'mqtt.aanwezig_vliegtuig';

export class HeliosMqttEvent {
  constructor(
     public readonly type: HeliosMqttType,
     public readonly voor: Record<string, unknown> | null,
     public readonly resultaat: Record<string, unknown> | null,
     public readonly recordId: number | undefined,
  ) {}
}

// verstuurd door MqttService na iedere geslaagde (her)verbinding met de broker
export const MQTT_VERBONDEN = 'mqtt.verbonden';

// factuurberichten van Helios.js op <MQTT_TOPIC>/factuur: een event per soort factuur
export const MQTT_FACTUUR_CONTRIBUTIE = 'mqtt.factuur.contributie';   // type factuur_contributie
export const MQTT_FACTUUR_DDWV = 'mqtt.factuur.ddwv';                 // type factuur_ddwv

export class ContributieFactuurEvent {
  constructor(public readonly bericht: ContributieFactuurBericht) {}
}

export class DdwvFactuurEvent {
  constructor(public readonly bericht: DdwvFactuurBericht) {}
}
