import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { mongo } from 'mongoose';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { CatalogCache } from './catalog-cache';
import type { CreateItemTypeDto, UpdateItemTypeDto } from './catalog-dto';
import { CatalogModels, itemTypeRecord, type ItemTypeRecord } from './catalog-models';
import { clientIdFrom } from './catalog-queries';

function itemTypeWriteError(error: unknown): never {
  if (error instanceof mongo.MongoServerError && error.code === 11000) {
    throw new ConflictException({
      code: 'CATALOG_ITEM_TYPE_EXISTS',
      message: 'An item type with this name already exists',
    });
  }
  throw error;
}

function itemTypeOwner(user: AuthenticatedUser) {
  if (user.roles.includes('platform_admin')) return null;

  const clientId = clientIdFrom(user);
  if (user.roles.includes('client_admin') && user.mode === 'self' && clientId) return clientId;
  throw new ForbiddenException({
    code: 'CATALOG_CUSTOM_NOT_ALLOWED',
    message: 'Custom item types require a self-managed client',
  });
}

export class CreateItemTypeCommand extends Command<ItemTypeRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly input: CreateItemTypeDto,
  ) {
    super();
  }
}

@CommandHandler(CreateItemTypeCommand)
export class CreateItemTypeHandler implements ICommandHandler<CreateItemTypeCommand> {
  constructor(
    private readonly catalog: CatalogModels,
    private readonly cache: CatalogCache,
  ) {}

  async execute({ user, input: { category, name } }: CreateItemTypeCommand) {
    const clientId = itemTypeOwner(user);
    const { categories, itemTypes } = await this.catalog.get();
    if (!(await categories.exists({ code: category }))) {
      throw new NotFoundException('Catalog category not found');
    }

    const item = await itemTypes
      .create({ category, name, clientId, active: true })
      .catch(itemTypeWriteError);
    await this.cache.invalidate();
    return itemTypeRecord(item);
  }
}

export class UpdateItemTypeCommand extends Command<ItemTypeRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly changes: UpdateItemTypeDto,
  ) {
    super();
  }
}

@CommandHandler(UpdateItemTypeCommand)
export class UpdateItemTypeHandler implements ICommandHandler<UpdateItemTypeCommand> {
  constructor(
    private readonly catalog: CatalogModels,
    private readonly cache: CatalogCache,
  ) {}

  async execute({ user, id, changes: { name, active } }: UpdateItemTypeCommand) {
    if (!user.roles.includes('platform_admin')) {
      throw new ForbiddenException('Platform administrator required');
    }
    if (name === undefined && active === undefined) {
      throw new BadRequestException('Provide a name or deactivate the item type');
    }

    const { itemTypes } = await this.catalog.get();
    const item = await itemTypes
      .findOneAndUpdate(
        { _id: id, clientId: null },
        { $set: { name, active } },
        { returnDocument: 'after', runValidators: true },
      )
      .lean()
      .exec()
      .catch(itemTypeWriteError);
    if (!item) throw new NotFoundException('Global item type not found');

    await this.cache.invalidate();
    return itemTypeRecord(item);
  }
}
