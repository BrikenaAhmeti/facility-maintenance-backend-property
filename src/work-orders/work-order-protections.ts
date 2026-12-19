import { ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Types, type mongo } from 'mongoose';
import { Database } from '../database/database';
import type { NodeDocument } from '../nodes/node-model';

export type WorkOrderProtectionSnapshot = {
  workOrderId: string;
  clientId: string;
  nodeId: string;
  revision: number;
  protected: boolean;
};

type WorkOrderProtection = Omit<WorkOrderProtectionSnapshot, 'workOrderId' | 'nodeId'> & {
  _id: string;
  nodeId: Types.ObjectId;
};

type RebuildState = { _id: string; completedAt: Date };

@Injectable()
export class WorkOrderProtections {
  private opening?: Promise<mongo.Collection<WorkOrderProtection>>;

  constructor(private readonly database: Database) {}

  async apply({ workOrderId, nodeId, ...fields }: WorkOrderProtectionSnapshot) {
    const snapshot = {
      _id: workOrderId.toLowerCase(),
      nodeId: new Types.ObjectId(nodeId),
      ...fields,
    };
    const protections = await this.get();
    await protections.updateOne(
      { _id: snapshot._id },
      [
        {
          $replaceWith: {
            $cond: [
              { $lt: [{ $ifNull: ['$revision', 0] }, snapshot.revision] },
              { $literal: snapshot },
              '$$ROOT',
            ],
          },
        },
      ],
      { upsert: true },
    );
  }

  async assertArchiveAllowed(
    layoutCollection: string,
    { _id, clientId }: Pick<NodeDocument, '_id' | 'clientId'>,
  ) {
    const state = await this.rebuildState();
    if (!(await state.findOne({ _id: 'initial' }))) {
      throw new ServiceUnavailableException({
        code: 'WORK_ORDER_PROTECTION_REBUILDING',
        message: 'Work order protection is being rebuilt',
      });
    }

    const protections = await this.get();
    const blocked = await protections
      .aggregate([
        { $match: { clientId, protected: true } },
        {
          $lookup: {
            from: layoutCollection,
            localField: 'nodeId',
            foreignField: '_id',
            pipeline: [
              { $match: { clientId, $or: [{ _id }, { ancestors: _id }] } },
              { $project: { _id: 1 } },
            ],
            as: 'location',
          },
        },
        { $match: { 'location.0': { $exists: true } } },
        { $limit: 1 },
      ])
      .toArray();
    if (blocked.length) {
      throw new ConflictException({
        code: 'NODE_HAS_OPEN_WORK_ORDERS',
        message: 'This node or a descendant has protected work orders',
      });
    }
  }

  async setRebuildComplete(complete: boolean) {
    const state = await this.rebuildState();
    if (complete) {
      await this.get();
      await state.updateOne(
        { _id: 'initial' },
        { $set: { completedAt: new Date() } },
        { upsert: true },
      );
    } else {
      await state.deleteOne({ _id: 'initial' });
    }
  }

  private async rebuildState() {
    const connection = await this.database.connect();
    return connection.getClient().db().collection<RebuildState>('work_order_protection_state');
  }

  private get() {
    this.opening ??= this.database
      .connect()
      .then(async (connection) => {
        const protections = connection
          .getClient()
          .db()
          .collection<WorkOrderProtection>('work_order_protections');
        await protections.createIndex({ clientId: 1, protected: 1 });
        return protections;
      })
      .catch((error: unknown) => {
        this.opening = undefined;
        throw error;
      });
    return this.opening;
  }
}
