import { Module } from '@nestjs/common';
import { MqttService } from './mqtt.service';
import { HeartbeatService } from './heartbeat.service';

@Module({
  providers: [MqttService, HeartbeatService],
  exports: [MqttService],
})
export class MqttModule {}
