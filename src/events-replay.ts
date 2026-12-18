import 'reflect-metadata';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { CatalogModels } from './catalog/catalog-models';
import { Database } from './database/database';
import { itemEventData } from './items/item-events';
import { identifiedItems, ItemModel } from './items/item-model';
import { readNodeLocation } from './nodes/node-location';
import { NodeModel } from './nodes/node-model';
import { EventReplay, replayEvents } from './shared/event-replay';
import { SharedModule } from './shared/shared-module';

@Injectable()
class PropertyReplay extends EventReplay {
  constructor(
    private readonly items: ItemModel,
    private readonly nodes: NodeModel,
    private readonly catalog: CatalogModels,
  ) {
    super();
  }

  async *events() {
    const [items, nodes, { itemTypes }] = await Promise.all([
      this.items.get(),
      this.nodes.get(),
      this.catalog.get(),
    ]);
    for await (const item of items.find(identifiedItems).sort({ _id: 1 }).lean().cursor()) {
      const [node, itemType] = await Promise.all([
        nodes.findOne({ _id: item.nodeId, clientId: item.clientId }).lean(),
        itemTypes.findById(item.itemTypeId).select('category').lean(),
      ]);
      if (!node || !itemType) throw new Error(`Missing layout or catalog for item ${item._id}`);

      const location = await readNodeLocation(nodes, node);
      yield {
        type: item.archivedAt || location.archivedAt ? 'ItemRemoved' : 'ItemCreated',
        version: 1,
        data: itemEventData(item, itemType.category, location),
      };
    }
  }
}

@Module({
  imports: [SharedModule.forService('property')],
  providers: [
    Database,
    ItemModel,
    NodeModel,
    CatalogModels,
    { provide: EventReplay, useClass: PropertyReplay },
  ],
})
export class ReplayModule {}

async function run() {
  if (existsSync('.env')) loadEnvFile();
  const app = await NestFactory.createApplicationContext(ReplayModule, {
    abortOnError: false,
    logger: false,
  });
  try {
    console.log(`Published ${await replayEvents(app)} events`);
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
