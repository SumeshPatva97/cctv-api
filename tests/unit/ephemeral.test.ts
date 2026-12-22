import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumeOnce,
  forget,
  increment,
  mark,
  resetEphemeralState,
  secondsLeft,
  serialized,
} from '../../src/common/auth/ephemeral';

// No REDIS_URL in the test environment: this exercises the in-process store.
describe('short-lived security state', () => {
  beforeEach(() => {
    resetEphemeralState();
    vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a single-use marker is accepted once until it expires', async () => {
    expect(await consumeOnce('code:1', 60)).toBe(true);
    expect(await consumeOnce('code:1', 60)).toBe(false);
    expect(await consumeOnce('code:2', 60)).toBe(true);

    vi.advanceTimersByTime(59_000);
    expect(await consumeOnce('code:1', 60)).toBe(false);
    vi.advanceTimersByTime(2_000);
    expect(await consumeOnce('code:1', 60)).toBe(true);
  });

  it('a counter counts up, expires after its window and can be forgotten', async () => {
    expect(await increment('fails:a', 900)).toBe(1);
    expect(await increment('fails:a', 900)).toBe(2);
    expect(await increment('fails:b', 900)).toBe(1);
    expect(await secondsLeft('fails:a')).toBe(900);

    vi.advanceTimersByTime(901_000);
    expect(await secondsLeft('fails:a')).toBe(0);
    expect(await increment('fails:a', 900)).toBe(1);

    await forget('fails:a');
    expect(await increment('fails:a', 900)).toBe(1);
  });

  it('a marker reports the time it has left', async () => {
    expect(await secondsLeft('lock:x')).toBe(0);
    await mark('lock:x', 900);
    vi.advanceTimersByTime(300_500);
    expect(await secondsLeft('lock:x')).toBe(600);
    vi.advanceTimersByTime(600_000);
    expect(await secondsLeft('lock:x')).toBe(0);
  });
});

describe('per-key serialization', () => {
  it('runs tasks with the same key one after the other, in arrival order', async () => {
    const log: string[] = [];
    const task = (name: string, delayMs: number) => async () => {
      log.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      log.push(`end ${name}`);
      return name;
    };

    const results = await Promise.all([
      serialized('account-1', task('a', 30)),
      serialized('account-1', task('b', 1)),
      serialized('account-1', task('c', 1)),
    ]);

    expect(results).toEqual(['a', 'b', 'c']);
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('does not make different keys wait for each other, and a failure does not block the queue', async () => {
    const log: string[] = [];
    const slow = serialized('account-1', async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      log.push('slow');
    });
    const other = serialized('account-2', async () => {
      log.push('other');
    });
    await Promise.all([slow, other]);
    expect(log).toEqual(['other', 'slow']);

    const failing = serialized('account-3', async () => {
      throw new Error('boom');
    });
    const next = serialized('account-3', async () => 'still runs');
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('still runs');
  });
});
