import 'reflect-metadata';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { CatalogModels } from './catalog/catalog-models';
import { ClientSnapshots } from './clients/client-snapshots';
import { Database } from './database/database';
import { itemEventData, itemSnapshot } from './items/item-events';
import { identifiedItems, ItemModel } from './items/item-model';
import { LayoutInventory, layoutUsageEvent } from './nodes/layout-inventory';
import { nodeSnapshotEvent } from './nodes/node-events';
import { NodeModel } from './nodes/node-model';
import { EventReplay, replayEvents } from './shared/event-replay';
import { SharedModule } from './shared/shared-module';

@Injectable()
class PropertyReplay extends EventReplay {
  constructor(
    private readonly items: ItemModel,
    private readonly nodes: NodeModel,
    private readonly catalog: CatalogModels,
    private readonly snapshots: ClientSnapshots,
    private readonly inventory: LayoutInventory,
  ) {
    super();
  }

  async *events() {
    const [items, nodes, { itemTypes }] = await Promise.all([
      this.items.get(),
      this.nodes.get(),
      this.catalog.get(),
    ]);
    const clients = await Promise.all([
      nodes.distinct('clientId'),
      items.distinct('clientId', identifiedItems),
      this.snapshots.planClients(),
    ]);

    for (const clientId of new Set(clients.flat())) {
      const layout = await this.inventory.read(clientId);
      for (const record of layout.records.values()) {
        yield nodeSnapshotEvent(record, layout.location(record.id));
      }
      yield layoutUsageEvent(layout);

      for await (const item of items
        .find({ clientId, ...identifiedItems })
        .sort({ _id: 1 })
        .lean()
        .cursor()) {
        const itemType = await itemTypes.findById(item.itemTypeId).select('category').lean();
        if (!itemType) throw new Error(`Missing catalog for item ${item._id}`);
        const location = layout.location(item.nodeId.toHexString());
        yield {
          type: 'ItemSnapshot',
          version: 1,
          data: itemSnapshot(item, itemType.category, location),
        };
        yield {
          type: item.archivedAt || location.archivedAt ? 'ItemRemoved' : 'ItemCreated',
          version: 1,
          data: itemEventData(item, itemType.category, location),
        };
      }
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
    ClientSnapshots,
    LayoutInventory,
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
