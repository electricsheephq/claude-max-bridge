export class BridgeRunError extends Error {
  readonly status: number;
  readonly hint?: string;

  constructor(message: string, status: number, hint?: string) {
    super(message);
    this.name = 'BridgeRunError';
    this.status = status;
    this.hint = hint;
  }
}

/** A Claude tool_use name did not correspond to a tool declared by this request. */
export class ToolMappingError extends BridgeRunError {
  readonly claudeToolName: string;

  constructor(claudeToolName: string) {
    super(`claude emitted undeclared MCP tool "${claudeToolName}"`, 502);
    this.name = 'ToolMappingError';
    this.claudeToolName = claudeToolName;
  }
}
