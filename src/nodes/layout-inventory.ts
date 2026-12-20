import { ConflictException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Types } from 'mongoose';
import { registeredAcItemTypeId } from '../catalog/catalog-models';
import { sharedOnly, type ClientPlanSnapshot } from '../clients/client-snapshot-data';
import { ClientSnapshots } from '../clients/client-snapshots';
import { identifiedItems, ItemModel } from '../items/item-model';
import { nodeLocation, siteMap } from './node-location';
import { NodeModel, nodeRecord, type NodeDocument } from './node-model';
import { paidSiteRequired } from './node-site';

type Counts = {
  activeSites: number;
  activeNodes: number;
  registeredAcUnits: number;
  coveredUnits: number;
};
type Usage = Counts & { clientId: string; sites: (Counts & { siteRef: string; city: string })[] };

const emptyCounts = (): Counts => ({
  activeSites: 0,
  activeNodes: 0,
  registeredAcUnits: 0,
  coveredUnits: 0,
});

const checkLimit = (
  limit: number | null | undefined,
  current: number,
  next: number,
  code: string,
  message: string,
) => {
  if (limit != null && next > limit && next > current) {
    throw new ConflictException({ code, message, details: { limit } });
  }
};

export class LayoutState {
  readonly records;
  readonly sites;

  constructor(
    readonly clientId: string,
    readonly plan: ClientPlanSnapshot | undefined,
    readonly rows: readonly NodeDocument[],
    private readonly airConditioners: ReadonlyMap<string, number>,
  ) {
    this.records = new Map(rows.map((node) => [node._id.toHexString(), nodeRecord(node)]));
    this.sites = siteMap(plan);
  }

  location(id: string) {
    const node = this.records.get(id);
    if (!node) throw new Error('Layout node is missing from the client layout');
    return nodeLocation(node, this.records, this.plan, this.sites);
  }

  withNode(node: NodeDocument) {
    const rows = this.rows
      .filter(({ _id }) => !_id.equals(node._id))
      .map((row) => {
        const branch = row.ancestors.findIndex((id) => id.equals(node._id));
        if (branch < 0) return row;
        return {
          ...row,
          ancestors: [...node.ancestors, node._id, ...row.ancestors.slice(branch + 1)],
        };
      });
    return new LayoutState(this.clientId, this.plan, [...rows, node], this.airConditioners);
  }

  withAirConditioners(nodeId: string, quantity: number) {
    const airConditioners = new Map(this.airConditioners);
    airConditioners.set(nodeId, (airConditioners.get(nodeId) ?? 0) + quantity);
    return new LayoutState(this.clientId, this.plan, this.rows, airConditioners);
  }

  usage(): Usage {
    const total = emptyCounts();
    const bySite = new Map(
      [...this.sites.values()].map(({ ref, city }) => [
        ref,
        { siteRef: ref, city, ...emptyCounts() },
      ]),
    );
    const coveredUnits = new Map<string, string>();
    for (const node of this.records.values()) {
      if (node.archivedAt) continue;
      const { archivedAt, effectiveCovered, unitId, siteRef } = this.location(node.id);
      if (archivedAt) continue;
      const site = siteRef ? bySite.get(siteRef) : undefined;
      const registeredAcUnits = this.airConditioners.get(node.id) ?? 0;
      total.activeNodes++;
      total.registeredAcUnits += registeredAcUnits;
      if (site) {
        site.activeNodes++;
        site.registeredAcUnits += registeredAcUnits;
        if (!node.parentId) {
          site.activeSites++;
          total.activeSites++;
        }
        if (effectiveCovered && unitId) coveredUnits.set(unitId, site.siteRef);
      }
    }
    for (const siteRef of coveredUnits.values()) {
      const site = bySite.get(siteRef);
      if (site) site.coveredUnits++;
    }
    return {
      ...total,
      coveredUnits: coveredUnits.size,
      clientId: this.clientId,
      sites: [...bySite.values()],
    };
  }

  assertPlacement(nodeId: string, explicitCoverage = false) {
    const { siteRef, unitId } = this.location(nodeId);
    const site = siteRef ? this.sites.get(siteRef) : undefined;
    if (!site) throw paidSiteRequired();
    if (explicitCoverage && unitId && sharedOnly(this.plan, site)) {
      throw new UnprocessableEntityException({
        code: 'NODE_SHARED_ONLY',
        message: 'This plan only covers common areas at this site',
      });
    }
  }

  assertLimits(next: LayoutState) {
    const current = this.usage();
    const usage = next.usage();
    const limits = this.plan?.limits;
    checkLimit(
      limits?.maxNodes,
      current.activeNodes,
      usage.activeNodes,
      'NODE_LIMIT_REACHED',
      'The client node limit has been reached',
    );
    for (const [index, siteUsage] of usage.sites.entries()) {
      const previous = current.sites[index];
      const site = this.sites.get(siteUsage.siteRef);
      if (!site) continue;
      checkLimit(
        limits?.maxNodesPerSite,
        previous.activeNodes,
        siteUsage.activeNodes,
        'NODE_SITE_LIMIT_REACHED',
        'The site node limit has been reached',
      );
      checkLimit(
        site.coveredUnitCount,
        previous.coveredUnits,
        siteUsage.coveredUnits,
        'NODE_COVERED_UNIT_LIMIT_REACHED',
        'The site covered-unit limit has been reached',
      );
      const includedAc =
        limits?.registeredAcUnitsPerSite ?? (this.plan?.mode === 'managed' ? 0 : null);
      const extraAc = site.addOns.reduce(
        (count, addOn) => count + (addOn.code === 'extra_ac' ? addOn.quantity : 0),
        0,
      );
      checkLimit(
        includedAc === null ? null : includedAc + extraAc,
        previous.registeredAcUnits,
        siteUsage.registeredAcUnits,
        'ITEM_AC_LIMIT_REACHED',
        'The site registered AC limit has been reached',
      );
    }
  }
}

@Injectable()
export class LayoutInventory {
  constructor(
    private readonly nodes: NodeModel,
    private readonly items: ItemModel,
    private readonly snapshots: ClientSnapshots,
  ) {}

  async read(clientId: string) {
    const [nodes, items, state] = await Promise.all([
      this.nodes.get(),
      this.items.get(),
      this.snapshots.read(clientId),
    ]);
    const [rows, acCounts] = await Promise.all([
      nodes.find({ clientId }).sort({ _id: 1 }).lean(),
      items.aggregate<{ _id: Types.ObjectId; count: number }>([
        {
          $match: {
            ...identifiedItems,
            clientId,
            archivedAt: null,
            itemTypeId: new Types.ObjectId(registeredAcItemTypeId),
          },
        },
        { $group: { _id: '$nodeId', count: { $sum: 1 } } },
      ]),
    ]);
    return new LayoutState(
      clientId,
      state?.plan,
      rows,
      new Map(acCounts.map(({ _id, count }) => [_id.toHexString(), count])),
    );
  }
}

export const layoutUsageEvent = (layout: LayoutState) => ({
  type: 'LayoutUsageSnapshot',
  version: 1,
  data: layout.usage(),
});
