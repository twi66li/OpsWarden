import { createContext, useContext } from 'react';

export type Guardrails = {autonomy_level: string; mute_until?: string | null; ops_notes: string};
export type ControlState = {
  unavailable?: boolean;
  global_readonly?: boolean;
  online?: number;
  total?: number;
  demo_agents?: boolean;
  last_heartbeat_at?: string | null;
  pending_approvals?: number;
  active_alerts?: number;
  kb_version?: string;
  kb_doc_count?: number;
  daily_token_limit?: number;
  tokens?: number;
};
export const ControlContext = createContext<ControlState>({});
export const useControl = () => useContext(ControlContext);
