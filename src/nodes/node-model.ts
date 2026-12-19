import { Injectable } from '@nestjs/common';
import { Schema, type Model, type Types } from 'mongoose';
import { Database } from '../database/database';

export const nodeTypes = ['location', 'building', 'floor', 'room', 'area', 'unit'] as const;
export const siteBindings = ['bound', 'ambiguous', 'unmatched'] as const;

export type PendingNodeChange = {
  eventId: string;
  occurredAt: Date;
  kind: 'create' | 'update' | 'move' | 'archive';
};

export type LayoutNode = {
  clientId: string;
  parentId: Types.ObjectId | null;
  ancestors: Types.ObjectId[];
  type: (typeof nodeTypes)[number];
  name: string;
  address: string | null;
  siteRef: string | null;
  city: string | null;
  siteBinding: (typeof siteBindings)[number] | null;
  isUnit: boolean;
  covered: boolean | null;
  archivedAt: Date | null;
  pendingChange?: PendingNodeChange;
};

export type NodeDocument = LayoutNode & { _id: Types.ObjectId };

export type NodeRecord = Omit<
  LayoutNode,
  'parentId' | 'ancestors' | 'archivedAt' | 'pendingChange'
> & {
  id: string;
  parentId: string | null;
  ancestors: string[];
  archivedAt: string | null;
};

const changeSchema = new Schema<PendingNodeChange>(
  {
    eventId: { type: String, required: true },
    occurredAt: { type: Date, required: true },
    kind: { type: String, required: true, enum: ['create', 'update', 'move', 'archive'] },
  },
  { _id: false },
);

const nodeSchema = new Schema<LayoutNode>(
  {
    clientId: { type: String, required: true, immutable: true },
    parentId: { type: Schema.Types.ObjectId, default: null },
    ancestors: { type: [Schema.Types.ObjectId], default: [] },
    type: { type: String, enum: nodeTypes, required: true },
    name: { type: String, required: true, trim: true },
    address: { type: String, default: null, trim: true },
    siteRef: { type: String, default: null },
    city: { type: String, default: null, trim: true },
    siteBinding: { type: String, default: null, enum: siteBindings },
    isUnit: { type: Boolean, required: true, default: false },
    covered: { type: Boolean, default: null },
    archivedAt: { type: Date, default: null },
    pendingChange: changeSchema,
  },
  { autoCreate: false, autoIndex: false, versionKey: false },
);

nodeSchema.index(
  { clientId: 1, parentId: 1, name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2, normalization: true } },
);
nodeSchema.index({ clientId: 1, archivedAt: 1 });
nodeSchema.index(
  { clientId: 1, siteRef: 1 },
  {
    unique: true,
    partialFilterExpression: { parentId: null, archivedAt: null, siteRef: { $type: 'string' } },
  },
);
nodeSchema.index({ clientId: 1, ancestors: 1 });
nodeSchema.index({ 'pendingChange.occurredAt': 1 }, { sparse: true });

export const nodeRecord = ({
  _id,
  parentId,
  ancestors,
  archivedAt,
  clientId,
  type,
  name,
  address,
  siteRef,
  city,
  siteBinding,
  isUnit,
  covered,
}: NodeDocument): NodeRecord => ({
  id: _id.toHexString(),
  clientId,
  parentId: parentId?.toHexString() ?? null,
  ancestors: ancestors.map((id) => id.toHexString()),
  type,
  name,
  address,
  siteRef: siteRef ?? null,
  city: city ?? null,
  siteBinding: siteBinding ?? null,
  isUnit,
  covered,
  archivedAt: archivedAt?.toISOString() ?? null,
});

@Injectable()
export class NodeModel {
  private opening?: Promise<Model<LayoutNode>>;

  constructor(private readonly database: Database) {}

  get() {
    this.opening ??= this.database
      .connect()
      .then(async (connection) => {
        const nodes = connection.model<LayoutNode>('LayoutNode', nodeSchema, 'layout_nodes');
        await nodes.createIndexes();
        return nodes;
      })
      .catch((error: unknown) => {
        this.opening = undefined;
        throw error;
      });
    return this.opening;
  }
}
