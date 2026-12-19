import { SignJWT } from 'jose';
import type { Types } from 'mongoose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Database } from '../src/database/database';
import { createApp } from '../src/main';
import { NodeModel, type NodeRecord } from '../src/nodes/node-model';
import { EventPublisher } from '../src/shared/event-publisher';
import type { NewEvent } from '../src/shared/event';
import { workOrderProtectionSubscription } from '../src/work-orders/work-order-protection-consumer';
import { WorkOrderProtections } from '../src/work-orders/work-order-protections';
import { clientMember, clientPlan, paidSite, syncClient } from './client-snapshot-fixture';

test(
  'archive guards follow moved nodes and keep each ticket protected until its latest revision clears it',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const clientId = randomUUID();
    assert.ok(process.env.MONGO_URL);
    const mongoUrl = new URL(process.env.MONGO_URL);
    mongoUrl.pathname = '/property_protection_' + clientId.replaceAll('-', '');
    process.env.MONGO_URL = mongoUrl.href;

    const app = await createApp({ logger: false });
    context.mock.method(app.get(EventPublisher), 'publish', async <T>(event: NewEvent<T>) => ({
      ...event,
      eventId: event.eventId ?? randomUUID(),
      occurredAt: event.occurredAt ?? new Date().toISOString(),
      producer: 'property',
    }));
    const database = app.get(Database);
    context.after(async () => {
      try {
        await (await database.connect()).dropDatabase();
      } finally {
        await app.close();
      }
    });
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api/v1/nodes';
    const userId = randomUUID();
    await syncClient(
      app,
      clientPlan(clientId, [paidSite('12 Main Street'), paidSite('14 Main Street')]),
      [clientMember(userId)],
    );
    const token = await new SignJWT({ roles: ['client_admin'], orgId: clientId })
      .setProtectedHeader({ alg: 'RS256' })
      .setSubject(userId)
      .setExpirationTime('5m')
      .sign(privateKey);
    const protections = app.get(WorkOrderProtections);
    const consumer = workOrderProtectionSubscription(protections);
    const request = (method: string, path: string, body?: object) =>
      fetch(base + path, {
        method,
        headers: {
          authorization: 'Bearer ' + token,
          ...(body && { 'content-type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
    const json = async <T>(response: Response, status: number) => {
      const data: unknown = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data as T;
    };
    const create = async (body: object) => json<NodeRecord>(await request('POST', '', body), 201);
    const archive = (id: string) => request('DELETE', '/' + id);
    const blocked = async (id: string) =>
      assert.equal(
        (await json<{ code: string }>(await archive(id), 409)).code,
        'NODE_HAS_OPEN_WORK_ORDERS',
      );

    const west = await create({ type: 'building', name: 'West', address: '12 Main Street' });
    const east = await create({ type: 'building', name: 'East', address: '14 Main Street' });
    const floor = await create({ type: 'floor', name: 'First floor', parentId: east.id });
    const room = await create({ type: 'room', name: 'Workshop', parentId: west.id });
    const sibling = await create({ type: 'room', name: 'Store room', parentId: floor.id });
    const first = randomUUID();
    const second = randomUUID();
    const deliver = (
      workOrderId: string,
      revision: number,
      isProtected: boolean,
      owner = clientId,
    ) =>
      consumer.handle({
        eventId: randomUUID(),
        type: 'WorkOrderProtectionChanged',
        version: 1,
        producer: 'maintenance',
        occurredAt: new Date().toISOString(),
        data: { workOrderId, clientId: owner, nodeId: room.id, revision, protected: isProtected },
      });

    assert.equal(
      (await json<{ code: string }>(await archive(west.id), 503)).code,
      'WORK_ORDER_PROTECTION_REBUILDING',
    );
    await deliver(first, 1, true);
    assert.equal(
      (await json<{ code: string }>(await archive(sibling.id), 503)).code,
      'WORK_ORDER_PROTECTION_REBUILDING',
    );
    await deliver(second, 2, true);
    await deliver(randomUUID(), 1, true, randomUUID());
    await protections.setRebuildComplete(true);

    await blocked(west.id);
    await blocked(room.id);
    const patchArchive = await request('PATCH', '/' + room.id, {
      archivedAt: new Date().toISOString(),
    });
    assert.equal(
      (await json<{ code: string }>(patchArchive, 409)).code,
      'NODE_HAS_OPEN_WORK_ORDERS',
    );
    assert.equal((await archive(sibling.id)).status, 204);

    const moved = await json<NodeRecord>(
      await request('PATCH', '/' + room.id + '/move', { parentId: floor.id }),
      200,
    );
    assert.deepEqual(moved.ancestors, [east.id, floor.id]);
    assert.equal((await archive(west.id)).status, 204);
    await blocked(east.id);

    await deliver(first, 2, false);
    await deliver(second, 1, false);
    await deliver(second, 2, false);
    await blocked(east.id);
    await deliver(second, 3, false);
    await deliver(first, 1, true);
    assert.equal((await archive(east.id)).status, 204);
    assert.equal((await request('GET', '/' + room.id)).status, 404);

    const nodes = await app.get(NodeModel).get();
    const archived = await nodes.findById(room.id).lean();
    assert.ok(archived?.archivedAt instanceof Date);
    const saved = await (
      await database.connect()
    )
      .getClient()
      .db()
      .collection<{
        _id: string;
        clientId: string;
        nodeId: Types.ObjectId;
        revision: number;
        protected: boolean;
      }>('work_order_protections')
      .find({ clientId, nodeId: archived._id })
      .toArray();
    assert.deepEqual(
      new Map(
        saved.map(({ _id, revision, protected: isProtected }) => [_id, { revision, isProtected }]),
      ),
      new Map([
        [first, { revision: 2, isProtected: false }],
        [second, { revision: 3, isProtected: false }],
      ]),
    );
  },
);
