import { IsBoolean, IsInt, IsMongoId, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { InvalidEventError } from '../shared/event';
import { eventSubscription } from '../shared/event-subscription';
import type { WorkOrderProtections, WorkOrderProtectionSnapshot } from './work-order-protections';

class WorkOrderProtectionChanged implements WorkOrderProtectionSnapshot {
  @IsUUID()
  workOrderId!: string;

  @IsString()
  @Length(1, 128)
  clientId!: string;

  @IsMongoId()
  nodeId!: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  revision!: number;

  @IsBoolean()
  protected!: boolean;
}

export const workOrderProtectionSubscription = (protections: WorkOrderProtections) =>
  eventSubscription(
    'WorkOrderProtectionChanged',
    1,
    WorkOrderProtectionChanged,
    ({ producer, data }) => {
      if (producer !== 'maintenance') {
        throw new InvalidEventError('Work order protection must come from Maintenance');
      }
      return protections.apply(data);
    },
  );
