import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import type { Model } from 'mongoose';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { writeNodeScope } from './node-access';
import type { CreateNodeDto, UpdateNodeDto } from './node-dto';
import { nodeRecord, type LayoutNode, type NodeRecord } from './node-model';
import { NodeTrees } from './node-tree';
import { NodeWrites, nodeWriteError } from './node-writes';

const addressRequired = () =>
  new BadRequestException({
    code: 'NODE_ADDRESS_REQUIRED',
    message: 'An address is required for a top-level node',
  });

const findParent = async (
  nodes: Model<LayoutNode>,
  clientId: string,
  parentId?: string | null,
  movingId?: string,
) => {
  if (!parentId) return null;
  const parent = await nodes.findOne({ _id: parentId, clientId }).lean();
  if (!parent) throw new NotFoundException('Parent node not found');
  if (
    movingId &&
    (parent._id.equals(movingId) || parent.ancestors.some((id) => id.equals(movingId)))
  ) {
    throw new UnprocessableEntityException({
      code: 'NODE_MOVE_CYCLE',
      message: 'A node cannot be moved into its own subtree',
    });
  }
  if (
    parent.archivedAt ||
    (await nodes.exists({ _id: { $in: parent.ancestors }, clientId, archivedAt: { $ne: null } }))
  ) {
    throw new NotFoundException('Parent node not found');
  }
  return parent;
};

export class CreateNodeCommand extends Command<NodeRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly input: CreateNodeDto,
  ) {
    super();
  }
}

@CommandHandler(CreateNodeCommand)
export class CreateNodeHandler implements ICommandHandler<CreateNodeCommand> {
  constructor(
    private readonly writes: NodeWrites,
    private readonly trees: NodeTrees,
  ) {}

  async execute({ user, input }: CreateNodeCommand) {
    const clientId = writeNodeScope(user, input.clientId);
    if (!clientId) throw new BadRequestException('clientId is required');
    const { name, type, address, parentId, isUnit, covered } = input;
    if (!parentId && !address) throw addressRequired();

    return this.writes.forClient(clientId, async (nodes) => {
      const parent = await findParent(nodes, clientId, parentId);
      const created = await nodes
        .create({
          clientId,
          parentId: parent?._id ?? null,
          ancestors: parent ? [...parent.ancestors, parent._id] : [],
          type,
          name,
          address: address ?? null,
          isUnit: type === 'unit' || isUnit === true,
          covered: covered ?? null,
          archivedAt: null,
        })
        .catch(nodeWriteError);
      await this.trees.invalidate(clientId);
      return nodeRecord(created);
    });
  }
}

export class UpdateNodeCommand extends Command<NodeRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly changes: UpdateNodeDto,
  ) {
    super();
  }
}

@CommandHandler(UpdateNodeCommand)
export class UpdateNodeHandler implements ICommandHandler<UpdateNodeCommand> {
  constructor(private readonly writes: NodeWrites) {}

  async execute({ user, id, changes }: UpdateNodeCommand) {
    const { name, type, address, isUnit, covered, archivedAt } = changes;
    const archiveDate = archivedAt == null ? archivedAt : new Date(archivedAt);
    if (archiveDate && Number.isNaN(archiveDate.getTime())) {
      throw new BadRequestException('Invalid archive timestamp');
    }
    return this.writes.forNode(user, id, (nodes, node) => {
      if (!node.parentId && address === null) throw addressRequired();
      const unit = isUnit ?? (type === 'unit' && type !== node.type ? true : node.isUnit);
      return this.writes.update(nodes, node, {
        name: name === node.name ? undefined : name,
        type: type === node.type ? undefined : type,
        address: address === node.address ? undefined : address,
        isUnit: unit === node.isUnit ? undefined : unit,
        covered: covered === node.covered ? undefined : covered,
        archivedAt: archiveDate?.getTime() === node.archivedAt?.getTime() ? undefined : archiveDate,
      });
    });
  }
}

export class MoveNodeCommand extends Command<NodeRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly parentId: string | null,
  ) {
    super();
  }
}

@CommandHandler(MoveNodeCommand)
export class MoveNodeHandler implements ICommandHandler<MoveNodeCommand> {
  constructor(private readonly writes: NodeWrites) {}

  execute({ user, id, parentId }: MoveNodeCommand) {
    return this.writes.forNode(user, id, async (nodes, node) => {
      const parent = await findParent(nodes, node.clientId, parentId, id);
      if (!parent && !node.address) throw addressRequired();
      if ((node.parentId?.toHexString() ?? null) === (parent?._id.toHexString() ?? null)) {
        return nodeRecord(node);
      }
      if (
        node.archivedAt ||
        (await nodes.exists({
          _id: { $in: node.ancestors },
          clientId: node.clientId,
          archivedAt: { $ne: null },
        }))
      ) {
        throw new NotFoundException('Layout node not found');
      }
      return this.writes.update(
        nodes,
        node,
        {
          parentId: parent?._id ?? null,
          ancestors: parent ? [...parent.ancestors, parent._id] : [],
        },
        'move',
      );
    });
  }
}

export class ArchiveNodeCommand extends Command<void> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
  ) {
    super();
  }
}

@CommandHandler(ArchiveNodeCommand)
export class ArchiveNodeHandler implements ICommandHandler<ArchiveNodeCommand> {
  constructor(private readonly writes: NodeWrites) {}

  async execute({ user, id }: ArchiveNodeCommand) {
    await this.writes.forNode(user, id, async (nodes, node) => {
      if (
        node.archivedAt &&
        !(await nodes.exists({ clientId: node.clientId, ancestors: node._id, archivedAt: null }))
      ) {
        return;
      }
      await this.writes.update(
        nodes,
        node,
        { archivedAt: node.archivedAt ?? new Date() },
        'archive',
      );
    });
  }
}
