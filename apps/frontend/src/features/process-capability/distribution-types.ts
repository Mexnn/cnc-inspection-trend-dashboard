import type { DashboardSourceMetadata, SectionId } from '../dashboard/dashboard-types';

export type DistributionVehicle = { reportId: string; serial: string; registeredAt: string; inspectionDate?: string | null };
export type MeasurementSample = {
  reportId: string;
  actual: string | null;
  min: string | null;
  std: string | null;
  max: string | null;
  outcome?: -1 | 0 | 1 | null;
  unit?: string | null;
};

export type DistributionGroupOption={id:string;label:string;components:Array<{id:string;label:string}>};
export type SpecificationReference = { reportId: string; min: string | null; max: string | null; excludedOlder: number };
export type DistributionSnapshot=DashboardSourceMetadata & {
 section:SectionId;model:string;count:number;part?:string;
 vehicles:DistributionVehicle[];
 groups:Array<{id:string;label:string;components:Array<{id:string;label:string;reference?:SpecificationReference;samples:MeasurementSample[]}>}>;
};
