import { Body, Controller, Get, Header, Param, Patch, Post, Query } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { CreateItemTypeCommand, UpdateItemTypeCommand } from './catalog-commands';
import {
  CreateItemTypeDto,
  ItemTypeParamsDto,
  ListItemTypesDto,
  UpdateItemTypeDto,
} from './catalog-dto';
import { ListCategoriesQuery, ListItemTypesQuery, clientIdFrom } from './catalog-queries';

@Controller('catalog')
export class CatalogController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Get('categories')
  @Header('Cache-Control', 'no-store')
  categories() {
    return this.queries.execute(new ListCategoriesQuery());
  }

  @Get('item-types')
  @Header('Cache-Control', 'no-store')
  itemTypes(@CurrentUser() user: AuthenticatedUser, @Query() { category }: ListItemTypesDto) {
    return this.queries.execute(new ListItemTypesQuery(clientIdFrom(user), category));
  }

  @Post('item-types')
  @Roles('platform_admin', 'client_admin')
  @Header('Cache-Control', 'no-store')
  create(@CurrentUser() user: AuthenticatedUser, @Body() input: CreateItemTypeDto) {
    return this.commands.execute(new CreateItemTypeCommand(user, input));
  }

  @Patch('item-types/:id')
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
