import { Injectable } from '@nestjs/common';
import { Schema, type Model, type Types } from 'mongoose';
import { createHash } from 'node:crypto';
import { Database } from '../database/database';

export type LocalizedName = { en: string; sq: string };
export type Category = { code: string; name: LocalizedName };
export type ItemType = {
  name: LocalizedName;
  category: string;
  clientId: string | null;
  active: boolean;
};
export type ItemTypeRecord = ItemType & { id: string };

export const catalogSeedId = (category: string, key: string) =>
  createHash('sha256')
    .update('property:catalog:' + category + ':' + key)
    .digest('hex')
    .slice(0, 24);

export const registeredAcItemTypeId = catalogSeedId('hvac', 'air-conditioner');

const nameSchema = new Schema<LocalizedName>(
  {
    en: { type: String, required: true, trim: true },
    sq: { type: String, required: true, trim: true },
  },
  { _id: false },
);
const options = { autoCreate: false, autoIndex: false, versionKey: false } as const;

const categorySchema = new Schema<Category>(
  {
    code: { type: String, required: true, unique: true },
    name: { type: nameSchema, required: true },
  },
  options,
);

const itemTypeSchema = new Schema<ItemType>(
  {
    name: { type: nameSchema, required: true },
    category: { type: String, required: true },
    clientId: { type: String, default: null },
    active: { type: Boolean, required: true, default: true },
  },
  options,
);

for (const language of ['en', 'sq'] as const) {
  itemTypeSchema.index(
    { clientId: 1, ['name.' + language]: 1 },
    { unique: true, collation: { locale: language, strength: 2, normalization: true } },
  );
}
itemTypeSchema.index({ clientId: 1, category: 1 });

export function itemTypeRecord({
  _id,
  name,
  category,
  clientId,
  active,
}: ItemType & {
  _id: Types.ObjectId;
}): ItemTypeRecord {
  return { id: _id.toHexString(), name: { en: name.en, sq: name.sq }, category, clientId, active };
}

type Models = { categories: Model<Category>; itemTypes: Model<ItemType> };

@Injectable()
export class CatalogModels {
  private opening?: Promise<Models>;

  constructor(private readonly database: Database) {}

  get() {
    this.opening ??= this.database
      .connect()
      .then(async (connection) => {
        const categories = connection.model<Category>(
          'CatalogCategory',
          categorySchema,
          'catalog_categories',
        );
        const itemTypes = connection.model<ItemType>(
          'CatalogItemType',
          itemTypeSchema,
          'catalog_item_types',
        );
        await Promise.all([categories.createIndexes(), itemTypes.createIndexes()]);
        return { categories, itemTypes };
      })
      .catch((error: unknown) => {
        this.opening = undefined;
        throw error;
      });
    return this.opening;
  }
}
