const MAX_CONCURRENT_REQUESTS = 1024;

/** Validate and normalize the request-admission limit. */
export function normalizeMaxConcurrentRequests(value: unknown): number {
  // Hermes can issue an auxiliary-model request alongside the foreground agent
  // request. A limit of one lets the auxiliary call starve the real turn until
  // its retry budget is exhausted, so two is the smallest compatible bound.
  const limit = value === undefined ? 2 : value;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_CONCURRENT_REQUESTS
  ) {
    throw new Error(
      `limits.maxConcurrentRequests must be an integer between 1 and ${MAX_CONCURRENT_REQUESTS}`,
    );
  }
  return limit;
}

export interface AdmissionTicket {
  release(): void;
}

/** Small FIFO-free admission gate for expensive Claude subprocess requests. */
export class ConcurrencyGate {
  readonly limit: number;
  private activeCount = 0;
  private rejectedCount = 0;

  constructor(limit: number) {
    this.limit = normalizeMaxConcurrentRequests(limit);
  }

  get active(): number {
    return this.activeCount;
  }

  get rejected(): number {
    return this.rejectedCount;
  }

  tryAcquire(): AdmissionTicket | null {
    if (this.activeCount >= this.limit) {
      this.rejectedCount += 1;
      return null;
    }
    this.activeCount += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.activeCount -= 1;
      },
    };
  }
}
