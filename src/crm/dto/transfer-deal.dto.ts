import { IsIn, IsInt, IsOptional, IsPositive } from 'class-validator';
import { CRM_TRANSFER_MODES } from './transfer-deals.dto';

export class TransferCrmDealDto {
  @IsIn(CRM_TRANSFER_MODES)
  mode!: (typeof CRM_TRANSFER_MODES)[number];

  @IsInt()
  @IsPositive()
  targetPipelineId!: number;

  @IsOptional()
  @IsInt()
  @IsPositive()
  targetStageId?: number;
}
