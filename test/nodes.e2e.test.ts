import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Database } from '../src/database/database';
import { createApp } from '../src/main';
import { NodeModel, type NodeRecord } from '../src/nodes/node-model';
import type { NodeDetail, TreeNode } from '../src/nodes/node-tree';

test(
  'layout nodes protect units, inherit coverage, and invalidate the client tree across instances',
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
    await Promise.all([app.listen(0, '127.0.0.1'), replica.listen(0, '127.0.0.1')]);
    const writeUrl = (await app.getUrl()) + '/api/v1/nodes';
    const readUrl = (await replica.getUrl()) + '/api/v1/nodes';
    const model = replica.get(NodeModel);
    const loadTree = context.mock.method(model, 'get', model.get.bind(model));

    const token = (role: string, orgId: string | null, unitIds: string[] = []) =>
      new SignJWT({ roles: [role], orgId, unitIds })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(randomUUID())
        .setExpirationTime('5m')
        .sign(privateKey);
    const [platform, client] = await Promise.all([
      token('platform_admin', null),
      token('client_admin', clientId),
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
    const member = await token('client_user', clientId, [firstUnit.id]);
    const memberTree = await tree(member);
    assert.equal(loadTree.mock.callCount(), readCalls);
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
    assert.equal(loadTree.mock.callCount(), readCalls + 1);
    await update(firstUnit.id, { covered: null });
    const inherited = await json<NodeDetail>(await read('/' + firstRoom.id, member), 200);
    assert.equal(inherited.effectiveCovered, true);
    const refreshedCalls = loadTree.mock.callCount();
    await tree(platform, otherClientId);
    assert.equal(loadTree.mock.callCount(), refreshedCalls);

    await update(floor.id, { archivedAt: new Date().toISOString() });
    assert.deepEqual((await tree(client))[0].children, []);
    assert.equal((await read('/' + firstRoom.id, member)).status, 404);
    await update(floor.id, { archivedAt: null });
    assert.equal((await tree(client))[0].children[0].id, floor.id);
  },
);
