import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { nodeReaders, nodeWriters } from './node-access';
import {
  ArchiveNodeCommand,
  CreateNodeCommand,
  MoveNodeCommand,
  UpdateNodeCommand,
} from './node-commands';
import {
  CreateNodeDto,
  ListNodesDto,
  MoveNodeDto,
  NodeCoverageDto,
  NodeParamsDto,
  NodeUnitDto,
  UpdateNodeDto,
} from './node-dto';
import { GetNodeQuery, ListNodesQuery } from './node-queries';

@Roles(...nodeReaders)
@Controller('nodes')
export class NodeController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Post()
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  create(@CurrentUser() user: AuthenticatedUser, @Body() input: CreateNodeDto) {
    return this.commands.execute(new CreateNodeCommand(user, input));
  }

  @Patch(':id')
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id }: NodeParamsDto,
    @Body() changes: UpdateNodeDto,
  ) {
    return this.commands.execute(new UpdateNodeCommand(user, id, changes));
  }

  @Patch(':id/move')
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  move(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id }: NodeParamsDto,
    @Body() { parentId, city, siteRef }: MoveNodeDto,
  ) {
    return this.commands.execute(new MoveNodeCommand(user, id, parentId, { city, siteRef }));
  }

  @Patch(':id/coverage')
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  coverage(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id }: NodeParamsDto,
    @Body() changes: NodeCoverageDto,
  ) {
    return this.commands.execute(new UpdateNodeCommand(user, id, changes));
  }

  @Patch(':id/unit')
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  unit(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id }: NodeParamsDto,
    @Body() changes: NodeUnitDto,
  ) {
    return this.commands.execute(new UpdateNodeCommand(user, id, changes));
  }

  @Delete(':id')
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  @HttpCode(HttpStatus.NO_CONTENT)
  archive(@CurrentUser() user: AuthenticatedUser, @Param() { id }: NodeParamsDto) {
    return this.commands.execute(new ArchiveNodeCommand(user, id));
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: AuthenticatedUser, @Query() { clientId }: ListNodesDto) {
    return this.queries.execute(new ListNodesQuery(user, clientId));
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  get(@CurrentUser() user: AuthenticatedUser, @Param() { id }: NodeParamsDto) {
    return this.queries.execute(new GetNodeQuery(user, id));
  }
}
