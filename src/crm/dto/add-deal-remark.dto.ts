import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class AddDealRemarkDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1, { message: 'Write a remark first.' })
  @MaxLength(2000, { message: 'A remark can be at most 2000 characters.' })
  text!: string;
}
