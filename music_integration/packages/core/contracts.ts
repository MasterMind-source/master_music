export const ERROR_CLASSES = ['precondition','unsupported','unavailable','invalid_input','conflict','execution_failed','uncertain','partial_failure'] as const;
export type ErrorClass = typeof ERROR_CLASSES[number];
export type Status = 'succeeded'|'failed'|'rejected';
export interface ErrorInfo { error_code:string; error_category:ErrorClass; retryable:boolean; recovery_hint:string; details?:unknown }
export interface ResourceBudgetDetails { scope:'instrument'|'render'|'process'; limit_bytes:number; requested_bytes:number }
export interface SoundResourceDiagnostics { ignored_opcodes?:Record<string,number> }
export interface Envelope<T=unknown> { request_id:string; op:string; status:Status; result?:T; error?:ErrorInfo; }
export interface Timeline {
  bpm: number; numerator: number; denominator: number; sample_rate: number;
  tempo_map?: Array<{ beat: number; bpm: number; curve?: string }>;
  meter_map?: Array<{ beat: number; numerator: number; denominator: number }>;
}
export interface Note { pitch:number; start:number; length:number; velocity:number; channel?:number; [key:string]:unknown }
export interface ControlChange { controller:number; beat:number; value:number; channel?:number }
export interface PitchBendEvent { beat:number; value:number; channel?:number }
export interface MixEffect {
  effect_id: string; spatial_mode?: 'plate' | 'room' | 'hall'; bypassed?: boolean;
  parameters?: Record<string, number>; uri?: string;
}
export interface MixBus { bus_id: string; gain_db?: number; pan?: number; mute?: boolean; effects: MixEffect[] }
export interface GainPoint { beat: number; value: number; curve?: 'linear' | 'step' }
export interface MixBuses {
  groups?: MixBus[]; returns?: MixBus[];
  sends?: { track_id?: string; source_id?: string; bus_id: string; gain_db: number }[];
  sidechains?: { source_id: string; target_id: string; target_slot?: number }[];
  send_automation?: { source_id: string; bus_id: string; points: GainPoint[] }[];
  master?: { gain_automation?: GainPoint[] };
  dsp?: { version?: number };
}
export interface TrackSummary { output_bus?: string | null; effects?: MixEffect[]; automation?: unknown[]; automation_summary?: { has_automation: boolean; active_parameters: string[]; overrides_static_after_first_point: boolean }; track_id:string; name?:string; kind:string; role?:string; role_hint?:string; is_drums?:boolean; channel?:number; note_count?:number; cc_count?:number; clip_count?:number; sample_range?:{start:number;end:number}|null; notes?:Note[]; cc?:ControlChange[]; pitch_bend?:PitchBendEvent[]; beat_range?:{start:number;end:number}; missing_dependency?:boolean; sound_binding?:{sound_id:string;resource_digest?:string;catalog_revision?:number;display_name?:string;preset_id?:string;midi_channel?:number;availability?:string}; mix?:{volume_db:number;input_trim_db?:number;pan:number;mute:boolean;solo:boolean}; }
export interface HistoryGroups { undo_group_ids: string[]; redo_group_ids: string[] }
export interface LockConflict {
  conflict_kind: 'global_freeze' | 'global' | 'master' | 'track' | 'sidechain' | 'shared_return' | 'group';
  bus_id?: string;
  locked_track_ids: string[];
}
export interface SessionSummary { name?:string; edit_history?: Partial<HistoryGroups> & Record<string, unknown>; minimum_app_version?:string;schema_version?:"1.0"|"2.0";catalog_revision?:number;mix_v025_bus_auto_v1?:boolean; mix_buses?:MixBuses|null; routing?:{track_outputs:{track_id:string;destination:string}[]}; session_id:string; revision:number; dirty:boolean; timeline:Timeline; tracks:TrackSummary[]; artifacts?:Array<{artifact:string;sha256?:string}>; }
// Older providers and their snapshots may omit this field.
export function assertProjectSchema(version: unknown) {
  if (version !== undefined && version !== '1.0' && version !== '2.0') {
    throw new IntegrationError('invalid_input', 'unsupported_schema_version');
  }
}
export interface OperationRecord { request_id:string; revision:number; response:Envelope; }
export function assertFinite(value:unknown, name:string): asserts value is number { if(typeof value!=='number'||!Number.isFinite(value)) throw new IntegrationError('invalid_input',`${name}_not_finite`,false,'correct_the_request_fields_and_retry'); }
export function assertFiniteRange(value:unknown,name:string,min:number,max:number): asserts value is number { assertFinite(value,name); if(value<min||value>max) throw new IntegrationError('invalid_input',`${name}_out_of_range`,false,'correct_the_request_fields_and_retry'); }
export class IntegrationError extends Error { constructor(public category:ErrorClass, public code:string, public retryable=false, public hint='inspect_the_error_and_retry_only_after_the_precondition_is_resolved', public details?:unknown){super(code)} }
export function failed<T=never>(request_id:string,op:string,e:IntegrationError|ErrorInfo):Envelope<T>{ const x=e instanceof IntegrationError?{error_code:e.code,error_category:e.category,retryable:e.retryable,recovery_hint:e.hint,details:e.details}:e; return {request_id,op,status:'failed',error:x}; }
export function succeeded<T>(request_id:string,op:string,result:T):Envelope<T>{ return {request_id,op,status:'succeeded',result}; }
export function sanitizeError(e:unknown):IntegrationError { if(e instanceof IntegrationError)return e; return new IntegrationError('execution_failed','integration_error',false,'inspect_the_error_and_retry_only_after_the_precondition_is_resolved',String(e)); }
