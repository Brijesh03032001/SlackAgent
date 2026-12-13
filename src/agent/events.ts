/** Events emitted by an agent run — consumed by the Slack renderer, the CLI and the tracer. */
export interface Citation {
  title: string;
  url?: string;
  source: 'slack' | 'memory' | 'decision' | 'mcp' | 'skill' | 'web';
}

export type AgentEvent =
  | { type: 'status'; text: string }
  | { type: 'text'; delta: string }
  | { type: 'step'; step: number; toolCalls: number }
  | { type: 'tool_start'; id: string; name: string; label: string; args: Record<string, unknown> }
  | { type: 'tool_end'; id: string; name: string; ok: boolean; durationMs: number; summary: string }
  | { type: 'approval'; tool: string; status: 'requested' | 'approved' | 'denied' }
  | { type: 'memory'; action: 'recalled' | 'saved' | 'updated'; count: number }
  | { type: 'subagent'; task: string; status: 'start' | 'end' };

export type EventSink = (event: AgentEvent) => void;
