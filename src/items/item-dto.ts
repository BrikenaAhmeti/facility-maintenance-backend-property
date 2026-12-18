import { Transform } from 'class-transformer';
import { IsInt, IsMongoId, IsString, Length, Max, Min } from 'class-validator';

export class CreateItemsDto {
  @IsMongoId()
  itemTypeId!: string;

  @IsInt()
  @Min(1)
  @Max(50)
  quantity!: number;
}

export class RenameItemDto {
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 160)
  name!: string;
}

export class ItemCodeDto {
  @IsString()
  @Length(1, 128)
  code!: string;
}
