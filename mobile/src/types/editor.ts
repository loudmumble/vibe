export interface FileTab {
  id: string;
  name: string;
  path: string;
  content: string;
  language: string;
  isModified: boolean;
  isRemote?: boolean;
}

export interface AIMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
}

export interface TerminalSession {
  id: string;
  title: string;
  output: string[];
  isConnected: boolean;
}

export type PanelId =
  | 'editor'
  | 'terminal'
  | 'ai'
  | 'files'
  | 'search'
  | 'git'
  | 'settings'
  | 'exploit'
  | 'benchmark'
  | 'speckit';

export interface ConnectionConfig {
  host: string;
  port: number;
  useSSL: boolean;
  apiKey?: string;
}
