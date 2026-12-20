import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { Database } from '../database/database';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import type { ClientAccessSnapshot, ClientPlanSnapshot } from './client-snapshot-data';

export type PlanChange = { eventId: string; occurredAt: Date };

type ClientSnapshotRecord = {
  _id: string;
  access?: ClientAccessSnapshot;
  plan?: ClientPlanSnapshot;
  layoutRevision?: number;
  pendingPlan?: PlanChange;
};

type ClientState = Pick<ClientSnapshotRecord, 'access' | 'plan'>;

const inTerm = (snapshot: ClientAccessSnapshot | ClientPlanSnapshot) => {
  const now = Date.now();
  const end =
    snapshot.cancelAt ?? snapshot.graceEndsAt ?? snapshot.endsAt ?? snapshot.grantExpiresAt;
  return (
    (!snapshot.startsAt || Date.parse(snapshot.startsAt) <= now) && (!end || now < Date.parse(end))
  );
};

const accessDenied = () =>
  new ForbiddenException({
    code: 'CLIENT_ACCESS_DENIED',
    message: 'Active client membership is required',
  });

const layoutTerms = ({ subscriptionId, mode, segmentCode, sites, limits }: ClientPlanSnapshot) => ({
  subscriptionId,
  mode,
  segmentCode,
  sites,
  limits,
});

export const requireMember = (
  access: ClientAccessSnapshot | undefined,
  user: AuthenticatedUser,
) => {
  const member = access?.members.find(({ userId }) => userId === user.sub);
  if (!access?.active || !inTerm(access) || !member?.active || !user.roles.includes(member.role)) {
    throw accessDenied();
  }
  return member;
};

export const requirePaidPlan = ({ access, plan }: ClientState) => {
  if (access && (!access.active || !inTerm(access))) throw accessDenied();
  if (
    !plan ||
    !access ||
    plan.membershipRevision !== access.membershipRevision ||
    plan.mode !== access.mode
  ) {
    throw new ServiceUnavailableException({
      code: 'CLIENT_PLAN_UNAVAILABLE',
      message: 'The current client plan is still syncing',
    });
  }
  if (!plan.subscriptionId || !inTerm(plan)) {
    throw new ForbiddenException({
      code: 'CLIENT_PLAN_REQUIRED',
      message: 'An active paid plan is required',
    });
  }
  return plan;
};

@Injectable()
export class ClientSnapshots {
  constructor(private readonly database: Database) {}

  private async collection() {
    const connection = await this.database.connect();
    return connection.getClient().db().collection<ClientSnapshotRecord>('client_snapshots');
  }

  async read(clientId: string) {
    const snapshots = await this.collection();
    return snapshots.findOne({ _id: clientId });
  }

  async saveAccess(access: ClientAccessSnapshot) {
    const snapshots = await this.collection();
    const { orgId, membershipRevision } = access;
    const current = await snapshots.findOne(
      { _id: orgId },
      { projection: { 'access.membershipRevision': 1 } },
    );
    if ((current?.access?.membershipRevision ?? -1) >= membershipRevision) return;
    await snapshots.updateOne({ _id: orgId }, { $set: { access } }, { upsert: true });
  }

  async savePlan(plan: ClientPlanSnapshot, pendingPlan: PlanChange) {
    const snapshots = await this.collection();
    const { orgId, membershipRevision } = plan;
    const previous = (await snapshots.findOne({ _id: orgId }, { projection: { plan: 1 } }))?.plan;
    if ((previous?.membershipRevision ?? -1) >= membershipRevision) return;
    const changed = !previous || !isDeepStrictEqual(layoutTerms(previous), layoutTerms(plan));
    await snapshots.updateOne(
      { _id: orgId },
      { $set: { plan, ...(changed && { pendingPlan, layoutRevision: membershipRevision }) } },
      { upsert: true },
    );
  }

  async finishPlan(clientId: string, eventId: string) {
    const snapshots = await this.collection();
    await snapshots.updateOne(
      { _id: clientId, 'pendingPlan.eventId': eventId },
      { $unset: { pendingPlan: '' } },
    );
  }

  async pendingClients() {
    const snapshots = await this.collection();
    const entries = await snapshots
      .find({ pendingPlan: { $exists: true } })
      .project<{ _id: string }>({ _id: 1 })
      .limit(20)
      .toArray();
    return entries.map(({ _id }) => _id);
  }

  async planClients() {
    const snapshots = await this.collection();
    return snapshots.distinct('_id', { plan: { $exists: true } });
  }
}
