import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { PaidSite } from '../clients/client-snapshot-data';
import type { NodeDocument } from './node-model';

export type SiteInput = { siteRef?: string; city?: string };

const addressKey = (value: string) => value.trim().replace(/\s+/g, ' ').normalize().toLowerCase();

const matchesAddress = (site: PaidSite, address?: string | null, city?: string | null) =>
  (!address || addressKey(address) === addressKey(site.address)) &&
  (!city || addressKey(city) === addressKey(site.city));

export const paidSiteRequired = () =>
  new UnprocessableEntityException({
    code: 'NODE_PAID_SITE_REQUIRED',
    message: 'Select a paid site matching this location address',
  });

export const siteInUse = () =>
  new ConflictException({
    code: 'NODE_SITE_IN_USE',
    message: 'This paid site already has an active location',
  });

const siteAmbiguous = () =>
  new ConflictException({
    code: 'NODE_SITE_AMBIGUOUS',
    message: 'Select the paid site for this location',
  });

const rootNodes = (rows: readonly NodeDocument[]) =>
  rows.filter(({ parentId, archivedAt }) => !parentId && !archivedAt);

const boundSite = (site: PaidSite) => ({
  siteRef: site.ref,
  city: site.city,
  address: site.address,
  siteBinding: 'bound' as const,
});

export const clearedSite = { siteRef: null, city: null, siteBinding: null };

export const bindSite = (
  node: NodeDocument,
  input: SiteInput,
  rows: readonly NodeDocument[],
  sites: readonly PaidSite[],
) => {
  if (node.parentId) {
    if (input.siteRef || input.city) throw paidSiteRequired();
    return clearedSite;
  }

  const ref = input.siteRef ?? node.siteRef;
  const city = input.city ?? (input.siteRef ? undefined : node.city);
  const candidates = sites.filter(
    (site) => (!ref || site.ref === ref) && matchesAddress(site, node.address, city),
  );
  if (!candidates.length || (!ref && !node.address)) throw paidSiteRequired();
  if (
    candidates.length > 1 ||
    (!input.siteRef && !input.city && node.siteBinding === 'ambiguous')
  ) {
    throw siteAmbiguous();
  }

  const [site] = candidates;
  if (rootNodes(rows).some((root) => !root._id.equals(node._id) && root.siteRef === site.ref)) {
    throw siteInUse();
  }
  return boundSite(site);
};

export const backfillSites = (rows: readonly NodeDocument[], sites: readonly PaidSite[]) => {
  const siteByRef = new Map(sites.map((site) => [site.ref, site]));
  const occupied = new Set<string>();
  const matches = new Map<string, number>();
  const candidates = rootNodes(rows).map((node) => {
    const bound = node.siteRef ? siteByRef.get(node.siteRef) : undefined;
    if (bound) occupied.add(bound.ref);

    const available =
      !bound && node.address
        ? sites.filter((site) => matchesAddress(site, node.address, node.city))
        : [];
    for (const site of available) matches.set(site.ref, (matches.get(site.ref) ?? 0) + 1);
    return { node, bound, available };
  });

  return candidates.flatMap(({ node, bound, available }) => {
    const [site] = available;
    const clearMatch =
      available.length === 1 && matches.get(site.ref) === 1 && !occupied.has(site.ref)
        ? site
        : undefined;
    const match = bound ?? clearMatch;
    const fields = match
      ? boundSite(match)
      : {
          siteRef: null,
          siteBinding: available.length ? ('ambiguous' as const) : ('unmatched' as const),
        };
    if (
      node.siteRef === fields.siteRef &&
      node.siteBinding === fields.siteBinding &&
      (!match || (node.city === match.city && node.address === match.address))
    ) {
      return [];
    }
    return [{ node, fields }];
  });
};
