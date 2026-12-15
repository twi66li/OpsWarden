import { createContext, useContext } from 'react';

export type AssistantRequest = {siteId?: string; incidentId?: string; snapshotId?: string; question?: string; telemetry?: boolean; evidence?: string; preapproval?: boolean; logSelection?: {source: string; lines: number[]}};

export const AssistantContext = createContext({
  open: (_request?: AssistantRequest) => {},
  setSite: (_siteId?: string) => {},
});

export const useAssistant = () => useContext(AssistantContext);
