import { Body, Controller, Get, Header, Param, Patch, Post, Query } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { nodeReaders, nodeWriters } from './node-access';
import { CreateNodeCommand, UpdateNodeCommand } from './node-commands';
import { CreateNodeDto, ListNodesDto, NodeParamsDto, UpdateNodeDto } from './node-dto';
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
