import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { isDeepStrictEqual } from 'node:util';
import { Database } from '../database/database';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import {
  clientRoles,
  platformRoles,
  type ClientAccessSnapshot,
  type ClientPlanSnapshot,
  type PlatformAccessSnapshot,
} from './client-snapshot-data';

export type PlanChange = { eventId: string; occurredAt: Date };

type ClientSnapshotRecord = {
  _id: string;
  access?: ClientAccessSnapshot;
  platformAccess?: PlatformAccessSnapshot;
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

const checkedRevision = Symbol('checked-access-revision');
type AccessUser = AuthenticatedUser & { [checkedRevision]?: number };

export const accessRevision = (user: AccessUser) => user[checkedRevision];

const staleAccess = () =>
  new UnauthorizedException({
    code: 'CLIENT_ACCESS_STALE',
    message: 'Request a new access token for the current membership',
  });

function checkRevision(user: AccessUser, revision: number) {
  if (
    [user.membershipRevision, accessRevision(user)].some(
      (value) => value !== undefined && value !== revision,
    )
  ) {
    throw staleAccess();
  }
}

function assignedUnits(value: unknown) {
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === 'string')) return;
  return [...new Set(value.map((id) => id.toLowerCase()))].sort();
}

const layoutTerms = ({ subscriptionId, mode, segmentCode, sites, limits }: ClientPlanSnapshot) => ({
  subscriptionId,
  mode,
  segmentCode,
  sites,
  limits,
});

export const requireMember = (access: ClientAccessSnapshot | undefined, user: AccessUser) => {
  const member = access?.members.find(({ userId }) => userId === user.sub);
  if (!access?.active || access.orgId !== user.orgId || !inTerm(access) || !member?.active) {
    throw accessDenied();
  }
  checkRevision(user, access.membershipRevision);
  if (
    user.roles.length !== 1 ||
    user.roles[0] !== member.role ||
    (user.mode !== undefined && user.mode !== access.mode) ||
    (member.role === 'client_user' &&
      !isDeepStrictEqual(assignedUnits(user.unitIds), assignedUnits(member.unitIds)))
  )
    throw staleAccess();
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

  async authorize(user: AccessUser): Promise<AccessUser> {
    if (!isUUID(user.sub) || user.roles.length !== 1) throw accessDenied();
    const [role] = user.roles;
    if (platformRoles.some((candidate) => candidate === role)) {
      if (user.orgId != null) throw accessDenied();
      const access = (await this.read(`platform:${user.sub}`))?.platformAccess;
      if (!access?.active) throw accessDenied();
      checkRevision(user, access.membershipRevision);
      if (access.role !== role) throw staleAccess();
      return { ...user, orgId: null, mode: null, [checkedRevision]: access.membershipRevision };
    }
    if (
      !clientRoles.some((candidate) => candidate === role) ||
      typeof user.orgId !== 'string' ||
      !isUUID(user.orgId)
    )
      throw accessDenied();
    const access = (await this.read(user.orgId))?.access;
    if (!access) throw accessDenied();
    const member = requireMember(access, user);
    return {
      ...user,
      mode: access.mode,
      unitIds: member.unitIds,
      [checkedRevision]: access.membershipRevision,
    };
  }

  async saveAccess(access: ClientAccessSnapshot) {
    const snapshots = await this.collection();
    const { orgId, membershipRevision } = access;
    const current = await snapshots.findOneAndUpdate(
      { _id: orgId },
      [
        {
          $set: {
            access: {
              $cond: [
                { $lt: [{ $ifNull: ['$access.membershipRevision', -1] }, membershipRevision] },
                { $literal: access },
                '$access',
              ],
            },
          },
        },
      ],
      { upsert: true, projection: { 'access.membershipRevision': 1 }, returnDocument: 'before' },
    );
    return (current?.access?.membershipRevision ?? -1) <= membershipRevision;
  }

  async savePlatformAccess({ userId, role, active, membershipRevision }: PlatformAccessSnapshot) {
    const snapshots = await this.collection();
    await snapshots.updateOne(
      { _id: `platform:${userId}` },
      [
        {
          $set: {
            platformAccess: {
              $cond: [
                {
                  $lt: [
                    { $ifNull: ['$platformAccess.membershipRevision', -1] },
                    membershipRevision,
                  ],
                },
                { $literal: { userId, role, active, membershipRevision } },
                '$platformAccess',
              ],
            },
          },
        },
      ],
      { upsert: true },
    );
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
