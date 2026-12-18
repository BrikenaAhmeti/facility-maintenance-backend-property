import { Injectable } from '@nestjs/common';
import type { Model, Types } from 'mongoose';
import { Database } from '../database/database';
import { EventPublisher } from '../shared/event-publisher';
import { nodeLocation } from './node-location';
import {
  nodeRecord,
  type LayoutNode,
  type NodeDocument,
  type PendingNodeChange,
} from './node-model';
import type { NodeDetail } from './node-tree';

type ItemPlacement = { clientId: string; nodeId: Types.ObjectId; archivedAt?: Date | null };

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

@Injectable()
export class NodeEvents {
  constructor(
    private readonly database: Database,
    private readonly publisher: EventPublisher,
  ) {}

  async changed(nodes: Model<LayoutNode>, node: NodeDocument, change: PendingNodeChange) {
    const { _id, clientId, ancestors } = node;
    const descendants = await nodes.find({ clientId, ancestors: _id }).lean();
    const branch = [node, ...descendants];
    const connection = await this.database.connect();
    const items = await connection
      .getClient()
      .db()
      .collection<ItemPlacement>('items')
      .find({ clientId, nodeId: { $in: branch.map(({ _id }) => _id) } })
      .project<Pick<ItemPlacement, 'nodeId' | 'archivedAt'> & { _id: Types.ObjectId }>({
        nodeId: 1,
        archivedAt: 1,
      })
      .sort({ _id: 1 })
      .toArray();
    const parents = await nodes.find({ clientId, _id: { $in: ancestors } }).lean();
    const records = new Map(
      [...parents, ...branch].map((row) => [row._id.toHexString(), nodeRecord(row)]),
    );
    const data: NodeChanged = {
      clientId,
      nodeId: _id.toHexString(),
      items: items.map((item) => {
        const nodeId = item.nodeId.toHexString();
        const record = records.get(nodeId);
        if (!record) throw new Error('Missing item location');
        const location = nodeLocation(record, records);
        return {
          itemId: item._id.toHexString(),
          nodeId,
          ...location,
          archivedAt: item.archivedAt?.toISOString() ?? location.archivedAt,
        };
      }),
    };
    await this.publisher.publish({
      type: 'NodeChanged',
      version: 1,
      eventId: change.eventId,
      occurredAt: change.occurredAt.toISOString(),
      data,
    });
  }
}
