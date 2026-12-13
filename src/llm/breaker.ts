/**
 * Tiny circuit breaker: after `threshold` consecutive failures the dependency is
 * considered down for `cooldownMs`, so optional features (embeddings, reranking)
 * degrade gracefully instead of slowing every request with doomed calls.
 */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  lastError: string | null = null;

  constructor(
    private readonly threshold = 2,
    private readonly cooldownMs = 10 * 60_000,
  ) {}

  get isOpen(): boolean {
    return Date.now() < this.openUntil;
  }

  success(): void {
    this.failures = 0;
    this.lastError = null;
  }

  failure(error: string): void {
    this.lastError = error;
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.openUntil = Date.now() + this.cooldownMs;
      this.failures = 0;
    }
  }
}
