import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsMongoId,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  ValidateIf,
} from 'class-validator';
import { nodeTypes, type LayoutNode } from './node-model';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class SiteDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID()
  siteRef?: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  city?: string;
}

class NodeFieldsDto extends SiteDto {
  @Transform(trim)
  @IsOptional()
  @IsString()
  @Length(1, 500)
  address?: string | null;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsBoolean()
  isUnit?: boolean;

  @IsOptional()
  @IsBoolean()
  covered?: boolean | null;
}

export class CreateNodeDto extends NodeFieldsDto {
  @Transform(trim)
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsString()
  @Length(1, 128)
  clientId?: string;

  @IsOptional()
  @IsMongoId()
  parentId?: string | null;

  @IsIn(nodeTypes)
  type!: LayoutNode['type'];

  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name!: string;
}

export class UpdateNodeDto extends NodeFieldsDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(nodeTypes)
  type?: LayoutNode['type'];

  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name?: string;

  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  archivedAt?: string | null;
}

export class MoveNodeDto extends SiteDto {
  @ValidateIf((_, value: unknown) => value !== null)
  @IsMongoId()
  parentId!: string | null;
}

export class NodeCoverageDto {
  @ValidateIf((_, value: unknown) => value !== null)
  @IsBoolean()
  covered!: boolean | null;
}

export class NodeUnitDto {
  @IsBoolean()
  isUnit!: boolean;
}

export class ListNodesDto {
  @Transform(trim)
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsString()
  @Length(1, 128)
  clientId?: string;
}

export class NodeParamsDto {
  @IsMongoId()
  id!: string;
}
