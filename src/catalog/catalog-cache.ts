import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { invalidateCache, readCached } from '../database/revision-cache';
import { RedisClient } from '../shared/redis-client';

const namespace = 'property:catalog';

@Injectable()
export class CatalogCache {
  constructor(@Inject(RedisClient) private readonly redis: Redis) {}

  read<T>(scope: readonly (string | null)[], load: () => Promise<T>) {
    return readCached(this.redis, namespace, scope, load);
  }

  invalidate() {
    return invalidateCache(this.redis, namespace);
  }
}
