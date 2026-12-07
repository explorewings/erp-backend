import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsPositive,
} from 'class-validator';

/** One chunk of a bulk delete; the board submits no more than 100 deals. */
export class DeleteCrmDealsDto {
  @IsInt()
  @IsPositive()
  pipelineId!: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsInt({ each: true })
  @IsPositive({ each: true })
  dealIds!: number[];
}
