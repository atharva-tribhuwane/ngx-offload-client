import { DEFAULT_RETRY_STATUSES } from './core/protocol';
import { resolveRetry } from './retry';

describe('resolveRetry', () => {
  it('treats a number as that many extra attempts with the default backoff', () => {
    expect(resolveRetry(2)).toEqual({
      attempts: 2,
      delay: 300,
      maxDelay: 10_000,
      statuses: DEFAULT_RETRY_STATUSES,
    });
  });

  it('means no retries when it is absent or zero', () => {
    expect(resolveRetry(undefined)).toBeNull();
    expect(resolveRetry(0)).toBeNull();
    expect(resolveRetry({ attempts: 0, delay: 50 })).toBeNull();
  });

  it('keeps the given fields and fills in the rest', () => {
    expect(resolveRetry({ attempts: 1, delay: 50, statuses: [429] })).toEqual({
      attempts: 1,
      delay: 50,
      maxDelay: 10_000,
      statuses: [429],
    });
  });

  it('falls back to the defaults for fields that are present but undefined', () => {
    expect(
      resolveRetry({ attempts: 3, delay: undefined, maxDelay: undefined, statuses: undefined }),
    ).toEqual({
      attempts: 3,
      delay: 300,
      maxDelay: 10_000,
      statuses: DEFAULT_RETRY_STATUSES,
    });
  });
});
