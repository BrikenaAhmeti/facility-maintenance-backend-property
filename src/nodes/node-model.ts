import { Injectable } from '@nestjs/common';
import { Schema, type Model, type Types } from 'mongoose';
import { Database } from '../database/database';

export const nodeTypes = ['location', 'building', 'floor', 'room', 'area', 'unit'] as const;

export type LayoutNode = {
  clientId: string;
  parentId: Types.ObjectId | null;
  ancestors: Types.ObjectId[];
  type: (typeof nodeTypes)[number];
  name: string;
  address: string | null;
  isUnit: boolean;
  covered: boolean | null;
  archivedAt: Date | null;
};

export type NodeRecord = Omit<LayoutNode, 'parentId' | 'ancestors' | 'archivedAt'> & {
  id: string;
  parentId: string | null;
  ancestors: string[];
  archivedAt: string | null;
};

const nodeSchema = new Schema<LayoutNode>(
  {
    clientId: { type: String, required: true, immutable: true },
    parentId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    ancestors: { type: [Schema.Types.ObjectId], default: [], immutable: true },
    type: { type: String, enum: nodeTypes, required: true },
    name: { type: String, required: true, trim: true },
    address: { type: String, default: null, trim: true },
    isUnit: { type: Boolean, required: true, default: false },
    covered: { type: Boolean, default: null },
    archivedAt: { type: Date, default: null },
  },
  { autoCreate: false, autoIndex: false, versionKey: false },
);

nodeSchema.index(
  { clientId: 1, parentId: 1, name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2, normalization: true } },
);
nodeSchema.index({ clientId: 1, archivedAt: 1 });
nodeSchema.index({ clientId: 1, ancestors: 1 });

export const nodeRecord = ({
  _id,
  parentId,
  ancestors,
  archivedAt,
  clientId,
  type,
  name,
  address,
  isUnit,
  covered,
}: LayoutNode & { _id: Types.ObjectId }): NodeRecord => ({
  id: _id.toHexString(),
  clientId,
  parentId: parentId?.toHexString() ?? null,
  ancestors: ancestors.map((id) => id.toHexString()),
  type,
  name,
  address,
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
