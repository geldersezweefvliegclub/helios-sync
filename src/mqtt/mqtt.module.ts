import { Module } from '@nestjs/common';
import { MqttService } from './mqtt.service';
import { HeartbeatService } from './heartbeat.service';
import { HealthServer } from './health.server';

@Module({
  providers: [MqttService, HeartbeatService, HealthServer],   // HealthServer: GET /Health op HEALTH_PORT
  exports: [MqttService],
})
export class MqttModule {}
