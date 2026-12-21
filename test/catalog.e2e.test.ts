import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { CatalogCache } from '../src/catalog/catalog-cache';
import { CatalogModels, type Category, type ItemTypeRecord } from '../src/catalog/catalog-models';
import { Database } from '../src/database/database';
import { seedCatalog } from '../src/database/seed';
import { createApp } from '../src/main';
import {
  clientAccess,
  clientMember,
  clientPlan,
  deliverSnapshot,
  identityEnvelope,
  syncPlatform,
} from './client-snapshot-fixture';

test(
  'catalog isolates clients, enforces write permissions, and invalidates cached reads',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    assert.ok(process.env.MONGO_URL);
    const mongoUrl = new URL(process.env.MONGO_URL);
    mongoUrl.pathname = '/property_catalog_' + randomBytes(6).toString('hex');
    process.env.MONGO_URL = mongoUrl.href;

    const app = await createApp({ logger: false });
    const replica = await createApp({ logger: false });
    context.after(async () => {
      try {
        await (await app.get(Database).connect()).dropDatabase();
        await app.get(CatalogCache).invalidate();
      } finally {
        await Promise.all([replica.close(), app.close()]);
      }
    });
    const catalog = app.get(CatalogModels);
    const cache = app.get(CatalogCache);
    await seedCatalog(catalog, cache);
    await Promise.all([app.listen(0, '127.0.0.1'), replica.listen(0, '127.0.0.1')]);
    const writeUrl = (await app.getUrl()) + '/api/v1/catalog';
    const readUrl = (await replica.getUrl()) + '/api/v1/catalog';
    const replicaCatalog = replica.get(CatalogModels);
    const load = context.mock.method(
      replicaCatalog,
      'get',
      replicaCatalog.get.bind(replicaCatalog),
    );

    const token = (
      role: string,
      orgId: string | null,
      mode: 'self' | 'managed' | null,
      userId = randomUUID(),
      membershipRevision?: number,
    ) =>
      new SignJWT({ roles: [role], orgId, mode, membershipRevision })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(userId)
        .setExpirationTime('5m')
        .sign(privateKey);
    const clientId = randomUUID();
    const otherClientId = randomUUID();
    const managedId = randomUUID();
    const platformId = randomUUID();
    const dispatcherId = randomUUID();
    const clientUserId = randomUUID();
    const otherUserId = randomUUID();
    const managedUserId = randomUUID();
    await syncPlatform(app, platformId, 'platform_admin');
    await syncPlatform(app, dispatcherId, 'dispatcher');
    for (const [organizationId, memberId, mode] of [
      [clientId, clientUserId, 'self'],
      [otherClientId, otherUserId, 'self'],
      [managedId, managedUserId, 'managed'],
    ] as const) {
      const access = clientAccess(clientPlan(organizationId, [], { mode }), [
        clientMember(memberId),
      ]);
      await deliverSnapshot(app, identityEnvelope('ClientAccessSnapshot', access));
    }
    const [admin, client, otherClient, managed, dispatcher] = await Promise.all([
      token('platform_admin', null, null, platformId),
      token('client_admin', clientId, 'self', clientUserId),
      token('client_admin', otherClientId, 'self', otherUserId),
      token('client_admin', managedId, 'managed', managedUserId),
      token('dispatcher', null, null, dispatcherId),
    ]);

    const write = (method: 'POST' | 'PATCH', path: string, access: string, body: object) =>
      fetch(writeUrl + path, {
        method,
        headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const readTypes = async (access: string, category = 'electrical') => {
      const query = new URLSearchParams({ category });
      const response = await fetch(readUrl + '/item-types?' + query.toString(), {
        headers: { authorization: 'Bearer ' + access },
      });
      assert.equal(response.status, 200);
      return (await response.json()) as ItemTypeRecord[];
    };

    assert.equal((await fetch(readUrl + '/categories')).status, 401);
    const categories = await fetch(readUrl + '/categories', {
      headers: { authorization: 'Bearer ' + client },
    });
    assert.equal(categories.status, 200);
    const seeded = (await categories.json()) as Category[];
    assert.deepEqual(
      seeded.map(({ code }) => code),
      ['electrical', 'elevator', 'hvac', 'plumbing'],
    );
    assert.equal(seeded.find(({ code }) => code === 'hvac')?.name.sq, 'Ngrohje dhe ftohje');

    const electrical = await readTypes(admin, ' Electrical ');
    assert.equal(electrical.length, 4);
    assert.ok(
      electrical.every(
        ({ category, clientId, active }) =>
          category === 'electrical' && clientId === null && active,
      ),
    );
    const calls = load.mock.callCount();
    assert.deepEqual(await readTypes(admin), electrical);
    assert.equal(load.mock.callCount(), calls);

    const item = { category: 'electrical', name: { en: 'Power meter', sq: 'Matës i energjisë' } };
    const denied = await write('POST', '/item-types', managed, item);
    assert.equal(denied.status, 403);
    assert.equal(((await denied.json()) as { code: string }).code, 'CATALOG_CUSTOM_NOT_ALLOWED');
    assert.equal((await write('POST', '/item-types', dispatcher, item)).status, 403);
    const missing = await token('client_admin', clientId, 'self');
    assert.equal((await write('POST', '/item-types', missing, item)).status, 403);
    const stale = await token('client_admin', clientId, 'self', clientUserId, 0);
    assert.equal((await write('POST', '/item-types', stale, item)).status, 401);
    assert.equal(
      (await write('POST', '/item-types', client, { ...item, clientId: otherClientId })).status,
      400,
    );
    assert.deepEqual(await readTypes(client), electrical);
    assert.deepEqual(await readTypes(otherClient), electrical);
    const created = await write('POST', '/item-types', client, item);
    assert.equal(created.status, 201);
    const custom = (await created.json()) as ItemTypeRecord;
    assert.equal(custom.clientId, clientId);
    const duplicate = await write('POST', '/item-types', client, {
      ...item,
      name: { en: 'POWER METER', sq: 'Matës tjetër' },
    });
    assert.equal(duplicate.status, 409);
    const duplicateAlbanian = await write('POST', '/item-types', client, {
      ...item,
      category: 'plumbing',
      name: { en: 'Different meter', sq: item.name.sq.toLocaleUpperCase('sq') },
    });
    assert.equal(duplicateAlbanian.status, 409);
    const other = await write('POST', '/item-types', otherClient, item);
    assert.equal(other.status, 201);
    const otherType = (await other.json()) as ItemTypeRecord;
    const ownTypes = await readTypes(client);
    assert.ok(ownTypes.some(({ id }) => id === custom.id));
    assert.ok(ownTypes.every(({ clientId: owner }) => owner === null || owner === clientId));
    assert.ok((await readTypes(otherClient)).some(({ id }) => id === otherType.id));
    assert.deepEqual(await readTypes(admin), electrical);
    assert.equal(
      (await write('PATCH', '/item-types/' + custom.id, admin, { active: false })).status,
      404,
    );

    const global = await write('POST', '/item-types', admin, {
      category: 'plumbing',
      name: { en: 'Pressure regulator', sq: 'Rregullator presioni' },
    });
    assert.equal(global.status, 201);
    const globalType = (await global.json()) as ItemTypeRecord;
    assert.equal(globalType.clientId, null);
    assert.ok((await readTypes(client, 'plumbing')).some(({ id }) => id === globalType.id));

    const breaker = electrical.find(({ name }) => name.en === 'Circuit breaker');
    assert.ok(breaker);
    const path = '/item-types/' + breaker.id;
    const renamed = { name: { en: 'Main circuit breaker', sq: 'Ndërprerës kryesor' } };
    assert.equal((await write('PATCH', path, client, renamed)).status, 403);
    assert.equal((await write('PATCH', path, admin, renamed)).status, 200);
    assert.deepEqual(
      (await readTypes(client)).find(({ id }) => id === breaker.id)?.name,
      renamed.name,
    );
    assert.equal((await write('PATCH', path, admin, { active: false })).status, 200);
    assert.equal((await readTypes(client)).find(({ id }) => id === breaker.id)?.active, false);
    await seedCatalog(catalog, cache);
    const reseeded = await readTypes(admin);
    assert.equal(reseeded.length, electrical.length);
    assert.deepEqual(
      reseeded.find(({ id }) => id === breaker.id),
      { ...breaker, name: renamed.name, active: false },
    );
    await syncPlatform(app, platformId, 'platform_admin', 2, false);
    await syncPlatform(app, platformId, 'platform_admin', 1);
    assert.equal(
      (await fetch(readUrl + '/categories', { headers: { authorization: 'Bearer ' + admin } }))
        .status,
      403,
    );
  },
);
