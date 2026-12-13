import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { mongo } from 'mongoose';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { writeNodeScope } from './node-access';
import type { CreateNodeDto, UpdateNodeDto } from './node-dto';
import { NodeModel, nodeRecord, type NodeRecord } from './node-model';
import { NodeTrees } from './node-tree';

const nodeWriteError = (error: unknown): never => {
  if (error instanceof mongo.MongoServerError && error.code === 11000) {
    throw new ConflictException({
      code: 'NODE_NAME_IN_USE',
      message: 'A node with this name already exists under the same parent',
    });
  }
  throw error;
};

const addressRequired = () =>
  new BadRequestException({
    code: 'NODE_ADDRESS_REQUIRED',
    message: 'An address is required for a top-level node',
  });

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
    private readonly model: NodeModel,
    private readonly trees: NodeTrees,
  ) {}

  async execute({ user, input }: CreateNodeCommand) {
    const clientId = writeNodeScope(user, input.clientId);
    if (!clientId) throw new BadRequestException('clientId is required');
    const { name, type, address, parentId, isUnit, covered } = input;
    if (!parentId && !address) throw addressRequired();

    const nodes = await this.model.get();
    const parent = parentId
      ? await nodes.findOne({ _id: parentId, clientId, archivedAt: null }).lean()
      : null;
    if (parentId && !parent) throw new NotFoundException('Parent node not found');
    if (
      parent &&
      parent.ancestors.length > 0 &&
      (await nodes.exists({ _id: { $in: parent.ancestors }, clientId, archivedAt: { $ne: null } }))
    ) {
      throw new NotFoundException('Parent node not found');
    }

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
  constructor(
    private readonly model: NodeModel,
    private readonly trees: NodeTrees,
  ) {}

  async execute({ user, id, changes }: UpdateNodeCommand) {
    const clientId = writeNodeScope(user);
    const nodes = await this.model.get();
    const node = await nodes.findOne({ _id: id, ...(clientId && { clientId }) }).lean();
    if (!node) throw new NotFoundException('Layout node not found');
    if (!node.parentId && changes.address === null) throw addressRequired();

    const { name, type, address, isUnit, covered, archivedAt } = changes;
    const archiveDate = archivedAt == null ? archivedAt : new Date(archivedAt);
    if (archiveDate && Number.isNaN(archiveDate.getTime())) {
      throw new BadRequestException('Invalid archive timestamp');
    }
    const changesUnit = type !== undefined || isUnit !== undefined;
    const fields = {
      name,
      type,
      address,
      isUnit: changesUnit ? (type ?? node.type) === 'unit' || (isUnit ?? node.isUnit) : undefined,
      covered,
      archivedAt: archiveDate,
    };
    if (Object.values(fields).every((value) => value === undefined)) return nodeRecord(node);

    const updated = await nodes
      .findOneAndUpdate(
        {
          _id: node._id,
          clientId: node.clientId,
          ...(changesUnit && { type: node.type, isUnit: node.isUnit }),
        },
        { $set: fields },
        { returnDocument: 'after', runValidators: true },
      )
      .lean()
      .exec()
      .catch(nodeWriteError);
    if (!updated) {
      throw new ConflictException({ code: 'NODE_CHANGED', message: 'The layout node has changed' });
    }
    await this.trees.invalidate(node.clientId);
    return nodeRecord(updated);
  }
}
