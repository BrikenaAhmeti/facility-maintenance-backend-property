import {
  sharedOnly,
  type ClientPlanSnapshot,
  type PaidSite,
} from '../clients/client-snapshot-data';
import type { NodeRecord } from './node-model';

export const nodeLocation = (
  node: NodeRecord,
  records: ReadonlyMap<string, NodeRecord>,
  plan: ClientPlanSnapshot | undefined,
  sites: ReadonlyMap<string, PaidSite>,
) => {
  const root = records.get(node.ancestors[0] ?? node.id);
  const site = root?.siteRef ? sites.get(root.siteRef) : undefined;
  const commonAreasOnly = site ? sharedOnly(plan, site) : false;
  const path: Pick<NodeRecord, 'id' | 'name' | 'type'>[] = [];
  let effectiveCovered = false;
  let unitId: string | null = null;
  let archivedAt: string | null = null;
  for (const id of [...node.ancestors, node.id]) {
    const entry = records.get(id);
    if (!entry) throw new Error('Incomplete layout path');
    path.push({ id, name: entry.name, type: entry.type });
    effectiveCovered = entry.covered ?? effectiveCovered;
    if (entry.isUnit || (commonAreasOnly && entry.type === 'unit')) unitId = id;
    archivedAt = entry.archivedAt ?? archivedAt;
  }
  return {
    path,
    effectiveCovered: !!site && effectiveCovered && !(commonAreasOnly && unitId),
    unitId,
    archivedAt,
    siteRef: site?.ref ?? null,
    city: site?.city ?? root?.city ?? null,
  };
};

export type NodeLocation = ReturnType<typeof nodeLocation>;

export const siteMap = (plan: ClientPlanSnapshot | undefined) =>
  new Map((plan?.sites ?? []).map((site) => [site.ref, site]));
