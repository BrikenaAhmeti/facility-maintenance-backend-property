import Redis from 'ioredis';
import { Types } from 'mongoose';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { CatalogCache } from '../catalog/catalog-cache';
import { CatalogModels } from '../catalog/catalog-models';
import { Database } from './database';

const defaults = [
  {
    code: 'electrical',
    name: { en: 'Electrical', sq: 'Elektrike' },
    items: [
      ['circuit-breaker', 'Circuit breaker', 'Ndërprerës automatik'],
      ['outlet', 'Electrical outlet', 'Prizë elektrike'],
      ['light-fixture', 'Light fixture', 'Pajisje ndriçimi'],
      ['light-switch', 'Light switch', 'Çelës drite'],
    ],
  },
  {
    code: 'plumbing',
    name: { en: 'Plumbing', sq: 'Hidraulikë' },
    items: [
      ['faucet', 'Faucet', 'Rubinet'],
      ['shutoff-valve', 'Shutoff valve', 'Valvul mbyllëse'],
      ['water-pipe', 'Water pipe', 'Tub uji'],
      ['drain', 'Drain', 'Kullues'],
    ],
  },
  {
    code: 'hvac',
    name: { en: 'Heating and cooling', sq: 'Ngrohje dhe ftohje' },
    items: [
      ['air-conditioner', 'Air conditioner', 'Kondicioner'],
      ['thermostat', 'Thermostat', 'Termostat'],
      ['radiator', 'Radiator', 'Radiator'],
      ['heat-pump', 'Heat pump', 'Pompë nxehtësie'],
    ],
  },
  {
    code: 'elevator',
    name: { en: 'Elevator', sq: 'Ashensor' },
    items: [
      ['car', 'Elevator car', 'Kabina e ashensorit'],
      ['door', 'Elevator door', 'Dera e ashensorit'],
      ['control-panel', 'Control panel', 'Paneli i komandimit'],
      ['call-button', 'Call button', 'Butoni i thirrjes'],
    ],
  },
] as const;

function seedId(category: string, key: string) {
  const hex = createHash('sha256')
    .update('property:catalog:' + category + ':' + key)
    .digest('hex');
  return new Types.ObjectId(hex.slice(0, 24));
}

export async function seedCatalog(catalog: CatalogModels, cache: CatalogCache) {
  const { categories, itemTypes } = await catalog.get();
  try {
    await categories.bulkWrite(
      defaults.map(({ code, name }) => ({
        updateOne: { filter: { code }, update: { $setOnInsert: { code, name } }, upsert: true },
      })),
    );
    await itemTypes.bulkWrite(
      defaults.flatMap(({ code: category, items }) =>
        items.map(([key, en, sq]) => ({
          updateOne: {
            filter: { _id: seedId(category, key) },
            update: { $setOnInsert: { category, name: { en, sq }, clientId: null, active: true } },
            upsert: true,
          },
        })),
      ),
    );
  } finally {
    await cache.invalidate();
  }
}

async function seed() {
  if (existsSync('.env')) loadEnvFile();
  const url = process.env.REDIS_URL?.trim();
  if (!url) throw new Error('REDIS_URL is required');

  const database = new Database();
  const redis = new Redis(url, { lazyConnect: true });
  try {
    await seedCatalog(new CatalogModels(database), new CatalogCache(redis));
  } finally {
    redis.disconnect();
    await database.onModuleDestroy();
  }
}

if (require.main === module) {
  void seed().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
