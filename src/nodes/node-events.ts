import { Injectable } from '@nestjs/common';
import type { Types } from 'mongoose';
import { CatalogModels } from '../catalog/catalog-models';
import type { PlanChange } from '../clients/client-snapshots';
import { Database } from '../database/database';
import { itemSnapshot } from '../items/item-events';
import { EventPublisher } from '../shared/event-publisher';
import { LayoutInventory, layoutUsageEvent } from './layout-inventory';
import type { NodeLocation } from './node-location';
import type { NodeDocument, NodeRecord } from './node-model';
import type { NodeDetail } from './node-tree';

type ItemPlacement = {
  clientId: string;
  nodeId: Types.ObjectId;
  itemTypeId?: Types.ObjectId;
  name?: string;
  qrCode?: string;
  archivedAt?: Date | null;
};

type ChangedItem = {
  itemId: string;
  nodeId: string;
  path: NodeDetail['path'];
  effectiveCovered: boolean;
  unitId: string | null;
  archivedAt: string | null;
};

export type NodeChanged = {
  clientId: string;
  nodeId: string;
  items: ChangedItem[];
};

export const nodeSnapshotEvent = (node: NodeRecord, location: NodeLocation) => ({
  type: 'NodeSnapshot',
  version: 1,
  data: {
    ...node,
    nodeId: node.id,
    ...location,
    active: !location.archivedAt,
  },
});

@Injectable()
export class NodeEvents {
  constructor(
    private readonly database: Database,
    private readonly publisher: EventPublisher,
    private readonly inventory: LayoutInventory,
    private readonly catalog: CatalogModels,
  ) {}

  async changed(clientId: string, change: PlanChange, node?: NodeDocument) {
    const occurredAt = change.occurredAt.toISOString();
    const layout = await this.inventory.read(clientId);
    const branch = node
      ? layout.rows.filter(
          ({ _id, ancestors }) =>
            _id.equals(node._id) || ancestors.some((ancestor) => ancestor.equals(node._id)),
        )
      : layout.rows;
    for (const { _id } of branch) {
      const id = _id.toHexString();
      const record = layout.records.get(id);
      if (!record) throw new Error('Missing node snapshot');
      await this.publisher.publish({
        ...nodeSnapshotEvent(record, layout.location(id)),
        eventId: change.eventId + ':node:' + id,
        occurredAt,
      });
    }
    await this.publisher.publish({
      ...layoutUsageEvent(layout),
      eventId: change.eventId + ':usage',
      occurredAt,
    });
    if (!branch.length) return;

    const connection = await this.database.connect();
    const items = await connection
      .getClient()
      .db()
      .collection<ItemPlacement>('items')
      .find({ clientId, nodeId: { $in: branch.map(({ _id }) => _id) } })
      .sort({ _id: 1 })
      .toArray();
    const categories = new Map<string, string>();
    const typeIds = items.flatMap(({ itemTypeId }) => (itemTypeId ? [itemTypeId] : []));
    if (typeIds.length) {
      const { itemTypes } = await this.catalog.get();
      const types = await itemTypes
        .find({ _id: { $in: typeIds } })
        .select('category')
        .lean();
      for (const type of types) categories.set(type._id.toHexString(), type.category);
    }

    const changed = new Map<string, ChangedItem[]>();
    for (const item of items) {
      const itemId = item._id.toHexString();
      const nodeId = item.nodeId.toHexString();
      const location = layout.location(nodeId);
      const { path, effectiveCovered, unitId } = location;
      const archivedAt = item.archivedAt?.toISOString() ?? location.archivedAt;
      const rootId = node?._id.toHexString() ?? path[0].id;
      const group = changed.get(rootId) ?? [];
      group.push({ itemId, nodeId, path, effectiveCovered, unitId, archivedAt });
      changed.set(rootId, group);
      const { itemTypeId, name, qrCode } = item;
      const category = itemTypeId && categories.get(itemTypeId.toHexString());
      if (category && itemTypeId && name && qrCode) {
        await this.publisher.publish({
          type: 'ItemSnapshot',
          version: 1,
          eventId: change.eventId + ':item:' + itemId,
          occurredAt,
          data: itemSnapshot(
            { ...item, itemTypeId, name, archivedAt: item.archivedAt ?? null },
            category,
            location,
          ),
        });
      }
    }

    if (node?.pendingChange?.kind === 'create') return;
    if (node && !changed.size) changed.set(node._id.toHexString(), []);
    for (const [nodeId, items] of changed) {
      const data: NodeChanged = { clientId, nodeId, items };
      await this.publisher.publish({
        type: 'NodeChanged',
        version: 1,
        eventId: node ? change.eventId : change.eventId + ':legacy:' + nodeId,
        occurredAt,
        data,
      });
    }
  }
}
