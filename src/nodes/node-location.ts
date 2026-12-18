import type { Model } from 'mongoose';
import { nodeRecord, type LayoutNode, type NodeDocument, type NodeRecord } from './node-model';
import type { NodeDetail } from './node-tree';

export const nodeLocation = (node: NodeRecord, records: ReadonlyMap<string, NodeRecord>) => {
  const path: NodeDetail['path'] = [];
  let effectiveCovered = false;
  let unitId: string | null = null;
  let archivedAt: string | null = null;
  for (const id of [...node.ancestors, node.id]) {
    const entry = records.get(id);
    if (!entry) throw new Error('Incomplete layout path');
    path.push({ id, name: entry.name, type: entry.type });
    effectiveCovered = entry.covered ?? effectiveCovered;
    if (entry.isUnit) unitId = id;
    archivedAt = entry.archivedAt ?? archivedAt;
  }
  return { path, effectiveCovered, unitId, archivedAt };
};

export const readNodeLocation = async (nodes: Model<LayoutNode>, node: NodeDocument) => {
  const parents = await nodes
    .find({ clientId: node.clientId, _id: { $in: node.ancestors } })
    .lean();
  const record = nodeRecord(node);
  const records = new Map([record, ...parents.map(nodeRecord)].map((entry) => [entry.id, entry]));
  return nodeLocation(record, records);
};
