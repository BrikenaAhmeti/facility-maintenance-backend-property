import { Transform, Type } from 'class-transformer';
import {
  Equals,
  IsDefined,
  IsMongoId,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const categoryCode = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

function code({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim().toLowerCase() || undefined : value;
}

class LocalizedNameDto {
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  en!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 120)
  sq!: string;
}

export class ListItemTypesDto {
  @Transform(code)
  @IsOptional()
  @MaxLength(64)
  @Matches(categoryCode)
  category?: string;
}

export class CreateItemTypeDto {
  @Transform(code)
  @MaxLength(64)
  @Matches(categoryCode)
  category!: string;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => LocalizedNameDto)
  name!: LocalizedNameDto;
}

export class UpdateItemTypeDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => LocalizedNameDto)
  name?: LocalizedNameDto;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @Equals(false)
  active?: false;
}

export class ItemTypeParamsDto {
  @IsMongoId()
  id!: string;
}
