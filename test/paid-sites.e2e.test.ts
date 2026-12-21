import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { CatalogCache } from '../src/catalog/catalog-cache';
import { CatalogModels, registeredAcItemTypeId } from '../src/catalog/catalog-models';
import { Database } from '../src/database/database';
import { seedCatalog } from '../src/database/seed';
import type { ItemRecord, ItemSnapshot } from '../src/items/item-model';
import { createApp } from '../src/main';
import type { LayoutState } from '../src/nodes/layout-inventory';
import type { nodeSnapshotEvent } from '../src/nodes/node-events';
import { NodeModel, type NodeRecord } from '../src/nodes/node-model';
import { NodeTrees, type NodeDetail } from '../src/nodes/node-tree';
import type { EventEnvelope, NewEvent } from '../src/shared/event';
import { EventPublisher } from '../src/shared/event-publisher';
import { RedisClient } from '../src/shared/redis-client';
import {
  clientAccess,
  clientMember,
  clientPlan,
  deliverSnapshot,
  identityEnvelope,
  paidSite,
  syncClient,
} from './client-snapshot-fixture';

test(
  'paid sites bind by address, enforce limits across replicas, and protect private QR codes',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const clientId = randomUUID();
    assert.ok(process.env.MONGO_URL);
    const mongoUrl = new URL(process.env.MONGO_URL);
    mongoUrl.pathname = '/property_sites_' + clientId.replaceAll('-', '');
    process.env.MONGO_URL = mongoUrl.href;

    const app = await createApp({ logger: false });
    const replica = await createApp({ logger: false });
    context.after(async () => {
      await replica.close();
      try {
        await (await app.get(Database).connect()).dropDatabase();
      } finally {
        await app.close();
      }
    });

    const published: EventEnvelope[] = [];
    const publish = async <T>(event: NewEvent<T>) => {
      const envelope = {
        ...event,
        eventId: event.eventId ?? randomUUID(),
        occurredAt: event.occurredAt ?? new Date().toISOString(),
        producer: 'property',
      };
      published.push(envelope);
      return envelope;
    };
    context.mock.method(app.get(EventPublisher), 'publish', publish);
    context.mock.method(replica.get(EventPublisher), 'publish', publish);
    await seedCatalog(app.get(CatalogModels), app.get(CatalogCache));
    await Promise.all([app.listen(0, '127.0.0.1'), replica.listen(0, '127.0.0.1')]);
    const base = (await app.getUrl()) + '/api/v1';
    const other = (await replica.getUrl()) + '/api/v1';

    const nodes = await app.get(NodeModel).get();
    const [legacy, ambiguous] = await nodes.create([
      {
        clientId,
        type: 'building',
        name: 'Legacy building',
        address: '10   MAIN Street',
        covered: true,
      },
      { clientId, type: 'building', name: 'Ambiguous building', address: '5 Market Street' },
    ]);
    const withUnits = paidSite('10 Main Street', {
      coveredUnitCount: 1,
      addOns: [{ code: 'extra_ac', quantity: 1 }],
    });
    const shared = paidSite('20 Main Street', { scope: 'common_areas' });
    const firstMarket = paidSite('5 Market Street', { city: 'Peja' });
    const secondMarket = paidSite('5 Market Street', { city: 'Prizren' });
    const plan = clientPlan(clientId, [withUnits, shared, firstMarket, secondMarket], {
      mode: 'managed',
      limits: { maxNodes: null, maxNodesPerSite: 5, registeredAcUnitsPerSite: 1 },
    });
    const admin = clientMember(randomUUID());
    const residentId = randomUUID();
    const token = (id: string, role: string, unitIds: string[] = []) =>
      new SignJWT({ roles: [role], orgId: clientId, mode: 'managed', unitIds })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(id)
        .setExpirationTime('5m')
        .sign(privateKey);
    const access = await token(admin.userId, 'client_admin');
    const request = (method: string, path: string, body?: object, server = base, bearer = access) =>
      fetch(server + path, {
        method,
        headers: {
          authorization: 'Bearer ' + bearer,
          ...(body && { 'content-type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
    const json = async <T>(response: Response, status: number) => {
      const body: unknown = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      return body as T;
    };
    const errorCode = async (response: Response, status: number) =>
      (await json<{ code: string }>(response, status)).code;
    const create = async (input: object) =>
      json<NodeRecord>(await request('POST', '/nodes', input), 201);
    const detail = async (id: string) =>
      json<NodeDetail>(await request('GET', '/nodes/' + id, undefined, other), 200);
    const nodeEvent = (id: string) =>
      published
        .filter(({ type }) => type === 'NodeSnapshot')
        .map(({ data }) => data as ReturnType<typeof nodeSnapshotEvent>['data'])
        .findLast(({ nodeId }) => nodeId === id);
    const usage = () =>
      published.findLast(({ type }) => type === 'LayoutUsageSnapshot')?.data as ReturnType<
        LayoutState['usage']
      >;

    assert.equal(
      await errorCode(
        await request('POST', '/nodes', { type: 'location', name: 'West', siteRef: shared.ref }),
        403,
      ),
      'CLIENT_ACCESS_DENIED',
    );
    await syncClient(app, plan, [admin]);
    const main = await detail(legacy.id);
    assert.equal(main.siteRef, withUnits.ref);
    assert.equal(main.city, withUnits.city);
    assert.equal(main.siteBinding, 'bound');
    assert.equal((await detail(ambiguous.id)).siteBinding, 'ambiguous');
    assert.equal(nodeEvent(legacy.id)?.siteRef, withUnits.ref);
    assert.equal(nodeEvent(ambiguous.id)?.effectiveCovered, false);

    assert.equal(
      await errorCode(
        await request('POST', '/nodes', {
          type: 'location',
          name: 'Incorrect',
          siteRef: shared.ref,
          address: '50 Main Street',
        }),
        422,
      ),
      'NODE_PAID_SITE_REQUIRED',
    );
    const common = await create({
      type: 'location',
      name: 'Common property',
      siteRef: shared.ref,
      covered: true,
    });
    assert.equal(common.city, main.city);
    assert.equal(common.address, shared.address);
    assert.notEqual(common.siteRef, main.siteRef);
    assert.equal(usage().activeSites, 2);
    assert.equal(
      await errorCode(
        await request('POST', '/nodes', {
          type: 'location',
          name: 'Duplicate',
          siteRef: withUnits.ref,
        }),
        409,
      ),
      'NODE_SITE_IN_USE',
    );
    await assert.rejects(
      nodes.create({
        clientId,
        type: 'location',
        name: 'Duplicate from another writer',
        address: withUnits.address,
        siteRef: withUnits.ref,
      }),
      { code: 11000 },
    );

    const first = await create({ parentId: main.id, type: 'unit', name: 'Unit A', covered: false });
    const room = await create({ parentId: first.id, type: 'room', name: 'Sitting room' });
    const second = await create({
      parentId: main.id,
      type: 'unit',
      name: 'Unit B',
      covered: false,
    });
    const commonUnit = await create({
      parentId: common.id,
      type: 'unit',
      name: 'Shared plan unit',
    });
    const empty = await create({ parentId: common.id, type: 'area', name: 'Empty lobby' });
    assert.equal(nodeEvent(empty.id)?.siteRef, shared.ref);
    assert.equal(nodeEvent(empty.id)?.effectiveCovered, true);
    assert.equal((await detail(commonUnit.id)).effectiveCovered, false);

    const cover = (id: string, server = base) =>
      request('PATCH', '/nodes/' + id + '/coverage', { covered: true }, server);
    assert.equal(await errorCode(await cover(commonUnit.id), 422), 'NODE_SHARED_ONLY');
    await json<NodeRecord>(
      await request('PATCH', '/nodes/' + commonUnit.id + '/unit', { isUnit: false }),
      200,
    );
    assert.equal(await errorCode(await cover(commonUnit.id), 422), 'NODE_SHARED_ONLY');
    const coverage = await Promise.all([cover(room.id), cover(second.id, other)]);
    assert.deepEqual(coverage.map(({ status }) => status).sort(), [200, 409]);
    const rejected = coverage.findIndex(({ status }) => status === 409);
    await coverage[rejected].body?.cancel();
    assert.equal(
      await errorCode(await cover(rejected === 0 ? room.id : second.id), 409),
      'NODE_COVERED_UNIT_LIMIT_REACHED',
    );
    assert.equal(usage().coveredUnits, 1);

    const createAc = (server = base) =>
      request(
        'POST',
        '/nodes/' + room.id + '/items',
        { itemTypeId: registeredAcItemTypeId, quantity: 2 },
        server,
      );
    const allocations = await Promise.all([createAc(), createAc(other)]);
    assert.deepEqual(allocations.map(({ status }) => status).sort(), [201, 409]);
    const successful = allocations.find(({ status }) => status === 201);
    assert.ok(successful);
    const [ac, spare] = await json<ItemRecord[]>(successful, 201);
    assert.equal(await errorCode(await createAc(), 409), 'ITEM_AC_LIMIT_REACHED');
    assert.equal(usage().registeredAcUnits, 2);
    const added = published.find(
      ({ type, data }) => type === 'ItemSnapshot' && (data as ItemSnapshot).itemId === ac.id,
    )?.data as ItemSnapshot;
    assert.equal(added.siteRef, withUnits.ref);
    assert.equal(added.city, withUnits.city);
    assert.equal(added.unitId, first.id);
    assert.equal(added.itemTypeId, registeredAcItemTypeId);

    const assigned = clientMember(residentId, 'client_user', [first.id]);
    const assignedPlan = { ...plan, membershipRevision: 2 };
    await syncClient(app, assignedPlan, [admin, assigned]);
    const resident = await token(residentId, 'client_user', [first.id]);
    const qr = '/items/' + ac.id + '/qr';
    const lookup = '/items/by-qr/' + ac.qrCode;
    const visible = await request('GET', qr, undefined, other, resident);
    assert.equal(visible.status, 200);
    assert.equal(visible.headers.get('cache-control'), 'no-store');
    assert.match(await visible.text(), /^<svg/);
    assert.equal((await request('GET', lookup, undefined, other, resident)).status, 200);

    const cacheKey = `property:nodes:${clientId}:revision`;
    const cachedRevision = await app.get(RedisClient).get(cacheKey);
    const unassignedPlan = { ...plan, membershipRevision: 3 };
    await deliverSnapshot(
      app,
      identityEnvelope(
        'ClientAccessSnapshot',
        clientAccess(unassignedPlan, [admin, clientMember(residentId, 'client_user')]),
      ),
    );
    await deliverSnapshot(
      app,
      identityEnvelope('ClientAccessSnapshot', clientAccess(assignedPlan, [admin, assigned])),
    );
    assert.notEqual(await app.get(RedisClient).get(cacheKey), cachedRevision);
    const refreshedResident = await token(residentId, 'client_user');
    for (const path of [qr, lookup]) {
      assert.equal(
        await errorCode(await request('GET', path, undefined, other, resident), 401),
        'CLIENT_ACCESS_STALE',
      );
      assert.equal((await request('GET', path, undefined, other, refreshedResident)).status, 404);
    }
    const move = () => request('PATCH', '/nodes/' + room.id + '/move', { parentId: empty.id });
    assert.equal(await errorCode(await move(), 503), 'CLIENT_PLAN_UNAVAILABLE');
    await deliverSnapshot(app, identityEnvelope('ClientPlanSnapshot', unassignedPlan));
    await deliverSnapshot(app, identityEnvelope('ClientPlanSnapshot', { ...plan, sites: [] }));
    assert.equal(await errorCode(await move(), 409), 'ITEM_AC_LIMIT_REACHED');
    assert.equal((await request('DELETE', '/items/' + spare.id)).status, 204);
    await json<NodeRecord>(await move(), 200);
    assert.equal((await detail(room.id)).siteRef, shared.ref);
    assert.equal(usage().sites.find(({ siteRef }) => siteRef === shared.ref)?.registeredAcUnits, 1);
    const moved = published.findLast(
      ({ type, data }) => type === 'ItemSnapshot' && (data as ItemSnapshot).itemId === ac.id,
    )?.data as ItemSnapshot;
    assert.equal(moved.siteRef, shared.ref);
    assert.equal(moved.unitId, null);

    assert.equal((await request('GET', qr, undefined, other, refreshedResident)).status, 200);
    const trees = app.get(NodeTrees);
    const invalidate = trees.invalidate.bind(trees);
    const gate = new EventEmitter();
    const entered = once(gate, 'entered');
    const release = once(gate, 'release');
    const held = context.mock.method(trees, 'invalidate', async (id: string) => {
      gate.emit('entered');
      await release;
      return invalidate(id);
    });
    const moveToUnit = request('PATCH', '/nodes/' + room.id + '/move', { parentId: first.id });
    try {
      await Promise.race([
        entered,
        moveToUnit.then(({ status }) => assert.fail('Move returned early: ' + status)),
      ]);
      assert.equal((await request('GET', qr, undefined, other, refreshedResident)).status, 404);
    } finally {
      gate.emit('release');
      await json<NodeRecord>(await moveToUnit, 200);
      held.mock.restore();
    }
    await json<NodeRecord>(await move(), 200);

    const reconciled = await json<NodeRecord>(
      await request('PATCH', '/nodes/' + ambiguous.id, { siteRef: firstMarket.ref }),
      200,
    );
    assert.equal(reconciled.siteBinding, 'bound');
    assert.equal(reconciled.city, firstMarket.city);
    await create({ parentId: main.id, type: 'area', name: 'First store' });
    await create({ parentId: main.id, type: 'area', name: 'Second store' });
    const excessNode = (parentId: string) =>
      request('POST', '/nodes', { parentId, type: 'area', name: 'Extra' });
    assert.equal(await errorCode(await excessNode(main.id), 409), 'NODE_SITE_LIMIT_REACHED');
    const capped = {
      ...plan,
      membershipRevision: 4,
      limits: { ...plan.limits!, maxNodes: usage().activeNodes },
    };
    await syncClient(app, capped, [admin]);
    assert.equal(await errorCode(await excessNode(common.id), 409), 'NODE_LIMIT_REACHED');

    await deliverSnapshot(
      app,
      identityEnvelope(
        'ClientAccessSnapshot',
        clientAccess({ ...capped, membershipRevision: 5 }, [admin], false),
      ),
    );
    assert.equal((await request('GET', '/nodes', undefined, other)).status, 403);
  },
);
