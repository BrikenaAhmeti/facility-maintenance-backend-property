import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

const cacheSeconds = 60;

export const readCached = async <T>(
  redis: Redis,
  namespace: string,
  scope: readonly (string | null)[],
  load: () => Promise<T>,
): Promise<T> => {
  let key: string;
  try {
    const revision = (await redis.get(namespace + ':revision')) ?? 'initial';
    key = namespace + ':' + revision + ':' + JSON.stringify(scope);
    const cached = await redis.get(key);
    if (cached !== null) return JSON.parse(cached) as T;
  } catch {
    return load();
  }

  const data = await load();
  await redis.set(key, JSON.stringify(data), 'EX', cacheSeconds).catch(() => undefined);
  return data;
};

export const invalidateCache = async (redis: Redis, namespace: string) => {
  await redis.set(namespace + ':revision', randomUUID());
};
