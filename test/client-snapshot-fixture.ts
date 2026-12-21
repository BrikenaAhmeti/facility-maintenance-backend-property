import type { INestApplicationContext } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  ClientAccessSnapshot,
  ClientPlanSnapshot,
  PaidSite,
} from '../src/clients/client-snapshot-data';
import { ClientSnapshots } from '../src/clients/client-snapshots';
import { NodeWrites } from '../src/nodes/node-writes';
import { clientSnapshotSubscriptions } from '../src/property-event-consumer';
import type { EventEnvelope } from '../src/shared/event';

export const paidSite = (address: string, changes: Partial<PaidSite> = {}): PaidSite => ({
  ref: randomUUID(),
  name: address,
  city: 'Prishtina',
  address,
  scope: 'building_with_units',
  addOns: [],
  ...changes,
});

export const clientPlan = (
  orgId: string,
  sites: PaidSite[],
  changes: Partial<ClientPlanSnapshot> = {},
): ClientPlanSnapshot => ({
  orgId,
  membershipRevision: 1,
  mode: 'self',
  startsAt: null,
  endsAt: null,
  graceEndsAt: null,
  cancelAt: null,
  grantExpiresAt: null,
  subscriptionId: randomUUID(),
  segmentCode: 'building_with_units',
  limits: null,
  sites,
  ...changes,
});

export const clientMember = (userId: string, role = 'client_admin', unitIds: string[] = []) => ({
  userId,
  role,
  unitIds,
  active: true,
  status: 'active',
  skills: [],
});

export const clientAccess = (
  plan: ClientPlanSnapshot,
  members: ClientAccessSnapshot['members'],
  active = true,
) => {
  const {
    orgId,
    mode,
    membershipRevision,
    startsAt,
    endsAt,
    cancelAt,
    graceEndsAt,
    grantExpiresAt,
  } = plan;
  return {
    orgId,
    mode,
    membershipRevision,
    startsAt,
    endsAt,
    cancelAt,
    graceEndsAt,
    grantExpiresAt,
    active,
    members,
    manualHold: !active,
    billingSuspendedAt: null,
    paidThrough: null,
  };
};

export const identityEnvelope = (type: string, data: unknown): EventEnvelope => ({
  eventId: randomUUID(),
  version: 1,
  occurredAt: new Date().toISOString(),
  producer: 'identity',
  type,
  data,
});

export const deliverSnapshot = async (app: INestApplicationContext, event: EventEnvelope) => {
  const subscription = clientSnapshotSubscriptions(
    app.get(NodeWrites),
    app.get(ClientSnapshots),
  ).find(({ type, version }) => type === event.type && version === event.version);
  if (!subscription) throw new Error('Missing snapshot subscription');
  await subscription.handle(event);
};

export const syncPlatform = (
  app: INestApplicationContext,
  userId: string,
  role: 'platform_admin' | 'dispatcher' | 'our_technician',
  membershipRevision = 1,
  active = true,
) =>
  deliverSnapshot(
    app,
    identityEnvelope('PlatformTeamMemberSnapshot', {
      userId,
      role,
      orgId: null,
      membershipRevision,
      active,
    }),
  );

export const syncClient = async (
  app: INestApplicationContext,
  plan: ClientPlanSnapshot,
  members: ClientAccessSnapshot['members'],
) => {
  await deliverSnapshot(app, identityEnvelope('ClientAccessSnapshot', clientAccess(plan, members)));
  await deliverSnapshot(app, identityEnvelope('ClientPlanSnapshot', plan));
};
