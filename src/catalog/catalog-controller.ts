import { Body, Controller, Get, Header, Param, Patch, Post, Query } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
import { nodeReaders } from '../nodes/node-access';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { CreateItemTypeCommand, UpdateItemTypeCommand } from './catalog-commands';
import {
  CreateItemTypeDto,
  ItemTypeParamsDto,
  ListItemTypesDto,
  UpdateItemTypeDto,
} from './catalog-dto';
import { ListCategoriesQuery, ListItemTypesQuery } from './catalog-queries';

@Roles(...nodeReaders)
@Controller('catalog')
export class CatalogController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Get('categories')
  @Audited('catalog.read_categories', 'category')
  @Header('Cache-Control', 'no-store')
  categories() {
    return this.queries.execute(new ListCategoriesQuery());
  }

  @Get('item-types')
  @Audited('catalog.read_item_types', 'item_type')
  @Header('Cache-Control', 'no-store')
  itemTypes(@CurrentUser() user: AuthenticatedUser, @Query() { category }: ListItemTypesDto) {
    return this.queries.execute(new ListItemTypesQuery(user, category));
  }

  @Post('item-types')
  @Audited('catalog.create_item_type', 'item_type', ['name', 'category'])
  @Roles('platform_admin', 'client_admin')
  @Header('Cache-Control', 'no-store')
  create(@CurrentUser() user: AuthenticatedUser, @Body() input: CreateItemTypeDto) {
    return this.commands.execute(new CreateItemTypeCommand(user, input));
  }

  @Patch('item-types/:id')
  @Audited('catalog.update_item_type', 'item_type', ['name', 'active'])
  @Roles('platform_admin')
  @Header('Cache-Control', 'no-store')
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id }: ItemTypeParamsDto,
    @Body() changes: UpdateItemTypeDto,
  ) {
    return this.commands.execute(new UpdateItemTypeCommand(user, id, changes));
  }
}
