# Property work-order protection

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
