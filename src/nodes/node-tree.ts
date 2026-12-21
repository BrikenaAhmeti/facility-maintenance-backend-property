import { Injectable } from '@nestjs/common';
import type { ClientPlanSnapshot } from '../clients/client-snapshot-data';
import { ClientSnapshots } from '../clients/client-snapshots';
import { invalidateCache, readCached } from '../database/revision-cache';
import { RedisClient } from '../shared/redis-client';
import { nodeLocation, siteMap } from './node-location';
import { NodeModel, nodeRecord, type NodeRecord } from './node-model';

export type TreeNode = NodeRecord & {
  effectiveCovered: boolean;
  unitId: string | null;
  children: TreeNode[];
};
export type NodeDetail = Omit<TreeNode, 'children'> & {
  path: Pick<NodeRecord, 'id' | 'name' | 'type'>[];
};

const treeNamespace = (clientId: string) => 'property:nodes:' + encodeURIComponent(clientId);

export const buildTree = (records: NodeRecord[], plan?: ClientPlanSnapshot): TreeNode[] => {
  const byId = new Map(records.map((record) => [record.id, record]));
  const sites = siteMap(plan);
  const childrenByParent = new Map<string | null, NodeRecord[]>();
  for (const record of records) {
    const siblings = childrenByParent.get(record.parentId);
    if (siblings) siblings.push(record);
    else childrenByParent.set(record.parentId, [record]);
  }

  const childrenOf = (parentId: string | null, ancestors: string[]): TreeNode[] =>
    (childrenByParent.get(parentId) ?? []).map((record) => {
      const node = { ...record, ancestors };
      const { effectiveCovered, unitId, siteRef, city } = nodeLocation(node, byId, plan, sites);
      return {
        ...node,
        effectiveCovered,
        siteRef,
        city,
        unitId,
        children: childrenOf(record.id, [...ancestors, record.id]),
      };
    });

  return childrenOf(null, []);
};

export const visibleTree = (nodes: TreeNode[], units?: ReadonlySet<string>): TreeNode[] => {
  if (!units) return nodes;
  return nodes
    .filter((node) => node.unitId !== node.id || units.has(node.id))
    .map((node) => ({ ...node, children: visibleTree(node.children, units) }));
};

export const findNodeDetail = (nodes: TreeNode[], id: string): NodeDetail | undefined => {
  for (const { children, ...node } of nodes) {
    const entry = { id: node.id, name: node.name, type: node.type };
    if (node.id === id) return { ...node, path: [entry] };
    const detail = findNodeDetail(children, id);
    if (detail) return { ...detail, path: [entry, ...detail.path] };
  }
};

@Injectable()
export class NodeTrees {
  constructor(
    private readonly model: NodeModel,
    private readonly redis: RedisClient,
    private readonly snapshots: ClientSnapshots,
  ) {}

  async read(clientId: string, fresh = false) {
    const state = await this.snapshots.read(clientId);
    const loadTree = async () => {
      const nodes = await this.model.get();
      const rows = await nodes
        .find({ clientId, archivedAt: null })
        .sort({ name: 1, _id: 1 })
        .lean();
      return buildTree(rows.map(nodeRecord), state?.plan);
    };
    if (fresh || state?.pendingPlan) return loadTree();
    return readCached(
      this.redis,
      treeNamespace(clientId),
      [
        'tree-v3',
        state?.layoutRevision?.toString() ?? null,
        state?.access?.membershipRevision.toString() ?? null,
      ],
      loadTree,
    );
  }

  invalidate(clientId: string) {
    return invalidateCache(this.redis, treeNamespace(clientId));
  }
}
