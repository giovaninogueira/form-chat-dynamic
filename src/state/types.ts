import type { Obj } from './paths';

export type Op =
  | { op: 'set'; path: string; value: unknown }
  | { op: 'add_item'; path: string; values?: Obj }
  | { op: 'remove_item'; path: string }
  | { op: 'reopen'; path: string }
  | { op: 'close'; path: string };

export type NodeStatus = 'empty' | 'filled' | 'partial' | 'invalid' | 'pending_confirmation';
export type Phase = 'collecting' | 'reviewing' | 'submitted';

export type FrameKind = 'root' | 'goto' | 'reopen' | 'edit';
/** `path` is internal; '' = whole form; "@secao" = a section. */
export interface Frame { path: string; kind: FrameKind; hold?: boolean }

export interface HistoryEntry { path: string; old: unknown; new: unknown; ts: string; source: 'user' | 'system' | 'undo' }

export interface Snapshot { id: string; ts: string; reason: string; values: Obj; groups: Record<string, GroupState> }

export interface GroupState { status: 'open' | 'closed' }

export interface Violation {
  group: string;
  rule: string;
  message: string;
  items: string[];
  /** Reported to the user and blocks submission/navigation. */
  effective: boolean;
}

export type PendingAction =
  | { kind: 'confirm_ops'; ops: Op[]; summary: string; reason: string }
  | { kind: 'restart'; section?: string }
  | { kind: 'clarify'; candidates: { path: string; label: string }[]; original: string };

export interface SessionState {
  sessionId: string;
  schemaId: string;
  values: Obj;
  status: Record<string, NodeStatus>;
  errors: Record<string, string>;
  groups: Record<string, GroupState>;
  stack: Frame[];
  history: HistoryEntry[];
  snapshots: Snapshot[];
  phase: Phase;
  violations: Violation[];
  pending?: PendingAction;
  /** Pending paths the user chose to answer later (asked after the rest). */
  skipped: string[];
  /** Values the user gave for fields that do not apply yet; applied as soon as they do. */
  parked?: Op[];
  /** Last messages of the conversation (context for the LLM only; never a source of truth). */
  transcript: { role: 'user' | 'bot'; text: string }[];
  turn: number;
}
