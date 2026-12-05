/**
 * Circuit breaker for a service that may be down: after a failure, stop calling it for a while, then let one request
 * through to see whether it is back. Each further failure doubles the pause, up to a limit.
 */
export type BreakerState = 'closed' | 'open' | 'half-open';

export function createBreaker(opts: { pauseMs?: number; maxPauseMs?: number; clock?: () => number } = {}) {
  const pauseMs = opts.pauseMs ?? 30_000;
  const maxPauseMs = opts.maxPauseMs ?? 5 * 60_000;
  const clock = opts.clock ?? Date.now;
  let failures = 0;
  let openUntil = 0;
  let trying = false;

  const state = (): BreakerState => (failures === 0 ? 'closed' : clock() < openUntil ? 'open' : 'half-open');
  return {
    state,
    /** True if a request may be made now. Every allowed request must be followed by success() or failure(). */
    allow() {
      const s = state();
      if (s === 'closed') return true;
      if (s === 'open' || trying) return false;
      trying = true;
      return true;
    },
    success() {
      failures = 0;
      openUntil = 0;
      trying = false;
    },
    failure() {
      // Requests already on their way when the breaker opened do not lengthen the pause.
      if (state() !== 'open') {
        failures++;
        openUntil = clock() + Math.min(pauseMs * 2 ** (failures - 1), maxPauseMs);
      }
      trying = false;
    },
  };
}
