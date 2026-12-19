import { Injectable } from '@nestjs/common';
import { Schema, type Model, type Types } from 'mongoose';
import { Database } from '../database/database';
import type { NodeDetail } from '../nodes/node-tree';

const itemEventTypes = ['ItemCreated', 'ItemUpdated', 'ItemRemoved'] as const;

export type ItemEventData = {
  itemId: string;
  clientId: string;
  nodeId: string;
  category: string;
  name: string;
  covered: boolean;
  unitId: string | null;
  locationPath: NodeDetail['path'];
};

export type ItemSnapshot = ItemEventData & {
  itemTypeId: string;
  siteRef: string | null;
  city: string | null;
  archivedAt: string | null;
};

export type PendingItemEvent = {
  eventId: string;
  occurredAt: Date;
  type: (typeof itemEventTypes)[number];
  data: ItemEventData;
  snapshot?: ItemSnapshot;
};

export type Item = {
  nodeId: Types.ObjectId;
  clientId: string;
  itemTypeId: Types.ObjectId;
  name: string;
  qrCode: string;
  archivedAt: Date | null;
  sequence: number;
  pendingEvent?: PendingItemEvent;
};

export type ItemDocument = Item & { _id: Types.ObjectId };

export const identifiedItems = { qrCode: { $type: 'string' as const } };
export const pendingItems = { 'pendingEvent.occurredAt': { $exists: true } };

const pendingEventSchema = new Schema<PendingItemEvent>(
  {
    eventId: { type: String, required: true },
    occurredAt: { type: Date, required: true },
    type: { type: String, required: true, enum: itemEventTypes },
    data: { type: Schema.Types.Mixed, required: true },
    snapshot: Schema.Types.Mixed,
  },
  { _id: false },
);

const itemSchema = new Schema<Item>(
  {
    nodeId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    clientId: { type: String, required: true, immutable: true },
    itemTypeId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    name: { type: String, required: true, trim: true },
    qrCode: { type: String, required: true, immutable: true },
    archivedAt: { type: Date, default: null },
    sequence: { type: Number, required: true, immutable: true },
    pendingEvent: pendingEventSchema,
  },
  { autoCreate: false, autoIndex: false, versionKey: false },
);

itemSchema.index({ qrCode: 1 }, { unique: true, partialFilterExpression: identifiedItems });
itemSchema.index({ clientId: 1, nodeId: 1, archivedAt: 1 });
itemSchema.index(
  { clientId: 1, nodeId: 1, itemTypeId: 1, sequence: -1 },
  { unique: true, partialFilterExpression: { sequence: { $gt: 0 } } },
);
itemSchema.index(
  { clientId: 1, 'pendingEvent.occurredAt': 1 },
  { partialFilterExpression: pendingItems },
);

export const itemRecord = ({
  _id,
  nodeId,
  clientId,
  itemTypeId,
  name,
  qrCode,
  archivedAt,
}: ItemDocument) => ({
  id: _id.toHexString(),
  nodeId: nodeId.toHexString(),
  clientId,
  itemTypeId: itemTypeId.toHexString(),
  name,
  qrCode,
  archivedAt: archivedAt?.toISOString() ?? null,
});

export type ItemRecord = ReturnType<typeof itemRecord>;

@Injectable()
export class ItemModel {
  private opening?: Promise<Model<Item>>;

  constructor(private readonly database: Database) {}

  get() {
    this.opening ??= this.database
      .connect()
      .then(async (connection) => {
        const items = connection.model<Item>('Item', itemSchema, 'items');
        await items.createIndexes();
        return items;
      })
      .catch((error: unknown) => {
        this.opening = undefined;
        throw error;
      });
    return this.opening;
  }
}
