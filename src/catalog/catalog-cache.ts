import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { RedisClient } from '../shared/redis-client';

const namespace = 'property:catalog';
const revisionKey = namespace + ':revision';
const cacheSeconds = 60;

@Injectable()
export class CatalogCache {
  constructor(@Inject(RedisClient) private readonly redis: Redis) {}

  async read<T>(scope: readonly (string | null)[], load: () => Promise<T>): Promise<T> {
    let key: string;
    try {
      const revision = (await this.redis.get(revisionKey)) ?? 'initial';
      key = namespace + ':' + revision + ':' + JSON.stringify(scope);
      const cached = await this.redis.get(key);
      if (cached !== null) return JSON.parse(cached) as T;
    } catch {
      return load();
    }

    const data = await load();
    await this.redis.set(key, JSON.stringify(data), 'EX', cacheSeconds).catch(() => undefined);
    return data;
  }

  async invalidate() {
    await this.redis.set(revisionKey, randomUUID());
  }
}
