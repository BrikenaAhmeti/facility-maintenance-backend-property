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
  Req,
  StreamableFile,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import qrcode from 'qrcode-generator';
import type { Request } from 'express';
import { Audited, auditResource } from '../audit/audit-http';
import { nodeReaders, nodeWriters } from '../nodes/node-access';
import { NodeParamsDto } from '../nodes/node-dto';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { CreateItemsCommand, UpdateItemCommand } from './item-commands';
import { CreateItemsDto, ItemCodeDto, RenameItemDto } from './item-dto';
import { GetItemQuery, ListNodeItemsQuery } from './item-queries';

@Roles(...nodeReaders)
@Controller()
export class ItemController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Post('nodes/:id/items')
  @Audited('asset.create', 'asset', ['itemTypeId'], true)
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id }: NodeParamsDto,
    @Body() input: CreateItemsDto,
  ) {
    return this.commands.execute(new CreateItemsCommand(user, id, input));
  }

  @Get('nodes/:id/items')
  @Audited('asset.list', 'layout_node')
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: AuthenticatedUser, @Param() { id }: NodeParamsDto) {
    return this.queries.execute(new ListNodeItemsQuery(user, id));
  }

  @Patch('items/:id')
  @Audited('asset.rename', 'asset', ['name'])
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  rename(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id }: NodeParamsDto,
    @Body() { name }: RenameItemDto,
  ) {
    return this.commands.execute(new UpdateItemCommand(user, id, { type: 'rename', name }));
  }

  @Delete('items/:id')
  @Audited('asset.archive', 'asset', ['archivedAt'])
  @Roles(...nodeWriters)
  @Header('Cache-Control', 'no-store')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentUser() user: AuthenticatedUser, @Param() { id }: NodeParamsDto) {
    return this.commands.execute(new UpdateItemCommand(user, id, { type: 'archive' }));
  }

  @Get('items/by-qr/:code')
  @Audited('asset.lookup_qr', 'asset')
  @Header('Cache-Control', 'no-store')
  byCode(@CurrentUser() user: AuthenticatedUser, @Param() { code }: ItemCodeDto) {
    return this.queries.execute(new GetItemQuery(user, { qrCode: code }));
  }

  @Get('items/:id/qr')
  @Audited('asset.read_qr', 'asset')
  @Header('Cache-Control', 'no-store')
  async qr(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id }: NodeParamsDto,
    @Req() request: Request,
  ) {
    const item = await this.queries.execute(new GetItemQuery(user, { id }));
    auditResource(request, item);
    const qr = qrcode(0, 'M');
    qr.addData(item.qrCode);
    qr.make();
    return new StreamableFile(Buffer.from(qr.createSvgTag({ scalable: true })), {
      type: 'image/svg+xml',
    });
  }
}
