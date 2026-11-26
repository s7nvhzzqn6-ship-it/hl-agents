export interface TerminalToolInfo {
  name: string;
  risk: string;
  description?: string;
}

export interface TerminalInfo {
  model: string;
  workspace: string;
  bashEnabled: boolean;
  tools: TerminalToolInfo[];
  configPath?: string | null;
}

export interface SessionUsage {
  turns: number;
  inputTokens: number;
  outputTokens: number;
}
