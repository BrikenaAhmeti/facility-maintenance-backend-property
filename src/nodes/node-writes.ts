import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { mongo, type Model } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { Database } from '../database/database';
import { ItemEvents } from '../items/item-events';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { WorkOrderProtections } from '../work-orders/work-order-protections';
import { writeNodeScope } from './node-access';
import { NodeEvents } from './node-events';
import {
  NodeModel,
  nodeRecord,
  type LayoutNode,
  type NodeDocument,
  type PendingNodeChange,
} from './node-model';
import { NodeTrees } from './node-tree';

type NodeFields = Partial<Omit<LayoutNode, 'clientId' | 'pendingChange'>>;
type LayoutLease = { _id: string; owner: string; expiresAt: Date };

const leaseMs = 60_000;
const pending = { 'pendingChange.occurredAt': { $exists: true } };

export const nodeWriteError = (error: unknown): never => {
  if (error instanceof mongo.MongoServerError && error.code === 11000) {
    throw new ConflictException({
      code: 'NODE_NAME_IN_USE',
      message: 'A node with this name already exists under the same parent',
    });
  }
  throw error;
};

@Injectable()
export class NodeWrites implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NodeWrites.name);
  private timer?: NodeJS.Timeout;
  private recovery?: Promise<void>;

  constructor(
    private readonly database: Database,
    private readonly model: NodeModel,
    private readonly trees: NodeTrees,
    private readonly events: NodeEvents,
    private readonly itemEvents: ItemEvents,
    private readonly protections: WorkOrderProtections,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      this.recovery ??= this.recover()
        .catch((error: unknown) => this.logger.error(error))
        .finally(() => {
          this.recovery = undefined;
        });
    }, 2_000).unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async forClient<T>(clientId: string, write: (nodes: Model<LayoutNode>) => Promise<T>) {
    const nodes = await this.model.get();
    return this.withLease(clientId, async () => {
      await this.finishPending(nodes, clientId);
      return write(nodes);
    });
  }

  async forNode<T>(
    user: AuthenticatedUser,
    id: string,
    write: (nodes: Model<LayoutNode>, node: NodeDocument) => Promise<T>,
  ) {
    let clientId = writeNodeScope(user);
    if (!clientId) {
      const nodes = await this.model.get();
      clientId = (await nodes.findById(id).select('clientId').lean())?.clientId;
    }
    if (!clientId) throw new NotFoundException('Layout node not found');

    return this.forClient(clientId, async (nodes) => {
      const node = await nodes.findOne({ _id: id, clientId }).lean();
      if (!node) throw new NotFoundException('Layout node not found');
      return write(nodes, node);
    });
  }

  async update(
    nodes: Model<LayoutNode>,
    node: NodeDocument,
    fields: NodeFields,
    kind: PendingNodeChange['kind'] = 'update',
  ) {
    if (Object.values(fields).every((value) => value === undefined)) return nodeRecord(node);
    if (fields.archivedAt) {
      await this.protections.assertArchiveAllowed(nodes.collection.collectionName, node);
    }
    const pendingChange = { eventId: randomUUID(), occurredAt: new Date(), kind };
    const updated = await nodes
      .findOneAndUpdate(
        { _id: node._id, clientId: node.clientId },
        { $set: { ...fields, pendingChange } },
        { returnDocument: 'after', runValidators: true },
      )
      .lean()
      .exec()
      .catch(nodeWriteError);
    if (!updated) throw new NotFoundException('Layout node not found');
    await this.complete(nodes, updated, pendingChange);
    return nodeRecord(updated);
  }

  private async complete(nodes: Model<LayoutNode>, node: NodeDocument, change: PendingNodeChange) {
    const { _id, clientId, ancestors, archivedAt } = node;
    const descendants = { clientId, ancestors: _id };
    try {
      if (change.kind === 'move') {
        const start = { $add: [{ $indexOfArray: ['$ancestors', _id] }, 1] };
        await nodes.collection.updateMany(descendants, [
          {
            $set: {
              ancestors: {
                $concatArrays: [
                  [...ancestors, _id],
                  { $slice: ['$ancestors', start, { $size: '$ancestors' }] },
                ],
              },
            },
          },
        ]);
      }
      if (change.kind === 'archive') {
        await nodes.updateMany({ ...descendants, archivedAt: null }, { $set: { archivedAt } });
      }
      await this.trees.invalidate(clientId);
      await this.events.changed(nodes, node, change);
      await nodes.updateOne(
        { _id, 'pendingChange.eventId': change.eventId },
        { $unset: { pendingChange: '' } },
      );
    } catch (error) {
      this.logger.error(error);
      throw new ServiceUnavailableException({
        code: 'NODE_CHANGE_PENDING',
        message: 'The layout change was saved and is queued for completion',
      });
    }
  }

  private async finishPending(nodes: Model<LayoutNode>, clientId: string) {
    const node = await nodes.findOne({ clientId, ...pending }).lean();
    if (node?.pendingChange) await this.complete(nodes, node, node.pendingChange);
    if (!(await this.itemEvents.publishPending(clientId))) {
      throw new ServiceUnavailableException({
        code: 'ITEM_EVENT_PENDING',
        message: 'An item change is queued for publication',
      });
    }
  }

  private async recover() {
    const nodes = await this.model.get();
    const [changes, itemClients] = await Promise.all([
      nodes.find(pending).select('clientId').limit(20).lean(),
      this.itemEvents.pendingClients(),
    ]);
    for (const clientId of new Set([...changes.map((node) => node.clientId), ...itemClients])) {
      if (!this.timer) break;
      await this.withLease(clientId, () => this.finishPending(nodes, clientId)).catch(
        (error: unknown) => {
          if (
            !(error instanceof ConflictException) &&
            !(error instanceof ServiceUnavailableException)
          ) {
            this.logger.error(error);
          }
        },
      );
    }
  }

  private async withLease<T>(clientId: string, write: () => Promise<T>) {
    const connection = await this.database.connect();
    const leases = connection.getClient().db().collection<LayoutLease>('layout_node_leases');
    const owner = randomUUID();
    const expiresAt = () => new Date(Date.now() + leaseMs);
    try {
      await leases.updateOne(
        { _id: clientId, expiresAt: { $lte: new Date() } },
        { $set: { owner, expiresAt: expiresAt() } },
        { upsert: true },
      );
    } catch (error) {
      if (error instanceof mongo.MongoServerError && error.code === 11000) {
        throw new ConflictException({
          code: 'NODE_LAYOUT_BUSY',
          message: 'Another change to this client layout is in progress',
        });
      }
      throw error;
    }

    const claim = { _id: clientId, owner };
    const refresh = setInterval(() => {
      void leases
        .updateOne(claim, { $set: { expiresAt: expiresAt() } })
        .catch((error: unknown) => this.logger.error(error));
    }, leaseMs / 2).unref();
    try {
      return await write();
    } finally {
      clearInterval(refresh);
      await leases.deleteOne(claim).catch((error: unknown) => this.logger.error(error));
    }
  }
}
