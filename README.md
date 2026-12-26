# Facility Maintenance Property

Property owns the layout tree, paid locations, coverage, catalog, assets and QR reads.
It stores property data in MongoDB and caches scoped reads in Redis.

## Local development

Use Node 26.13.1 and run `npm ci`. Copy `.env.example` to `.env`. Set the local
MongoDB, Redis, RabbitMQ and JWT public key values. Use the
[parent stack](https://github.com/BrikenaAhmeti/facility-maintenance-backend) to start
those dependencies alongside Identity and Maintenance.

```sh
npm run seed
npm run start
```

Health is at `http://localhost:3002/health`. After the consumers are ready, replay
Identity for memberships and plans, replay Property for layouts and usage, and replay
Maintenance for ticket protection.

Run `npm run lint`, `npm run typecheck`, `npm test` and `npm run build` before sharing
changes. Run `E2E_USE_SERVICES=true npm run test:e2e` against disposable services.
See the [demo](docs/demo.md) and [presentation notes](docs/presentation.md).

## Work-order protection

Property consumes `WorkOrderProtectionChanged` v1 from Maintenance. It keeps the latest revision
per ticket in MongoDB, including confirmed or cancelled tickets whose protection has cleared.
Both node archive endpoints return `409 NODE_HAS_OPEN_WORK_ORDERS` when the node or one of its
current descendants has a protected ticket for the same client. Moving a node changes which
ancestors are protected. A ticket marked done stays protected until Maintenance confirms or
cancels it.

## Initial rebuild

Archive writes return `503 WORK_ORDER_PROTECTION_REBUILDING` until the rebuild is marked complete.
To rebuild an existing projection, first run `npm run work-orders:protection -- begin` in Property.

1. Start Property and verify that its `events.property` queue is bound to
   `WorkOrderProtectionChanged` on the `events` exchange.
2. Run `npm run events:replay` in Maintenance against the matching environment. Wait for the
   replay to succeed and for Property to apply the deliveries. Check the queue for ready,
   unacknowledged, and delayed messages, and resolve any failed protection deliveries in the
   dead-letter queue.
3. Run `npm run work-orders:protection -- complete` in Property using the same `MONGO_URL` as its
   running instances. This records readiness in MongoDB and also covers a replay with zero tickets.

In the built image, run `node dist/work-orders/protection-readiness.js begin` or
`node dist/work-orders/protection-readiness.js complete`.

## Event delay

Maintenance commits ticket changes to its outbox before RabbitMQ delivers them to Property.
The archive check uses the latest revision Property has applied. During a delivery delay, a
new ticket can be missing from the check and a recently cleared ticket can still block archival.
Allow pending deliveries to drain after a broker or consumer outage before relying on an
archive decision.

## Paid locations

Property consumes `ClientAccessSnapshot`, `ClientPlanSnapshot`, and `PlatformTeamMemberSnapshot`
v1 from Identity. Run `npm run events:replay` in Identity once Property has bound these events to
initialize access for existing clients and platform staff. Protected routes require an active
local access snapshot. A bearer token with an older revision or different role, mode, or resident
unit assignments must be refreshed. Paid-site writes require matching access and plan revisions.

Client membership changes invalidate that client's layout cache and change the key used to read
its catalog. Access checks use the latest revision Property has applied. An account or unit
revocation takes effect in Property when its Identity event is applied.

Property binds a legacy root when its normalized address and any recorded city identify one
unclaimed paid site. The tree flags other roots as `ambiguous` or `unmatched`. Use
`PATCH /nodes/:id` with the matching `siteRef` to resolve a root. Include an updated address if
the saved address needs correction. New top-level nodes also accept a `siteRef` directly.

`ItemSnapshot`, `NodeSnapshot`, and `LayoutUsageSnapshot` v1 carry the current layout and usage.
Run `npm run events:replay` in Property to republish them, including nodes with no items.

## Audit and OpenAPI

Property queues `AuditRecorded` v1 for catalog, layout, coverage, asset, and QR actions and denied
attempts. The audit contains IDs, action, outcome, time, correlation ID, and changed field names.
It excludes QR values, addresses, and request field values.

Run `npm ci` and `npm run docs:openapi` locally to regenerate [the OpenAPI document](docs/openapi.json)
from the controllers and DTOs. The command needs no running services.
