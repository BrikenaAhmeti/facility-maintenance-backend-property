import { Module } from '@nestjs/common';
import { CatalogCache } from './catalog/catalog-cache';
import { CreateItemTypeHandler, UpdateItemTypeHandler } from './catalog/catalog-commands';
import { CatalogController } from './catalog/catalog-controller';
import { CatalogModels } from './catalog/catalog-models';
import { ListCategoriesHandler, ListItemTypesHandler } from './catalog/catalog-queries';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import {
  ArchiveNodeHandler,
  CreateNodeHandler,
  MoveNodeHandler,
  UpdateNodeHandler,
} from './nodes/node-commands';
import { NodeController } from './nodes/node-controller';
import { NodeEvents } from './nodes/node-events';
import { NodeModel } from './nodes/node-model';
import { GetNodeHandler, ListNodesHandler } from './nodes/node-queries';
import { NodeTrees } from './nodes/node-tree';
import { NodeWrites } from './nodes/node-writes';
import { SharedModule } from './shared/shared-module';

@Module({
  imports: [SharedModule.forService('property')],
  controllers: [HealthController, CatalogController, NodeController],
  providers: [
    Database,
    CatalogModels,
    CatalogCache,
    ListCategoriesHandler,
    ListItemTypesHandler,
    CreateItemTypeHandler,
    UpdateItemTypeHandler,
    NodeModel,
    NodeTrees,
    NodeWrites,
    NodeEvents,
    CreateNodeHandler,
    UpdateNodeHandler,
    MoveNodeHandler,
    ArchiveNodeHandler,
    ListNodesHandler,
    GetNodeHandler,
  ],
})
export class AppModule {}
