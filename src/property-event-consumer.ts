import { Inject, Injectable } from '@nestjs/common';
import {
  isAccessSnapshot,
  isPlanSnapshot,
  isPlatformAccessSnapshot,
} from './clients/client-snapshot-data';
import { ClientSnapshots } from './clients/client-snapshots';
import { NodeWrites } from './nodes/node-writes';
import { eventService, InvalidEventError } from './shared/event';
import { EventConsumer } from './shared/event-consumer';
import type { EventSubscription } from './shared/event-subscription';
import { RabbitMqClient } from './shared/rabbitmq-client';
import { RedisClient } from './shared/redis-client';
import { workOrderProtectionSubscription } from './work-orders/work-order-protection-consumer';
import { WorkOrderProtections } from './work-orders/work-order-protections';

export const clientSnapshotSubscriptions = (
  writes: NodeWrites,
  snapshots: ClientSnapshots,
): EventSubscription[] => [
  {
    type: 'ClientAccessSnapshot',
    version: 1,
    async handle({ producer, data }) {
      if (producer !== 'identity' || !isAccessSnapshot(data)) {
        throw new InvalidEventError('Invalid ClientAccessSnapshot v1');
      }
      await writes.syncAccess(data);
    },
  },
  {
    type: 'PlatformTeamMemberSnapshot',
    version: 1,
    async handle({ producer, data }) {
      if (producer !== 'identity' || !isPlatformAccessSnapshot(data)) {
        throw new InvalidEventError('Invalid PlatformTeamMemberSnapshot v1');
      }
      await snapshots.savePlatformAccess(data);
    },
  },
  {
    type: 'ClientPlanSnapshot',
    version: 1,
    async handle({ producer, data, eventId, occurredAt }) {
      if (producer !== 'identity' || !isPlanSnapshot(data)) {
        throw new InvalidEventError('Invalid ClientPlanSnapshot v1');
      }
      await writes.syncPlan(data, { eventId, occurredAt: new Date(occurredAt) });
    },
  },
];

@Injectable()
export class PropertyEventConsumer extends EventConsumer {
  protected readonly subscriptions: readonly EventSubscription[];

  constructor(
    rabbitMq: RabbitMqClient,
    redis: RedisClient,
    @Inject(eventService) service: string,
    protections: WorkOrderProtections,
    writes: NodeWrites,
    snapshots: ClientSnapshots,
  ) {
    super(rabbitMq, redis, service);
    this.subscriptions = [
      workOrderProtectionSubscription(protections),
      ...clientSnapshotSubscriptions(writes, snapshots),
    ];
  }
}
