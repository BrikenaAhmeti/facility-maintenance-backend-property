import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { registeredAcItemTypeId } from '../catalog/catalog-models';
import { LayoutInventory, layoutUsageEvent } from '../nodes/layout-inventory';
import type { NodeLocation } from '../nodes/node-location';
import { EventPublisher } from '../shared/event-publisher';
import {
  ItemModel,
  pendingItems,
  type ItemDocument,
  type ItemEventData,
  type ItemSnapshot,
  type PendingItemEvent,
} from './item-model';

type ItemEventSource = Pick<
  ItemDocument,
  '_id' | 'clientId' | 'nodeId' | 'name' | 'itemTypeId' | 'archivedAt'
>;

export const itemEventData = (
  item: ItemEventSource,
  category: string,
  location: NodeLocation,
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

export const itemSnapshot = (
  item: ItemEventSource,
  category: string,
  location: NodeLocation,
): ItemSnapshot => ({
  ...itemEventData(item, category, location),
  itemTypeId: item.itemTypeId.toHexString(),
  siteRef: location.siteRef,
  city: location.city,
  archivedAt: location.archivedAt ?? item.archivedAt?.toISOString() ?? null,
});

export const pendingItemEvent = (
  type: PendingItemEvent['type'],
  item: ItemEventSource,
  category: string,
  location: NodeLocation,
): PendingItemEvent => ({
  eventId: randomUUID(),
  occurredAt: new Date(),
  type,
  data: itemEventData(item, category, location),
  snapshot: itemSnapshot(item, category, location),
});

@Injectable()
export class ItemEvents {
  private readonly logger = new Logger(ItemEvents.name);

  constructor(
    private readonly model: ItemModel,
    private readonly publisher: EventPublisher,
    private readonly inventory: LayoutInventory,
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
      const lastAc = pending.findLast(
        ({ pendingEvent }) =>
          pendingEvent?.type !== 'ItemUpdated' &&
          pendingEvent?.snapshot?.itemTypeId === registeredAcItemTypeId,
      )?.pendingEvent?.eventId;
      for (const { _id, pendingEvent } of pending) {
        if (!pendingEvent) continue;
        const { occurredAt, snapshot, ...event } = pendingEvent;
        if (snapshot) {
          await this.publisher.publish({
            type: 'ItemSnapshot',
            version: 1,
            eventId: event.eventId + ':snapshot',
            occurredAt: occurredAt.toISOString(),
            data: snapshot,
          });
        }
        if (event.eventId === lastAc) {
          await this.publisher.publish({
            ...layoutUsageEvent(await this.inventory.read(clientId)),
            eventId: event.eventId + ':usage',
            occurredAt: occurredAt.toISOString(),
          });
        }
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
