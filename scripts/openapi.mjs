import 'reflect-metadata';
import { MetadataScanner, ModulesContainer } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { before } from '@nestjs/swagger/plugin';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import process from 'node:process';
import { format, resolveConfig } from 'prettier';
import ts from 'typescript';

const output = resolve('dist/openapi');
const require = createRequire(import.meta.url);
const string = { type: 'string' };
const errorSchema = { $ref: '#/components/schemas/HttpError' };

function compileControllers() {
  const report = (diagnostic) => {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  };
  const config = ts.getParsedCommandLineOfConfigFile(
    'tsconfig.build.json',
    { outDir: output },
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: report,
    },
  );
  if (!config) throw new Error('Could not read the build configuration');
  if (config.errors.length) report(config.errors[0]);
  const program = ts.createProgram(config.fileNames, config.options);
  const emit = program.emit(undefined, undefined, undefined, false, {
    before: [
      before(
        { dtoFileNameSuffix: ['-dto.ts'], controllerFileNameSuffix: [], classValidatorShim: true },
        program,
      ),
    ],
  });
  const errors = [...ts.getPreEmitDiagnostics(program), ...emit.diagnostics];
  if (errors.length) report(errors[0]);
}

function controllerAccess(app, publicRouteKey, rolesKey) {
  const scanner = new MetadataScanner();
  const access = new Map();
  for (const module of app.get(ModulesContainer).values()) {
    for (const { metatype } of module.controllers.values()) {
      for (const method of scanner.getAllMethodNames(metatype.prototype)) {
        const handler = metatype.prototype[method];
        const read = (key) =>
          Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, metatype);
        access.set(`${metatype.name}.${method}`, {
          public: read(publicRouteKey),
          roles: read(rolesKey),
        });
      }
    }
  }
  return access;
}

function errorResponse(description, example) {
  return {
    description,
    content: { 'application/json': { schema: errorSchema, ...(example && { example }) } },
  };
}

function documentAccess(document, access) {
  document.components.schemas.HttpError = {
    type: 'object',
    required: ['statusCode', 'error', 'message', 'details', 'path', 'timestamp', 'correlationId'],
    properties: {
      statusCode: { type: 'integer' },
      code: string,
      error: string,
      message: string,
      details: {
        nullable: true,
        description: 'Additional error information or validation messages.',
      },
      path: string,
      timestamp: { ...string, format: 'date-time' },
      correlationId: string,
    },
  };
  for (const [path, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      const route = access.get(operation.operationId);
      if (!route) throw new Error(`Could not resolve ${operation.operationId} to its controller`);
      if (route.public) continue;
      operation.security = [{ accessToken: [] }];
      if (route.roles?.length) operation['x-roles'] = route.roles;
      operation.responses['400'] = errorResponse('Invalid input or unknown field.');
      operation.responses['401'] = errorResponse('Missing, invalid, or stale access token.');
      operation.responses['403'] = errorResponse(
        'Inactive membership, insufficient role, or scope restriction.',
      );
      if (path.includes('{'))
        operation.responses['404'] = errorResponse('Resource unavailable in the current scope.');
      if (method !== 'get') {
        operation.responses['409'] = errorResponse(
          'A name, layout lock, protected work order, or plan limit blocks this write.',
        );
        operation.responses['503'] = errorResponse(
          'A required projection or pending layout change is unavailable.',
        );
      }
    }
  }
}

function documentLayout(document, prefix, buildTree) {
  const clientId = '5ee04377-d318-4671-9ecb-053393f4f78f';
  const siteRef = '2a218d30-aa1d-4a0f-9996-336a62da736f';
  const rootId = '507f191e810c19729de860e1';
  const floorId = '507f191e810c19729de860e2';
  const address = '10 Main Street';
  const city = 'Prishtina';
  const root = { type: 'building', name: 'Main building', address, city, siteRef, covered: true };
  const defaults = {
    clientId,
    ancestors: [],
    parentId: null,
    address: null,
    siteRef: null,
    city: null,
    siteBinding: null,
    isUnit: false,
    covered: null,
    archivedAt: null,
  };
  const tree = buildTree(
    [
      { ...defaults, ...root, id: rootId, siteBinding: 'bound' },
      { ...defaults, id: floorId, parentId: rootId, type: 'floor', name: 'Ground floor' },
      {
        ...defaults,
        id: '507f191e810c19729de860e3',
        parentId: floorId,
        type: 'area',
        name: 'Shared stairwell',
      },
      {
        ...defaults,
        id: '507f191e810c19729de860e4',
        parentId: floorId,
        type: 'unit',
        name: 'Unit 1',
        isUnit: true,
      },
    ],
    {
      orgId: clientId,
      membershipRevision: 1,
      mode: 'managed',
      segmentCode: 'building_with_units',
      sites: [
        {
          ref: siteRef,
          name: root.name,
          city,
          address,
          scope: 'building_with_units',
          coveredUnitCount: 1,
          addOns: [],
        },
      ],
    },
  );
  const base = `/${prefix}`;
  const nodes = document.paths[`${base}/nodes`];
  nodes.post.requestBody.content['application/json'].example = { clientId, ...root };
  nodes.post.responses['400'] = errorResponse('Invalid layout node.', {
    statusCode: 400,
    error: 'Bad Request',
    message: 'Bad Request',
    details: ['name must be longer than or equal to 1 characters'],
    path: `${base}/nodes`,
    timestamp: '2026-05-19T10:30:00.000Z',
    correlationId: 'layout-validation-example',
  });
  nodes.get.description =
    'Platform staff choose a client. Client members read their own layout. Residents see shared spaces and their assigned units.';
  nodes.get.responses['200'] = {
    description: 'Nested layout with effective coverage, paid-site binding, and the nearest unit.',
    content: {
      'application/json': { schema: { type: 'array', items: { type: 'object' } }, example: tree },
    },
  };
  document.paths[`${base}/nodes/{id}/move`].patch.responses['422'] = errorResponse(
    'The requested parent would create a cycle (NODE_MOVE_CYCLE).',
  );
  document.paths[`${base}/nodes/{id}`].delete.responses['409'] = errorResponse(
    'The node or a descendant protects an open work order (NODE_HAS_OPEN_WORK_ORDERS).',
  );
  document.paths[`${base}/catalog/item-types`].post.description =
    'Platform administrators create global types. Active client administrators can create custom types for their own self-managed organization.';
  document.paths[`${base}/items/{id}/qr`].get.responses['200'] = {
    description: 'Authorized item QR image.',
    content: { 'image/svg+xml': { schema: { ...string, format: 'binary' } } },
  };
  document.paths['/health'].get.responses['503'] = errorResponse(
    'MongoDB or Redis health check failed.',
  );
  document.paths['/metrics'].get.responses['200'] = {
    description: 'Prometheus metrics.',
    content: { 'text/plain': { schema: string } },
  };
}

async function generate() {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Generate OpenAPI in a local development environment');
  compileControllers();
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  Object.assign(process.env, {
    JWT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
    CORS_ORIGIN: 'http://localhost:5173',
    MONGO_URL: 'mongodb://127.0.0.1:1/property',
    REDIS_URL: 'redis://127.0.0.1:1',
    RABBITMQ_URL: 'amqp://127.0.0.1:1',
    RABBITMQ_TLS: 'false',
  });

  const { createApp } = require(resolve(output, 'main.js'));
  const { publicRouteKey, rolesKey } = require(resolve(output, 'shared/auth-decorators.js'));
  const { apiPrefix } = require(resolve(output, 'environment.js'));
  const { buildTree } = require(resolve(output, 'nodes/node-tree.js'));
  const app = await createApp({ logger: false });
  try {
    const config = new DocumentBuilder()
      .setTitle('Facility Maintenance Property API')
      .setDescription(
        'Protected operations require a current local Identity access snapshot. Client roles are tenant-scoped and resident reads are unit-scoped.',
      )
      .setVersion('1.0.0')
      .addBearerAuth({ bearerFormat: 'JWT' }, 'accessToken')
      .build();
    const document = SwaggerModule.createDocument(app, config, {
      operationIdFactory: (controller, method) => `${controller}.${method}`,
    });
    documentAccess(document, controllerAccess(app, publicRouteKey, rolesKey));
    documentLayout(document, apiPrefix, buildTree);
    await mkdir('docs', { recursive: true });
    const file = 'docs/openapi.json';
    await writeFile(
      file,
      await format(JSON.stringify(document), { ...(await resolveConfig(file)), filepath: file }),
    );
    process.stdout.write(
      `Wrote docs/openapi.json with ${Object.keys(document.paths).length} paths\n`,
    );
  } finally {
    await app.close();
  }
}

await generate();
