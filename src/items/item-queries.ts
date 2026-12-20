import { NotFoundException } from '@nestjs/common';
import { Query, QueryBus, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { ClientSnapshots, requireMember } from '../clients/client-snapshots';
import { readNodeScope } from '../nodes/node-access';
import { GetNodeQuery } from '../nodes/node-queries';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { identifiedItems, ItemModel, itemRecord, type ItemRecord } from './item-model';

export class ListNodeItemsQuery extends Query<ItemRecord[]> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly nodeId: string,
  ) {
    super();
  }
}

@QueryHandler(ListNodeItemsQuery)
export class ListNodeItemsHandler implements IQueryHandler<ListNodeItemsQuery> {
  constructor(
    private readonly model: ItemModel,
    private readonly queries: QueryBus,
  ) {}

  async execute({ user, nodeId }: ListNodeItemsQuery) {
    const node = await this.queries.execute(new GetNodeQuery(user, nodeId, true));
    const items = await this.model.get();
    const rows = await items
      .find({ ...identifiedItems, clientId: node.clientId, nodeId, archivedAt: null })
      .sort({ _id: 1 })
      .lean();
    return rows.map(itemRecord);
  }
}

export class GetItemQuery extends Query<ItemRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly key: { id: string } | { qrCode: string },
  ) {
    super();
  }
}

@QueryHandler(GetItemQuery)
export class GetItemHandler implements IQueryHandler<GetItemQuery> {
  constructor(
    private readonly model: ItemModel,
    private readonly queries: QueryBus,
    private readonly snapshots: ClientSnapshots,
  ) {}

  async execute({ user, key }: GetItemQuery) {
    const { clientId, isPlatform } = readNodeScope(user);
    if (clientId && !isPlatform) requireMember((await this.snapshots.read(clientId))?.access, user);
    const items = await this.model.get();
    const query = 'id' in key ? { _id: key.id, ...identifiedItems } : key;
    const item = await items
      .findOne({ ...query, archivedAt: null, ...(clientId && { clientId }) })
      .lean();
    if (!item) throw new NotFoundException('Item not found');

    const node = await this.queries.execute(
      new GetNodeQuery(user, item.nodeId.toHexString(), true),
    );
    if (node.clientId !== item.clientId) throw new NotFoundException('Item not found');
    return itemRecord(item);
  }
}
