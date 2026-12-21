import type { DashboardSourceMetadata, SectionId } from '../dashboard/dashboard-types';

export type LiveDefectPoint = { point_id:string; label:string };
export type LiveVehicle = {
  rep_top_id:string; serial:string; model:string; registered_at_local:string;
  inspection_date?:string|null;
  status:'ok'|'ng'|'unknown'; defects:LiveDefectPoint[]; invalid_bounds:boolean;
};
export type LiveSnapshot = DashboardSourceMetadata & {
  section:SectionId; count:number; ok_count:number; ng_count:number; unknown_count:number;
  latest_registered_at_local:string|null; vehicles:LiveVehicle[];
  top_defects:(LiveDefectPoint & {count:number})[];
};
