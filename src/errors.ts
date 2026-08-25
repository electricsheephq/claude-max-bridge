export interface RateLimitEvidence {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  overageStatus?: string;
  overageDisabledReason?: string;
  isUsingOverage?: boolean;
}

export interface BridgeRunErrorOptions {
  rateLimit?: RateLimitEvidence;
  isUsingOverage?: boolean;
}

export class BridgeRunError extends Error {
  readonly status: number;
  readonly hint?: string;
  /** Structured quota evidence, when Claude supplied it for this failure. */
  readonly rateLimit: RateLimitEvidence | null;
  /** Stable billing-lane signal; null means Claude did not provide one. */
  readonly isUsingOverage: boolean | null;

  constructor(message: string, status: number, hint?: string, options: BridgeRunErrorOptions = {}) {
    super(message);
    this.name = 'BridgeRunError';
    this.status = status;
    this.hint = hint;
    this.rateLimit = options.rateLimit ?? null;
    this.isUsingOverage = options.isUsingOverage ?? options.rateLimit?.isUsingOverage ?? null;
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
