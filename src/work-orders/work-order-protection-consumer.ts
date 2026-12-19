import { Inject, Injectable } from '@nestjs/common';
import { IsBoolean, IsInt, IsMongoId, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { eventService, InvalidEventError } from '../shared/event';
import { EventConsumer } from '../shared/event-consumer';
import { eventSubscription, type EventSubscription } from '../shared/event-subscription';
import { RabbitMqClient } from '../shared/rabbitmq-client';
import { RedisClient } from '../shared/redis-client';
import { WorkOrderProtections, type WorkOrderProtectionSnapshot } from './work-order-protections';

class WorkOrderProtectionChanged implements WorkOrderProtectionSnapshot {
  @IsUUID()
  workOrderId!: string;

  @IsString()
  @Length(1, 128)
  clientId!: string;

  @IsMongoId()
  nodeId!: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  revision!: number;

  @IsBoolean()
  protected!: boolean;
}

@Injectable()
export class WorkOrderProtectionConsumer extends EventConsumer {
  protected readonly subscriptions: readonly EventSubscription[];

  constructor(
    rabbitMq: RabbitMqClient,
    redis: RedisClient,
    @Inject(eventService) service: string,
    protections: WorkOrderProtections,
  ) {
    super(rabbitMq, redis, service);
    this.subscriptions = [
      eventSubscription(
        'WorkOrderProtectionChanged',
        1,
        WorkOrderProtectionChanged,
        ({ producer, data }) => {
          if (producer !== 'maintenance') {
            throw new InvalidEventError('Work order protection must come from Maintenance');
          }
          return protections.apply(data);
        },
      ),
    ];
  }
}
