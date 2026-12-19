import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { Types, type Model } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { CatalogModels, registeredAcItemTypeId } from '../catalog/catalog-models';
import { ClientSnapshots, requirePaidPlan } from '../clients/client-snapshots';
import { LayoutInventory } from '../nodes/layout-inventory';
import { writeNodeScope } from '../nodes/node-access';
import { NodeWrites } from '../nodes/node-writes';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import type { CreateItemsDto } from './item-dto';
import { ItemEvents, pendingItemEvent } from './item-events';
import {
  identifiedItems,
  ItemModel,
  itemRecord,
  type Item,
  type ItemDocument,
  type ItemRecord,
} from './item-model';

const lastSequence = async (
  items: Model<Item>,
  scope: Pick<Item, 'clientId' | 'nodeId' | 'itemTypeId'>,
) => {
  const [latest, imported] = await Promise.all([
    items
      .findOne({ ...scope, sequence: { $gt: 0 } })
      .sort({ sequence: -1 })
      .select('sequence')
      .lean(),
    items
      .find({ ...scope, ...identifiedItems, sequence: { $exists: false } })
      .select('name')
      .lean(),
  ]);
  return imported.reduce((highest, { name }) => {
    const suffix = Number(/ (\d+)$/.exec(name)?.[1]);
    return Number.isSafeInteger(suffix) ? Math.max(highest, suffix) : highest;
  }, latest?.sequence ?? 0);
};

export class CreateItemsCommand extends Command<ItemRecord[]> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly nodeId: string,
    readonly input: CreateItemsDto,
  ) {
    super();
  }
}

@CommandHandler(CreateItemsCommand)
export class CreateItemsHandler implements ICommandHandler<CreateItemsCommand> {
  constructor(
    private readonly writes: NodeWrites,
    private readonly model: ItemModel,
    private readonly catalog: CatalogModels,
    private readonly events: ItemEvents,
    private readonly snapshots: ClientSnapshots,
    private readonly inventory: LayoutInventory,
  ) {}

  execute({ user, nodeId, input }: CreateItemsCommand) {
    return this.writes.forNode(user, nodeId, async (_, node) => {
      const id = node._id.toHexString();
      const layout = await this.inventory.read(node.clientId);
      const location = layout.location(id);
      if (location.archivedAt) throw new NotFoundException('Layout node not found');
      const plan = requirePaidPlan((await this.snapshots.read(node.clientId)) ?? {});
      layout.assertPlacement(id);
      const { itemTypes } = await this.catalog.get();
      const itemType = await itemTypes
        .findOne({ _id: input.itemTypeId, clientId: { $in: [null, node.clientId] }, active: true })
        .lean();
      if (!itemType) throw new NotFoundException('Active item type not found');
      if (
        itemType.clientId !== null &&
        (plan.mode !== 'self' || user.mode !== 'self' || user.orgId !== node.clientId)
      ) {
        throw new ForbiddenException({
          code: 'CATALOG_CUSTOM_NOT_ALLOWED',
          message: 'Custom item types require a self-managed client',
        });
      }
      if (itemType._id.toHexString() === registeredAcItemTypeId) {
        layout.assertLimits(layout.withAirConditioners(id, input.quantity));
      }

      const items = await this.model.get();
      const scope = { clientId: node.clientId, nodeId: node._id, itemTypeId: itemType._id };
      const last = await lastSequence(items, scope);
      if (!Number.isSafeInteger(last + input.quantity)) {
        throw new ConflictException('Item numbering limit reached');
      }
      const batch = Array.from({ length: input.quantity }, (_, index) => {
        const sequence = last + index + 1;
        const item: ItemDocument = {
          ...scope,
          _id: new Types.ObjectId(),
          name: itemType.name.en + ' ' + sequence,
          qrCode: randomUUID(),
          archivedAt: null,
          sequence,
        };
        return {
          ...item,
          pendingEvent: pendingItemEvent(
            'ItemCreated',
            item,
            itemType.category,
            location,
          ),
        };
      });
      const created = await items.insertMany(batch);
      await this.events.publishPending(node.clientId);
      return created.map(itemRecord);
    });
  }
}

type ItemChange = { type: 'rename'; name: string } | { type: 'archive' };

export class UpdateItemCommand extends Command<ItemRecord | void> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly change: ItemChange,
  ) {
    super();
  }
}

@CommandHandler(UpdateItemCommand)
export class UpdateItemHandler implements ICommandHandler<UpdateItemCommand> {
  constructor(
    private readonly model: ItemModel,
    private readonly catalog: CatalogModels,
    private readonly writes: NodeWrites,
    private readonly events: ItemEvents,
    private readonly inventory: LayoutInventory,
  ) {}

  async execute({ user, id, change }: UpdateItemCommand) {
    const clientId = writeNodeScope(user);
    const items = await this.model.get();
    const item = await items
      .findOne({ _id: id, ...identifiedItems, ...(clientId && { clientId }) })
      .lean();
    if (!item) throw new NotFoundException('Item not found');

    return this.writes.forNode(user, item.nodeId.toHexString(), async (_, node) => {
      const filter = { _id: item._id, clientId: node.clientId, nodeId: node._id };
      const current = await items.findOne(filter).lean();
      if (!current || (current.archivedAt && change.type === 'rename')) {
        throw new NotFoundException('Item not found');
      }
      if (current.archivedAt) return;

      const location = (await this.inventory.read(node.clientId)).location(node._id.toHexString());
      if (location.archivedAt) throw new NotFoundException('Item not found');
      if (change.type === 'rename' && change.name === current.name) return itemRecord(current);
      const { itemTypes } = await this.catalog.get();
      const itemType = await itemTypes.findById(current.itemTypeId).select('category').lean();
      if (!itemType) throw new NotFoundException('Item type not found');

      const archived = change.type === 'archive';
      const fields = archived ? { archivedAt: new Date() } : { name: change.name };
      const updated = { ...current, ...fields };
      const pendingEvent = pendingItemEvent(
        archived ? 'ItemRemoved' : 'ItemUpdated',
        updated,
        itemType.category,
        location,
      );
      const result = await items.updateOne(
        { ...filter, archivedAt: null },
        { $set: { ...fields, pendingEvent } },
        { runValidators: true },
      );
      if (!result.matchedCount) throw new NotFoundException('Item not found');
      await this.events.publishPending(node.clientId);
      if (!archived) return itemRecord(updated);
    });
  }
}
