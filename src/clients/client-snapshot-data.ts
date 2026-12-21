import { isISO8601, isUUID } from 'class-validator';
import { isRecord } from '../shared/event';

type ClientSnapshot = {
  orgId: string;
  membershipRevision: number;
  mode: 'managed' | 'self';
  startsAt: string | null;
  endsAt: string | null;
  graceEndsAt: string | null;
  cancelAt: string | null;
  grantExpiresAt: string | null;
};

type ClientMember = { userId: string; role: string; active: boolean; unitIds: string[] };

export const platformRoles = ['platform_admin', 'dispatcher', 'our_technician'] as const;
export const clientRoles = ['client_admin', 'client_user', 'client_technician'] as const;

export type PlatformAccessSnapshot = {
  userId: string;
  role: (typeof platformRoles)[number];
  active: boolean;
  membershipRevision: number;
};

export type ClientAccessSnapshot = ClientSnapshot & {
  active: boolean;
  members: ClientMember[];
};

type SiteAddOn = { code: string; quantity: number };

export type PaidSite = {
  ref: string;
  name: string;
  city: string;
  address: string;
  scope: 'home' | 'common_areas' | 'building_with_units' | 'business';
  coveredUnitCount?: number;
  addOns: SiteAddOn[];
};

export type ClientPlanSnapshot = ClientSnapshot & {
  subscriptionId: string | null;
  segmentCode: string | null;
  sites: PaidSite[];
  limits: {
    maxNodes: number | null;
    maxNodesPerSite: number | null;
    registeredAcUnitsPerSite: number | null;
  } | null;
};

const nonnegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isSnapshot = (data: unknown): data is ClientSnapshot & Record<string, unknown> =>
  isRecord(data) &&
  isUUID(data.orgId) &&
  nonnegative(data.membershipRevision) &&
  (data.mode === 'self' || data.mode === 'managed') &&
  [data.startsAt, data.endsAt, data.graceEndsAt, data.cancelAt, data.grantExpiresAt].every(
    (value) => value === null || isISO8601(value, { strict: true, strictSeparator: true }),
  );

const isMember = (member: unknown): member is ClientMember =>
  isRecord(member) &&
  isUUID(member.userId) &&
  nonempty(member.role) &&
  typeof member.active === 'boolean' &&
  Array.isArray(member.unitIds) &&
  member.unitIds.every(nonempty);

export const isAccessSnapshot = (data: unknown): data is ClientAccessSnapshot =>
  isSnapshot(data) &&
  typeof data.active === 'boolean' &&
  Array.isArray(data.members) &&
  data.members.every(isMember);

export const isPlatformAccessSnapshot = (data: unknown): data is PlatformAccessSnapshot =>
  isRecord(data) &&
  data.orgId === null &&
  isUUID(data.userId) &&
  platformRoles.some((role) => data.role === role) &&
  typeof data.active === 'boolean' &&
  nonnegative(data.membershipRevision);

const isAddOn = (addOn: unknown): addOn is SiteAddOn =>
  isRecord(addOn) && nonempty(addOn.code) && nonnegative(addOn.quantity);

const isSite = (site: unknown): site is PaidSite =>
  isRecord(site) &&
  isUUID(site.ref) &&
  nonempty(site.name) &&
  nonempty(site.city) &&
  nonempty(site.address) &&
  ['home', 'common_areas', 'building_with_units', 'business'].some(
    (scope) => scope === site.scope,
  ) &&
  (site.coveredUnitCount === undefined || nonnegative(site.coveredUnitCount)) &&
  Array.isArray(site.addOns) &&
  site.addOns.every(isAddOn);

const isLimits = (data: unknown): data is NonNullable<ClientPlanSnapshot['limits']> =>
  isRecord(data) &&
  [data.maxNodes, data.maxNodesPerSite, data.registeredAcUnitsPerSite].every(
    (value) => value === null || nonnegative(value),
  );

export const isPlanSnapshot = (data: unknown): data is ClientPlanSnapshot =>
  isSnapshot(data) &&
  (data.subscriptionId === null || isUUID(data.subscriptionId)) &&
  (data.segmentCode === null || nonempty(data.segmentCode)) &&
  (data.limits === null || isLimits(data.limits)) &&
  Array.isArray(data.sites) &&
  data.sites.every(isSite) &&
  new Set(data.sites.map(({ ref }) => ref)).size === data.sites.length;

export const sharedOnly = (plan: ClientPlanSnapshot | undefined, site: PaidSite) =>
  plan?.segmentCode === 'building_shared_only' || site.scope === 'common_areas';
