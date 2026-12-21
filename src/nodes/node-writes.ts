import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { mongo, Types, type Model } from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { ClientAccessSnapshot, ClientPlanSnapshot } from '../clients/client-snapshot-data';
import {
  ClientSnapshots,
  requireMember,
  requirePaidPlan,
  type PlanChange,
} from '../clients/client-snapshots';
import { Database } from '../database/database';
import { ItemEvents } from '../items/item-events';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { WorkOrderProtections } from '../work-orders/work-order-protections';
import { LayoutInventory } from './layout-inventory';
import { writeNodeScope } from './node-access';
import { NodeEvents } from './node-events';
import {
  NodeModel,
  nodeRecord,
  type LayoutNode,
  type NodeDocument,
  type PendingNodeChange,
} from './node-model';
import { backfillSites, bindSite, clearedSite, siteInUse, type SiteInput } from './node-site';
import { NodeTrees } from './node-tree';

type NodeFields = Partial<Omit<LayoutNode, 'clientId' | 'pendingChange'>>;
type LayoutLease = { _id: string; owner: string; expiresAt: Date };

const leaseMs = 60_000;
const pending = { 'pendingChange.occurredAt': { $exists: true } };

export const nodeWriteError = (error: unknown): never => {
  if (error instanceof mongo.MongoServerError && error.code === 11000) {
    if (error.message.includes('clientId_1_siteRef_1')) throw siteInUse();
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
    private readonly snapshots: ClientSnapshots,
    private readonly inventory: LayoutInventory,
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
    const ownClient = writeNodeScope(user);
    let clientId = ownClient;
    if (!clientId) {
      const nodes = await this.model.get();
      clientId = (await nodes.findById(id).select('clientId').lean())?.clientId;
    }
    if (!clientId) throw new NotFoundException('Layout node not found');

    return this.forClient(clientId, async (nodes) => {
      const node = await nodes.findOne({ _id: id, clientId }).lean();
      if (!node) throw new NotFoundException('Layout node not found');
      await this.snapshots.authorize(user);
      return write(nodes, node);
    });
  }

  async create(
    nodes: Model<LayoutNode>,
    user: AuthenticatedUser,
    fields: Omit<LayoutNode, 'pendingChange' | 'siteRef' | 'city' | 'siteBinding'>,
    site: SiteInput,
  ) {
    const { clientId } = fields;
    const state = await this.snapshots.read(clientId);
    if (writeNodeScope(user)) requireMember(state?.access, user);
    else await this.snapshots.authorize(user);
    const plan = requirePaidPlan(state ?? {});
    const current = await this.inventory.read(clientId);
    const node = { ...fields, ...clearedSite, _id: new Types.ObjectId() };
    const bound = { ...node, ...bindSite(node, site, current.rows, plan.sites) };
    const next = current.withNode(bound);
    next.assertPlacement(bound._id.toHexString(), fields.covered === true);
    current.assertLimits(next);

    const pendingChange = this.change('create');
    const created = await nodes.create({ ...bound, pendingChange }).catch(nodeWriteError);
    await this.complete(nodes, created, pendingChange);
    return nodeRecord(created);
  }

  async update(
    nodes: Model<LayoutNode>,
    node: NodeDocument,
    fields: NodeFields,
    kind: PendingNodeChange['kind'] = 'update',
    site: SiteInput = {},
  ) {
    const updates: NodeFields = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    );
    if (!Object.keys(updates).length && !site.siteRef && !site.city) return nodeRecord(node);
    if (fields.archivedAt) {
      await this.protections.assertArchiveAllowed(nodes.collection.collectionName, node);
    } else {
      const next = { ...node, ...updates };
      const siteChanged =
        fields.parentId !== undefined ||
        (!next.parentId && fields.address !== undefined) ||
        site.siteRef ||
        site.city;
      const placementChanged =
        siteChanged ||
        fields.covered !== undefined ||
        fields.isUnit !== undefined ||
        fields.type !== undefined ||
        fields.archivedAt === null;
      if (placementChanged && !next.archivedAt) {
        const state = await this.snapshots.read(node.clientId);
        const plan = requirePaidPlan(state ?? {});
        const current = await this.inventory.read(node.clientId);
        if (siteChanged || !next.parentId) {
          Object.assign(updates, bindSite(next, site, current.rows, plan.sites));
        }
        const layout = current.withNode({ ...node, ...updates });
        layout.assertPlacement(node._id.toHexString(), fields.covered === true);
        current.assertLimits(layout);
      }
    }
    const pendingChange = this.change(kind);
    const updated = await nodes
      .findOneAndUpdate(
        { _id: node._id, clientId: node.clientId },
        { $set: { ...updates, pendingChange } },
        { returnDocument: 'after', runValidators: true },
      )
      .lean()
      .exec()
      .catch(nodeWriteError);
    if (!updated) throw new NotFoundException('Layout node not found');
    await this.complete(nodes, updated, pendingChange);
    return nodeRecord(updated);
  }

  syncAccess(access: ClientAccessSnapshot) {
    return this.withLease(access.orgId, async () => {
      if (await this.snapshots.saveAccess(access)) await this.trees.invalidate(access.orgId);
    });
  }

  syncPlan(plan: ClientPlanSnapshot, change: PlanChange) {
    return this.forClient(plan.orgId, async (nodes) => {
      await this.snapshots.savePlan(plan, change);
      await this.finishPlan(nodes, plan.orgId);
    });
  }

  private change(kind: PendingNodeChange['kind']): PendingNodeChange {
    return { eventId: randomUUID(), occurredAt: new Date(), kind };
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
      await this.events.changed(clientId, change, node);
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
    await this.finishPlan(nodes, clientId);
  }

  private async finishPlan(nodes: Model<LayoutNode>, clientId: string) {
    const state = await this.snapshots.read(clientId);
    if (!state?.pendingPlan || !state.plan) return;
    const rows = await nodes.find({ clientId, parentId: null, archivedAt: null }).lean();
    const changes = backfillSites(rows, state.plan.sites);
    if (changes.length) {
      await nodes.bulkWrite(
        changes.map(({ node, fields }) => ({
          updateOne: { filter: { _id: node._id, clientId }, update: { $set: fields } },
        })),
      );
    }
    await this.trees.invalidate(clientId);
    await this.events.changed(clientId, state.pendingPlan);
    await this.snapshots.finishPlan(clientId, state.pendingPlan.eventId);
  }

  private async recover() {
    const nodes = await this.model.get();
    const [changes, itemClients, planClients] = await Promise.all([
      nodes.find(pending).select('clientId').limit(20).lean(),
      this.itemEvents.pendingClients(),
      this.snapshots.pendingClients(),
    ]);
    for (const clientId of new Set([
      ...changes.map((node) => node.clientId),
      ...itemClients,
      ...planClients,
    ])) {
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

  async withLease<T>(clientId: string, write: () => Promise<T>) {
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
