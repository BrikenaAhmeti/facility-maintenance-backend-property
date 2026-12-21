import { SignJWT } from 'jose';
import { Types } from 'mongoose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Database } from '../src/database/database';
import { createApp } from '../src/main';
import type { NodeChanged } from '../src/nodes/node-events';
import { NodeModel, type NodeRecord } from '../src/nodes/node-model';
import type { NodeDetail, TreeNode } from '../src/nodes/node-tree';
import type { EventEnvelope, NewEvent } from '../src/shared/event';
import { EventPublisher } from '../src/shared/event-publisher';
import { WorkOrderProtections } from '../src/work-orders/work-order-protections';
import {
  clientMember,
  clientPlan,
  paidSite,
  syncClient,
  syncPlatform,
} from './client-snapshot-fixture';

test(
  'layout nodes protect units, invalidate cached trees, and publish subtree changes',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const clientId = randomUUID();
    const otherClientId = randomUUID();
    assert.ok(process.env.MONGO_URL);
    const mongoUrl = new URL(process.env.MONGO_URL);
    mongoUrl.pathname = '/property_nodes_' + clientId.replaceAll('-', '');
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

    const published: EventEnvelope[] = [];
    const audits: EventEnvelope[] = [];
    let brokerUnavailable = false;
    let attempted: NewEvent | undefined;
    const publish = async <T>(event: NewEvent<T>) => {
      if (event.type !== 'AuditRecorded') attempted = event;
      if (brokerUnavailable) throw new Error('Broker unavailable');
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
    const writeUrl = (await app.getUrl()) + '/api/v1/nodes';
    const readUrl = (await replica.getUrl()) + '/api/v1/nodes';
    const model = replica.get(NodeModel);
    const loadTree = context.mock.method(model, 'get', model.get.bind(model));

    const admin = clientMember(randomUUID());
    const platformId = randomUUID();
    const residentId = randomUUID();
    const plan = clientPlan(clientId, [
      paidSite('10 Main Street'),
      paidSite('12 Main Street'),
      paidSite('14 Main Street'),
      paidSite('16 Main Street'),
    ]);
    await syncClient(app, plan, [admin]);
    await syncClient(app, clientPlan(otherClientId, [paidSite('10 Main Street')]), []);
    await syncPlatform(app, platformId, 'platform_admin');

    const token = (
      role: string,
      orgId: string | null,
      unitIds: string[] = [],
      id: string = randomUUID(),
    ) =>
      new SignJWT({ roles: [role], orgId, unitIds })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(id)
        .setExpirationTime('5m')
        .sign(privateKey);
    const [platform, client] = await Promise.all([
      token('platform_admin', null, [], platformId),
      token('client_admin', clientId, [], admin.userId),
    ]);

    const write = (method: 'POST' | 'PATCH', path: string, access: string, body: object) =>
      fetch(writeUrl + path, {
        method,
        headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const read = (path: string, access: string) =>
      fetch(readUrl + path, { headers: { authorization: 'Bearer ' + access } });
    const json = async <T>(response: Response, status: number) => {
      const data: unknown = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data as T;
    };
    const create = async (body: object, access = client) =>
      json<NodeRecord>(await write('POST', '', access, body), 201);
    const update = async (id: string, body: object) =>
      json<NodeRecord>(await write('PATCH', '/' + id, client, body), 200);
    const tree = async (access: string, owner?: string) =>
      json<TreeNode[]>(await read(owner ? '?clientId=' + owner : '', access), 200);

    assert.equal((await fetch(readUrl)).status, 401);
    assert.equal((await read('', platform)).status, 400);
    const site = { type: 'building', name: 'Main building', address: '10 Main Street' };
    const missingAddress = await write('POST', '', client, { type: 'building', name: site.name });
    assert.equal((await json<{ code: string }>(missingAddress, 400)).code, 'NODE_ADDRESS_REQUIRED');
    const root = await create({ ...site, covered: true });
    assert.equal(root.clientId, clientId);
    assert.deepEqual(root.ancestors, []);
    const otherRoot = await create({ ...site, clientId: otherClientId }, platform);
    assert.equal((await tree(platform, otherClientId))[0].effectiveCovered, false);
    assert.equal((await read('/' + otherRoot.id, client)).status, 404);
    assert.equal((await read('?clientId=' + otherClientId, client)).status, 403);
    assert.equal(
      (
        await write('POST', '', platform, {
          clientId,
          parentId: otherRoot.id,
          type: 'area',
          name: 'Lobby',
        })
      ).status,
      404,
    );

    const floor = await create({ parentId: root.id, type: 'floor', name: 'Ground floor' });
    const firstUnit = await create({
      parentId: floor.id,
      type: 'unit',
      name: 'Unit 1',
      covered: false,
    });
    const secondUnit = await create({ parentId: floor.id, type: 'unit', name: 'Unit 2' });
    const firstRoom = await create({ parentId: firstUnit.id, type: 'room', name: 'Hall' });
    const secondRoom = await create({ parentId: secondUnit.id, type: 'room', name: 'Hall' });
    const commonArea = await create({ parentId: floor.id, type: 'area', name: 'Lobby' });
    assert.equal(firstUnit.isUnit, true);
    assert.deepEqual(firstRoom.ancestors, [root.id, floor.id, firstUnit.id]);
    const duplicate = await write('POST', '', client, {
      parentId: floor.id,
      type: 'room',
      name: '  LOBBY  ',
    });
    assert.equal((await json<{ code: string }>(duplicate, 409)).code, 'NODE_NAME_IN_USE');
    const duplicateRename = await write('PATCH', '/' + commonArea.id, client, { name: 'unit 2' });
    assert.equal((await json<{ code: string }>(duplicateRename, 409)).code, 'NODE_NAME_IN_USE');

    const fullTree = await tree(platform, clientId);
    const fullFloor = fullTree[0].children[0];
    assert.equal(fullFloor.effectiveCovered, true);
    assert.deepEqual(
      fullFloor.children.map(({ id }) => id),
      [commonArea.id, firstUnit.id, secondUnit.id],
    );
    assert.equal(fullFloor.children[1].children[0].effectiveCovered, false);
    const readCalls = loadTree.mock.callCount();
    await syncClient(app, { ...plan, membershipRevision: 2 }, [
      admin,
      clientMember(residentId, 'client_user', [firstUnit.id]),
    ]);
    const member = await token('client_user', clientId, [firstUnit.id], residentId);
    const memberTree = await tree(member);
    assert.equal(loadTree.mock.callCount(), readCalls + 1);
    assert.deepEqual(
      memberTree[0].children[0].children.map(({ id }) => id),
      [commonArea.id, firstUnit.id],
    );
    const room = await json<NodeDetail>(await read('/' + firstRoom.id, member), 200);
    assert.deepEqual(
      room.path.map(({ id }) => id),
      [root.id, floor.id, firstUnit.id, firstRoom.id],
    );
    assert.equal((await read('/' + secondRoom.id, member)).status, 404);
    assert.equal((await write('PATCH', '/' + root.id, member, { covered: false })).status, 403);

    const newArea = await create({ parentId: floor.id, type: 'area', name: 'Storage' });
    const refreshed = await tree(member);
    assert.ok(refreshed[0].children[0].children.some(({ id }) => id === newArea.id));
    assert.equal(loadTree.mock.callCount(), readCalls + 2);
    await update(firstUnit.id, { covered: null });
    const inherited = await json<NodeDetail>(await read('/' + firstRoom.id, member), 200);
    assert.equal(inherited.effectiveCovered, true);
    const refreshedCalls = loadTree.mock.callCount();
    await tree(platform, otherClientId);
    assert.equal(loadTree.mock.callCount(), refreshedCalls);

    await app.get(WorkOrderProtections).setRebuildComplete(true);
    await update(floor.id, { archivedAt: new Date().toISOString() });
    assert.deepEqual((await tree(client))[0].children, []);
    assert.equal((await read('/' + firstRoom.id, member)).status, 404);
    await update(floor.id, { archivedAt: null });
    assert.equal((await tree(client))[0].children[0].id, floor.id);

    await context.test(
      'moves, updates, and archives a branch and publishes affected items',
      async () => {
        const annex = await create({
          ...site,
          name: 'Annex',
          address: '12 Main Street',
          covered: false,
        });
        const patch = (id: string, action: string, changes: object, access = client) =>
          write('PATCH', '/' + id + '/' + action, access, changes);
        const cycle = await patch(root.id, 'move', { parentId: firstRoom.id });
        assert.equal((await json<{ code: string }>(cycle, 422)).code, 'NODE_MOVE_CYCLE');
        assert.equal(
          (await patch(floor.id, 'move', { parentId: otherRoot.id }, platform)).status,
          404,
        );
        assert.equal((await patch(floor.id, 'move', { parentId: annex.id }, member)).status, 403);
        assert.equal((await patch(floor.id, 'move', {})).status, 400);
        assert.equal((await patch(floor.id, 'move', { parentId: null })).status, 400);
        assert.equal((await patch(floor.id, 'coverage', { covered: 'false' })).status, 400);
        assert.equal((await patch(floor.id, 'unit', {})).status, 400);

        const collidingFloor = await create({
          parentId: annex.id,
          type: 'floor',
          name: floor.name,
        });
        const duplicateMove = await patch(floor.id, 'move', { parentId: annex.id });
        assert.equal((await json<{ code: string }>(duplicateMove, 409)).code, 'NODE_NAME_IN_USE');
        await update(collidingFloor.id, { name: 'First floor' });

        const db = (await app.get(Database).connect()).getClient().db();
        const items = db.collection<{ clientId: string; nodeId: Types.ObjectId }>('items');
        const roomId = new Types.ObjectId(firstRoom.id);
        const planted = await items.insertMany([
          { clientId, nodeId: roomId },
          { clientId, nodeId: new Types.ObjectId(commonArea.id) },
          { clientId, nodeId: new Types.ObjectId(annex.id) },
          { clientId: otherClientId, nodeId: roomId },
        ]);
        const changedItems = () => {
          const event = published.at(-1);
          assert.ok(event);
          assert.equal(event.type, 'NodeChanged');
          assert.equal(event.version, 1);
          const data = event.data as NodeChanged;
          assert.equal(data.clientId, clientId);
          return data.items;
        };
        const changedRoom = () => {
          const item = changedItems().find(
            ({ itemId }) => itemId === planted.insertedIds[0].toHexString(),
          );
          assert.ok(item);
          return item;
        };

        const moved = await json<NodeRecord>(
          await patch(floor.id, 'move', { parentId: annex.id }),
          200,
        );
        assert.deepEqual(moved.ancestors, [annex.id]);
        const nodes = await app.get(NodeModel).get();
        const savedRoom = await nodes.findById(roomId).lean();
        const expectedAncestors = [annex.id, floor.id, firstUnit.id];
        assert.deepEqual(
          savedRoom?.ancestors.map((id) => id.toHexString()),
          expectedAncestors,
        );
        const detail = await json<NodeDetail>(await read('/' + firstRoom.id, member), 200);
        assert.deepEqual(
          detail.path.map(({ id }) => id),
          [...expectedAncestors, firstRoom.id],
        );
        assert.equal(detail.effectiveCovered, false);
        assert.deepEqual(
          changedItems()
            .map(({ itemId }) => itemId)
            .sort(),
          [planted.insertedIds[0].toHexString(), planted.insertedIds[1].toHexString()].sort(),
        );
        assert.deepEqual(changedRoom().path, detail.path);
        assert.equal(changedRoom().unitId, firstUnit.id);
        assert.equal(changedRoom().effectiveCovered, false);

        brokerUnavailable = true;
        const delayed = await patch(floor.id, 'coverage', { covered: true });
        assert.equal((await json<{ code: string }>(delayed, 503)).code, 'NODE_CHANGE_PENDING');
        const pendingId = attempted?.eventId;
        assert.ok(pendingId);
        brokerUnavailable = false;
        const leases = db.collection<{ _id: string }>('layout_node_leases');
        for (let index = 0; index < 80; index += 1) {
          if (
            published.some(({ eventId }) => eventId === pendingId) &&
            !(await leases.findOne({ _id: clientId }))
          ) {
            break;
          }
          await setTimeout(50);
        }
        assert.ok(published.some(({ eventId }) => eventId === pendingId));
        assert.equal(changedRoom().effectiveCovered, true);
        await json<NodeRecord>(await patch(floor.id, 'coverage', { covered: null }), 200);
        assert.equal(changedRoom().effectiveCovered, false);

        await json<NodeRecord>(await patch(firstUnit.id, 'unit', { isUnit: false }), 200);
        assert.equal(changedRoom().unitId, null);
        await json<NodeRecord>(await patch(floor.id, 'unit', { isUnit: true }), 200);
        assert.equal(changedRoom().unitId, floor.id);
        assert.equal((await read('/' + firstRoom.id, member)).status, 404);

        const archive = () =>
          fetch(writeUrl + '/' + floor.id, {
            method: 'DELETE',
            headers: { authorization: 'Bearer ' + client },
          });
        assert.equal((await archive()).status, 204);
        assert.equal((await read('/' + firstRoom.id, client)).status, 404);
        const archived = await nodes.find({ clientId, ancestors: floor.id }).lean();
        assert.equal(archived.length, 6);
        assert.ok(archived.every(({ archivedAt }) => archivedAt !== null));
        assert.equal(changedRoom().archivedAt, archived[0].archivedAt?.toISOString());
        assert.ok(await items.findOne({ _id: planted.insertedIds[0] }));
        const eventCount = published.length;
        assert.equal((await archive()).status, 204);
        assert.equal(published.length, eventCount);
      },
    );

    await context.test('opposing moves across instances leave an acyclic tree', async () => {
      const east = await create({ ...site, name: 'East building', address: '14 Main Street' });
      const west = await create({ ...site, name: 'West building', address: '16 Main Street' });
      const move = (url: string, id: string, parentId: string) =>
        fetch(url + '/' + id + '/move', {
          method: 'PATCH',
          headers: { authorization: 'Bearer ' + client, 'content-type': 'application/json' },
          body: JSON.stringify({ parentId }),
        });
      const responses = await Promise.all([
        move(writeUrl, east.id, west.id),
        move(readUrl, west.id, east.id),
      ]);
      const successful = responses.find(({ status }) => status === 200);
      const rejected = responses.find(({ status }) => status === 409 || status === 422);
      assert.ok(successful);
      assert.ok(rejected);
      const moved = await json<NodeRecord>(successful, 200);
      const parent = (await tree(client)).find(({ id }) => id === moved.parentId);
      assert.ok(parent?.children.some(({ id }) => id === moved.id));
    });

    const samples = [
      ['layout.create', 'succeeded'],
      ['layout.read', 'succeeded'],
      ['layout.update', 'succeeded'],
      ['layout.archive', 'succeeded'],
      ['layout.move', 'succeeded'],
      ['layout.move', 'denied'],
      ['layout.change_coverage', 'succeeded'],
      ['layout.create', 'denied'],
    ];
    const hasAudit = (action: string, outcome: string) =>
      audits.some(({ version, data }) => {
        const row = data as { action: string; outcome: string; clientId: string };
        return (
          version === 1 &&
          row.clientId === clientId &&
          row.action === action &&
          row.outcome === outcome
        );
      });
    for (
      let attempt = 0;
      attempt < 80 && !samples.every(([action, outcome]) => hasAudit(action, outcome));
      attempt += 1
    ) {
      await setTimeout(50);
    }
    for (const [action, outcome] of samples)
      assert.ok(hasAudit(action, outcome), `${action} ${outcome} audit is missing`);
  },
);
