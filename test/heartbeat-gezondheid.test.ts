// Test van de gezondheidscontroles in de heartbeat en GET /Health: een controle die niet goed is (bijv. geen sessie
// met Helios) maakt STATUS_GOED onwaar, met de reden als LAATSTE_FOUT, en /Health meteen 503
import { test, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { HeartbeatService } from '../src/mqtt/heartbeat.service';
import { MqttService } from '../src/mqtt/mqtt.service';
import { registreerControle, verwijderControle } from '../src/mqtt/gezondheid';
import { healthStatus } from '../src/mqtt/health';

Logger.overrideLogger(false);

// zonder MQTT verbinding: het bericht wordt wel gemaakt (voor /Health) maar niet verstuurd
const geenMqtt = { isVerbonden: () => false } as unknown as MqttService;

function opgestarteService(): HeartbeatService {
  const service = new HeartbeatService(geenMqtt);
  service.onApplicationBootstrap();
  return service;
}

afterEach(() => verwijderControle('test'));

test('zonder controles: na het opstarten gezond', () => {
  const service = opgestarteService();
  service.minuutHeartbeat();
  assert.equal(service.health().STATUS_GOED, true);
  assert.equal(healthStatus(service.health()), 200);
});

test('controle niet goed: heartbeat niet goed met de reden als laatste fout', () => {
  registreerControle('test', () => 'Geen sessie met Helios');
  const service = opgestarteService();
  service.minuutHeartbeat();
  const bericht = service.health();
  assert.equal(bericht.STATUS_GOED, false);
  assert.equal(bericht.DETAILS.LAATSTE_FOUT, 'Geen sessie met Helios');
  assert.ok(bericht.DETAILS.LAATSTE_FOUT_TIJD);
  assert.equal(healthStatus(bericht), 503);
});

test('sessie weg na de laatste heartbeat: /Health meteen niet goed', () => {
  let sessie = true;
  registreerControle('test', () => (sessie ? null : 'Geen sessie met Helios'));
  const service = opgestarteService();
  service.minuutHeartbeat();
  assert.equal(healthStatus(service.health()), 200);
  sessie = false;
  assert.equal(healthStatus(service.health()), 503);
  sessie = true;
  service.minuutHeartbeat();   // bij de volgende heartbeat weer goed
  assert.equal(healthStatus(service.health()), 200);
});
