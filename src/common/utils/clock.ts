/**
 * The server clock. Business code that needs "now" (attendance, schedules, reports) asks this
 * object instead of calling `new Date()`, so tests can pin or move time deterministically.
 * The server clock — never a client-supplied time — is authoritative for attendance events.
 */
let source: () => Date = () => new Date();

export const clock = {
  now(): Date {
    return source();
  },
  /** Test hook: freeze the clock at an instant, or supply a function. */
  set(value: Date | (() => Date)): void {
    source = typeof value === 'function' ? value : () => new Date(value.getTime());
  },
  /** Test hook: back to the real system clock. */
  reset(): void {
    source = () => new Date();
  },
};
