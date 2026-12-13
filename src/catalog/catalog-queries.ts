import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { CatalogCache } from './catalog-cache';
import {
  CatalogModels,
  itemTypeRecord,
  type Category,
  type ItemTypeRecord,
} from './catalog-models';

export function clientIdFrom(user: AuthenticatedUser) {
  const { orgId } = user;
  return typeof orgId === 'string' && orgId.trim() ? orgId : null;
}

export class ListCategoriesQuery extends Query<Category[]> {}

@QueryHandler(ListCategoriesQuery)
export class ListCategoriesHandler implements IQueryHandler<ListCategoriesQuery> {
  constructor(
    private readonly catalog: CatalogModels,
    private readonly cache: CatalogCache,
  ) {}

  execute() {
    return this.cache.read(['categories'], async () => {
      const { categories } = await this.catalog.get();
      const rows = await categories.find().sort({ code: 1 }).lean();
      return rows.map(({ code, name }) => ({ code, name }));
    });
  }
}

export class ListItemTypesQuery extends Query<ItemTypeRecord[]> {
  constructor(
    readonly clientId: string | null,
    readonly category?: string,
  ) {
    super();
  }
}

@QueryHandler(ListItemTypesQuery)
export class ListItemTypesHandler implements IQueryHandler<ListItemTypesQuery> {
  constructor(
    private readonly catalog: CatalogModels,
    private readonly cache: CatalogCache,
  ) {}

  execute({ clientId, category }: ListItemTypesQuery) {
    return this.cache.read(['item-types', clientId, category ?? null], async () => {
      const { itemTypes } = await this.catalog.get();
      const rows = await itemTypes
        .find({
          clientId: clientId ? { $in: [null, clientId] } : null,
          ...(category && { category }),
        })
        .sort({ 'name.en': 1, _id: 1 })
        .lean();
      return rows.map(itemTypeRecord);
    });
  }
}
