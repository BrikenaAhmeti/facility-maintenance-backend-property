import { Module } from '@nestjs/common';
import { CatalogCache } from './catalog/catalog-cache';
import { CreateItemTypeHandler, UpdateItemTypeHandler } from './catalog/catalog-commands';
import { CatalogController } from './catalog/catalog-controller';
import { CatalogModels } from './catalog/catalog-models';
import { ListCategoriesHandler, ListItemTypesHandler } from './catalog/catalog-queries';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import { SharedModule } from './shared/shared-module';

@Module({
  imports: [SharedModule.forService('property')],
  controllers: [HealthController, CatalogController],
  providers: [
    Database,
    CatalogModels,
    CatalogCache,
    ListCategoriesHandler,
    ListItemTypesHandler,
    CreateItemTypeHandler,
    UpdateItemTypeHandler,
  ],
})
export class AppModule {}
