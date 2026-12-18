import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { nodeLocation } from '../nodes/node-location';
import { EventPublisher } from '../shared/event-publisher';
import {
  ItemModel,
  pendingItems,
  type ItemDocument,
  type ItemEventData,
  type PendingItemEvent,
} from './item-model';

export const itemEventData = (
  item: ItemDocument,
  category: string,
  location: ReturnType<typeof nodeLocation>,
): ItemEventData => ({
  itemId: item._id.toHexString(),
  clientId: item.clientId,
  nodeId: item.nodeId.toHexString(),
  category,
  name: item.name,
  covered: location.effectiveCovered,
  unitId: location.unitId,
  locationPath: location.path,
});

export const pendingItemEvent = (
  type: PendingItemEvent['type'],
  data: ItemEventData,
): PendingItemEvent => ({ eventId: randomUUID(), occurredAt: new Date(), type, data });

@Injectable()
export class ItemEvents {
  private readonly logger = new Logger(ItemEvents.name);

  constructor(
    private readonly model: ItemModel,
    private readonly publisher: EventPublisher,
  ) {}

  async pendingClients() {
    const items = await this.model.get();
    return items.distinct('clientId', pendingItems);
  }

  async publishPending(clientId: string) {
    try {
      const items = await this.model.get();
      const pending = await items
        .find({ clientId, ...pendingItems })
        .select('pendingEvent')
        .sort({ 'pendingEvent.occurredAt': 1, _id: 1 })
        .lean();
      for (const { _id, pendingEvent } of pending) {
        if (!pendingEvent) continue;
        const { occurredAt, ...event } = pendingEvent;
        await this.publisher.publish({
          ...event,
          version: 1,
          occurredAt: occurredAt.toISOString(),
        });
        await items.updateOne(
          { _id, 'pendingEvent.eventId': event.eventId },
          { $unset: { pendingEvent: '' } },
        );
      }
      return true;
    } catch (error) {
      this.logger.error(error);
      return false;
    }
  }
}
