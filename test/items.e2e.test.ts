import { NestFactory } from '@nestjs/core';
import { SignJWT } from 'jose';
import { Types } from 'mongoose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import qrcode from 'qrcode-generator';
import { CatalogCache } from '../src/catalog/catalog-cache';
import { CatalogModels, type ItemTypeRecord } from '../src/catalog/catalog-models';
import { Database } from '../src/database/database';
import { seedCatalog } from '../src/database/seed';
import { ReplayModule } from '../src/events-replay';
import {
  ItemModel,
  type Item,
  type ItemEventData,
  type ItemRecord,
  type ItemSnapshot,
} from '../src/items/item-model';
import { createApp } from '../src/main';
import type { NodeChanged } from '../src/nodes/node-events';
import type { NodeRecord } from '../src/nodes/node-model';
import type { EventEnvelope, NewEvent } from '../src/shared/event';
import { EventPublisher } from '../src/shared/event-publisher';
import { replayEvents } from '../src/shared/event-replay';
import {
  clientMember,
  clientPlan,
  paidSite,
  syncClient,
  syncPlatform,
} from './client-snapshot-fixture';

test(
  'items continue batch numbering, respect layout access, and publish and replay their state',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const clientId = randomUUID();
    assert.ok(process.env.MONGO_URL);
    const mongoUrl = new URL(process.env.MONGO_URL);
    mongoUrl.pathname = '/property_items_' + clientId.replaceAll('-', '');
    process.env.MONGO_URL = mongoUrl.href;

    const app = await createApp({ logger: false });
    context.after(async () => {
      try {
        await (await app.get(Database).connect()).dropDatabase();
      } finally {
        await app.close();
      }
    });
    const replica = await createApp({ logger: false });
    context.after(() => replica.close());
    await seedCatalog(app.get(CatalogModels), app.get(CatalogCache));

    const published: EventEnvelope[] = [];
    const audits: EventEnvelope[] = [];
    let brokerUnavailable = false;
    let failedEvent: NewEvent | undefined;
    const publish = async <T>(event: NewEvent<T>) => {
      if (brokerUnavailable) {
        if (event.type !== 'AuditRecorded') failedEvent = event;
        throw new Error('Broker unavailable');
      }
      const envelope = {
        ...event,
        eventId: event.eventId ?? randomUUID(),
        occurredAt: event.occurredAt ?? new Date().toISOString(),
        producer: 'property',
      };
      (event.type === 'AuditRecorded' ? audits : published).push(envelope);
      return envelope;
    };
    context.mock.method(app.get(EventPublisher), 'publish', publish);
    context.mock.method(replica.get(EventPublisher), 'publish', publish);
    await Promise.all([app.listen(0, '127.0.0.1'), replica.listen(0, '127.0.0.1')]);
    const base = (await app.getUrl()) + '/api/v1';
    const second = (await replica.getUrl()) + '/api/v1';
    const admin = clientMember(randomUUID());
    const restrictedMember = clientMember(randomUUID(), 'client_user');
    const assignedId = randomUUID();
    const otherClientId = randomUUID();
    const outsiderMember = clientMember(randomUUID());
    const plan = clientPlan(clientId, [paidSite('12 Main Street')]);
    await syncClient(app, plan, [admin, restrictedMember]);
    await syncClient(app, clientPlan(otherClientId, []), [outsiderMember]);
    const platformId = randomUUID();
    await syncPlatform(app, platformId, 'platform_admin');

    const token = (
      role: string,
      orgId: string | null,
      mode: 'self' | 'managed' | null,
      unitIds: string[] = [],
      id: string = randomUUID(),
    ) =>
      new SignJWT({ roles: [role], orgId, mode, unitIds })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(id)
        .setExpirationTime('5m')
        .sign(privateKey);
    const [platform, self, managed, outsider, restricted] = await Promise.all([
      token('platform_admin', null, null, [], platformId),
      token('client_admin', clientId, 'self', [], admin.userId),
      token('client_admin', clientId, 'managed', [], admin.userId),
      token('client_admin', otherClientId, 'self', [], outsiderMember.userId),
      token('client_user', clientId, 'managed', [], restrictedMember.userId),
    ]);
    const request = (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      access: string,
      body?: object,
      server = base,
    ) =>
      fetch(server + path, {
        method,
        headers: {
          authorization: 'Bearer ' + access,
          ...(body && { 'content-type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
    const json = async <T>(response: Response, status: number) => {
      const data: unknown = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data as T;
    };
    const createNode = async (body: object, access = managed) =>
      json<NodeRecord>(await request('POST', '/nodes', access, body), 201);
    const makeType = async (access: string, en: string, sq: string) =>
      json<ItemTypeRecord>(
        await request('POST', '/catalog/item-types', access, {
          category: 'electrical',
          name: { en, sq },
        }),
        201,
      );
    const socket = await makeType(platform, 'Socket', 'Prizë');
    const sensor = await makeType(self, 'Sensor', 'Sensor');
    const otherType = await makeType(outsider, 'Other sensor', 'Sensor tjetër');
    const root = await createNode(
      {
        type: 'building',
        name: 'Main building',
        address: '12 Main Street',
        covered: true,
      },
      self,
    );
    const unit = await createNode({ type: 'unit', name: 'Unit 1', parentId: root.id }, self);
    const room = await createNode({ type: 'room', name: 'Study', parentId: unit.id }, self);
    const custom = await json<ItemRecord[]>(
      await request('POST', '/nodes/' + root.id + '/items', self, {
        itemTypeId: sensor.id,
        quantity: 1,
      }),
      201,
    );
    assert.equal(custom[0].name, 'Sensor 1');
    await syncClient(app, { ...plan, mode: 'managed', membershipRevision: 2 }, [
      admin,
      restrictedMember,
      clientMember(assignedId, 'client_user', [unit.id]),
    ]);
    const assigned = await token('client_user', clientId, 'managed', [unit.id], assignedId);
    const roomItems = '/nodes/' + room.id + '/items';
    const createItems = (
      itemTypeId: string,
      quantity: number,
      access = managed,
      server = base,
      path = roomItems,
    ) => request('POST', path, access, { itemTypeId, quantity }, server);

    for (const quantity of [0, 51, 2.5]) {
      assert.equal((await createItems(socket.id, quantity)).status, 400);
    }
    const forbidden = await json<{ code: string }>(await createItems(sensor.id, 1), 403);
    assert.equal(forbidden.code, 'CATALOG_CUSTOM_NOT_ALLOWED');
    assert.equal((await createItems(otherType.id, 1)).status, 404);
    assert.equal((await createItems(sensor.id, 1, self)).status, 401);
    assert.equal((await createItems(socket.id, 1, assigned)).status, 403);

    const [first, secondItem] = await json<ItemRecord[]>(await createItems(socket.id, 2), 201);
    assert.deepEqual([first.name, secondItem.name], ['Socket 1', 'Socket 2']);
    assert.notEqual(first.qrCode, secondItem.qrCode);
    const qrLookup = '/items/by-qr/' + first.qrCode;
    const qrImage = '/items/' + first.id + '/qr';
    const locationPath = [root, unit, room].map(({ id, type, name }) => ({ id, type, name }));
    const creations = published.filter(({ type }) => type === 'ItemCreated');
    assert.deepEqual(creations.at(-2)?.data, {
      itemId: first.id,
      clientId,
      nodeId: room.id,
      category: 'electrical',
      name: first.name,
      covered: true,
      unitId: unit.id,
      locationPath,
    } satisfies ItemEventData);
    assert.equal(published.at(-1)?.type, 'ItemCreated');

    assert.deepEqual(await json<ItemRecord[]>(await request('GET', roomItems, assigned), 200), [
      first,
      secondItem,
    ]);
    assert.deepEqual(await json<ItemRecord>(await request('GET', qrLookup, assigned), 200), first);
    assert.equal((await fetch(base + qrLookup)).status, 401);
    for (const access of [restricted, outsider]) {
      for (const path of [roomItems, qrLookup, qrImage]) {
        const denied = await request('GET', path, access);
        assert.equal(denied.status, 404);
        assert.match(denied.headers.get('content-type') ?? '', /^application\/json/i);
      }
    }
    const svg = await request('GET', qrImage, assigned);
    assert.equal(svg.status, 200);
    assert.match(svg.headers.get('content-type') ?? '', /^image\/svg\+xml/i);
    const qr = qrcode(0, 'M');
    qr.addData(first.qrCode);
    qr.make();
    assert.equal(await svg.text(), qr.createSvgTag({ scalable: true }));

    assert.equal(
      (await request('PATCH', '/items/' + first.id, outsider, { name: 'Other' })).status,
      404,
    );
    const renamed = await json<ItemRecord>(
      await request('PATCH', '/items/' + first.id, managed, { name: ' Desk socket ' }),
      200,
    );
    assert.equal(renamed.name, 'Desk socket');
    assert.equal(renamed.qrCode, first.qrCode);
    assert.equal(published.at(-1)?.type, 'ItemUpdated');
    assert.equal((published.at(-1)?.data as ItemEventData).name, renamed.name);
    assert.equal((await request('DELETE', '/items/' + secondItem.id, managed)).status, 204);
    assert.equal((await request('DELETE', '/items/' + secondItem.id, managed)).status, 204);
    assert.equal(published.at(-1)?.type, 'ItemRemoved');
    assert.equal((await request('GET', '/items/by-qr/' + secondItem.qrCode, managed)).status, 404);

    const next = await json<ItemRecord[]>(await createItems(socket.id, 1, managed, second), 201);
    assert.equal(next[0].name, 'Socket 3');

    const items = await app.get(ItemModel).get();
    const db = (await app.get(Database).connect()).getClient().db();
    await db.collection<Omit<Item, 'sequence'>>('items').insertOne({
      clientId,
      nodeId: new Types.ObjectId(room.id),
      itemTypeId: new Types.ObjectId(socket.id),
      name: 'Socket 9',
      qrCode: randomUUID(),
      archivedAt: null,
    });
    brokerUnavailable = true;
    const queued = await json<ItemRecord[]>(await createItems(socket.id, 1), 201);
    assert.equal(queued[0].name, 'Socket 10');
    const pendingId = failedEvent?.eventId;
    assert.ok(pendingId);
    const savedPending = (await items.findById(queued[0].id).lean())?.pendingEvent;
    assert.equal(savedPending?.eventId + ':snapshot', pendingId);
    brokerUnavailable = false;
    const leases = db.collection<{ _id: string }>('layout_node_leases');
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (
        published.some(({ eventId }) => eventId === pendingId) &&
        !(await leases.findOne({ _id: clientId }))
      )
        break;
      await setTimeout(50);
    }
    assert.ok(published.some(({ eventId }) => eventId === pendingId));
    assert.equal((await items.findById(queued[0].id).lean())?.pendingEvent, undefined);

    const common = await createNode({ type: 'area', name: 'Lobby', parentId: root.id });
    const bulk = await json<ItemRecord[]>(
      await createItems(socket.id, 50, managed, base, '/nodes/' + common.id + '/items'),
      201,
    );
    assert.equal(bulk.length, 50);
    assert.equal(bulk[0].name, 'Socket 1');
    assert.equal(bulk[49].name, 'Socket 50');
    assert.equal(new Set(bulk.map(({ qrCode }) => qrCode)).size, 50);
    assert.equal((await request('GET', '/items/by-qr/' + bulk[0].qrCode, restricted)).status, 200);
    const commonItems = '/nodes/' + common.id + '/items';
    const allocate = (server: string) => createItems(socket.id, 1, managed, server, commonItems);
    const requests = await Promise.all([allocate(base), allocate(second)]);
    const names: string[] = [];
    for (const response of requests) {
      if (response.status === 409) {
        assert.equal((await json<{ code: string }>(response, 409)).code, 'NODE_LAYOUT_BUSY');
        names.push((await json<ItemRecord[]>(await allocate(second), 201))[0].name);
      } else {
        names.push((await json<ItemRecord[]>(response, 201))[0].name);
      }
    }
    assert.deepEqual(names.sort(), ['Socket 51', 'Socket 52']);

    assert.equal(
      (await request('PATCH', '/nodes/' + unit.id + '/coverage', managed, { covered: false }))
        .status,
      200,
    );
    const changed = published.at(-1)?.data as NodeChanged;
    assert.equal(published.at(-1)?.type, 'NodeChanged');
    assert.equal(
      changed.items.find(({ itemId }) => itemId === secondItem.id)?.archivedAt != null,
      true,
    );
    assert.equal(changed.items.find(({ itemId }) => itemId === first.id)?.effectiveCovered, false);

    const qrAudit = () =>
      audits.find(({ data }) => {
        const record = data as { action: string; outcome: string; target: { id: string } };
        return (
          record.action === 'asset.read_qr' &&
          record.outcome === 'succeeded' &&
          record.target.id === first.id
        );
      });
    for (let attempt = 0; attempt < 80 && !qrAudit(); attempt += 1) await setTimeout(50);
    const event = qrAudit();
    assert.ok(event);
    assert.equal(event.version, 1);
    assert.equal((event.data as { actor: string; clientId: string }).actor, assignedId);
    assert.equal((event.data as { actor: string; clientId: string }).clientId, clientId);
    assert.ok(audits.every(({ data }) => !JSON.stringify(data).includes(first.qrCode)));

    const replay = await NestFactory.createApplicationContext(ReplayModule, {
      abortOnError: false,
      logger: false,
    });
    try {
      context.mock.method(replay.get(EventPublisher), 'publish', publish);
      const offset = published.length;
      const itemCount = await items.countDocuments();
      assert.equal(await replayEvents(replay), 2 * itemCount + 6);
      const replayed = published.slice(offset);
      const state = (id: string) =>
        replayed.find(
          (event) => event.type !== 'ItemSnapshot' && (event.data as ItemEventData).itemId === id,
        );
      assert.equal(state(first.id)?.type, 'ItemCreated');
      assert.equal((state(first.id)?.data as ItemEventData).name, 'Desk socket');
      assert.equal((state(first.id)?.data as ItemEventData).covered, false);
      assert.equal(state(secondItem.id)?.type, 'ItemRemoved');
      const snapshot = replayed.find(
        ({ type, data }) => type === 'ItemSnapshot' && (data as ItemSnapshot).itemId === first.id,
      )?.data as ItemSnapshot;
      assert.equal(snapshot.siteRef, plan.sites[0].ref);
      assert.equal(snapshot.city, plan.sites[0].city);
      assert.equal(snapshot.itemTypeId, socket.id);
      assert.equal(snapshot.unitId, unit.id);
    } finally {
      await replay.close();
    }
  },
);
