import { Injectable } from '@nestjs/common';
import { invalidateCache, readCached } from '../database/revision-cache';
import { RedisClient } from '../shared/redis-client';
import { NodeModel, nodeRecord, type NodeRecord } from './node-model';

export type TreeNode = NodeRecord & { effectiveCovered: boolean; children: TreeNode[] };
export type NodeDetail = Omit<TreeNode, 'children'> & {
  path: Pick<NodeRecord, 'id' | 'name' | 'type'>[];
};

const treeNamespace = (clientId: string) => 'property:nodes:' + encodeURIComponent(clientId);

const buildTree = (records: NodeRecord[]): TreeNode[] => {
  const childrenByParent = new Map<string | null, NodeRecord[]>();
  for (const record of records) {
    const siblings = childrenByParent.get(record.parentId);
    if (siblings) siblings.push(record);
    else childrenByParent.set(record.parentId, [record]);
  }

  const childrenOf = (
    parentId: string | null,
    inherited: boolean,
    ancestors: string[],
  ): TreeNode[] =>
    (childrenByParent.get(parentId) ?? []).map((record) => {
      const effectiveCovered = record.covered ?? inherited;
      return {
        ...record,
        ancestors,
        effectiveCovered,
        children: childrenOf(record.id, effectiveCovered, [...ancestors, record.id]),
      };
    });

  return childrenOf(null, false, []);
};

export const visibleTree = (nodes: TreeNode[], units?: ReadonlySet<string>): TreeNode[] => {
  if (!units) return nodes;
  return nodes
    .filter((node) => !node.isUnit || units.has(node.id))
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
  ) {}

  read(clientId: string) {
    return readCached(this.redis, treeNamespace(clientId), ['tree'], async () => {
      const nodes = await this.model.get();
      const rows = await nodes
        .find({ clientId, archivedAt: null })
        .sort({ name: 1, _id: 1 })
        .lean();
      return buildTree(rows.map(nodeRecord));
    });
  }

  invalidate(clientId: string) {
    return invalidateCache(this.redis, treeNamespace(clientId));
  }
}
