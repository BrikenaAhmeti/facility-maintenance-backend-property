import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { ClientSnapshots, requireMember } from '../clients/client-snapshots';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { readNodeScope } from './node-access';
import { NodeModel } from './node-model';
import {
  findNodeDetail,
  NodeTrees,
  visibleTree,
  type NodeDetail,
  type TreeNode,
} from './node-tree';

export class ListNodesQuery extends Query<TreeNode[]> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly clientId?: string,
  ) {
    super();
  }
}

@QueryHandler(ListNodesQuery)
export class ListNodesHandler implements IQueryHandler<ListNodesQuery> {
  constructor(
    private readonly trees: NodeTrees,
    private readonly snapshots: ClientSnapshots,
  ) {}

  async execute({ user, clientId: requested }: ListNodesQuery) {
    const { clientId, isPlatform } = readNodeScope(user, requested);
    if (!clientId) throw new BadRequestException('clientId is required');
    const unitIds = isPlatform ? undefined : await memberUnits(this.snapshots, clientId, user);
    return visibleTree(await this.trees.read(clientId), unitIds);
  }
}

export class GetNodeQuery extends Query<NodeDetail> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly fresh = false,
  ) {
    super();
  }
}

@QueryHandler(GetNodeQuery)
export class GetNodeHandler implements IQueryHandler<GetNodeQuery> {
  constructor(
    private readonly model: NodeModel,
    private readonly trees: NodeTrees,
    private readonly snapshots: ClientSnapshots,
  ) {}

  async execute({ user, id, fresh }: GetNodeQuery) {
    const { clientId, isPlatform } = readNodeScope(user);
    let owner = clientId;
    if (!owner) {
      const nodes = await this.model.get();
      owner = (await nodes.findById(id).select('clientId').lean())?.clientId;
    }
    if (!owner) throw new NotFoundException('Layout node not found');

    const unitIds = isPlatform ? undefined : await memberUnits(this.snapshots, owner, user);
    const tree = visibleTree(await this.trees.read(owner, fresh), unitIds);
    const detail = findNodeDetail(tree, id.toLowerCase());
    if (!detail) throw new NotFoundException('Layout node not found');
    return detail;
  }
}

const memberUnits = async (
  snapshots: ClientSnapshots,
  clientId: string,
  user: AuthenticatedUser,
) => {
  const state = await snapshots.read(clientId);
  const member = requireMember(state?.access, user);
  if (member.role === 'client_user') return new Set(member.unitIds.map((id) => id.toLowerCase()));
};
