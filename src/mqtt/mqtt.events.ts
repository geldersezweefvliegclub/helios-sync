import { FactuurBericht, HeliosMqttType } from './mqtt.types';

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

// factuur_upload van Helios.js op <MQTT_TOPIC>/factuur
export const MQTT_FACTUUR = 'mqtt.factuur';

export class HeliosFactuurEvent {
  constructor(
     public readonly table: string,             // oper_facturen (contributie) of oper_transacties (DDWV)
     public readonly bericht: FactuurBericht,
  ) {}
}
