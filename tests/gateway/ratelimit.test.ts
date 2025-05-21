import { checkRateLimit } from '../../src/gateway/ratelimit';

// ─── In-memory Redis mock ─────────────────────────────────────────────────────

const store = new Map<string, { score: number; value: string }[]>();

const redisMock = {
  multi: jest.fn(() => {
    const ops: Array<() => unknown> = [];
    const pipeline = {
      zRemRangeByScore: jest.fn((key: string, min: string, max: string) => {
        ops.push(() => {
          const entries = store.get(key) || [];
          const filtered = entries.filter(e => e.score > parseFloat(max));
          store.set(key, filtered);
          return filtered.length;
        });
        return pipeline;
      }),
      zCard: jest.fn((key: string) => {
        ops.push(() => (store.get(key) || []).length);
        return pipeline;
      }),
      zAdd: jest.fn((key: string, entry: { score: number; value: string }) => {
        ops.push(() => {
          const entries = store.get(key) || [];
          entries.push(entry);
          store.set(key, entries);
          return 1;
        });
        return pipeline;
      }),
      expire: jest.fn(() => { ops.push(() => 1); return pipeline; }),
      exec: jest.fn(() => ops.map(op => op())),
    };
    return pipeline;
  }),
  zRange: jest.fn((key: string) => {
    const entries = store.get(key) || [];
    if (entries.length === 0) return Promise.resolve([]);
    const sorted = [...entries].sort((a, b) => a.score - b.score);
    return Promise.resolve([sorted[0].value]);
  }),
  zScore: jest.fn((key: string, value: string) => {
    const entries = store.get(key) || [];
    const entry = entries.find(e => e.value === value);
    return Promise.resolve(entry ? entry.score : null);
  }),
};

jest.mock('../../src/shared/redis', () => ({
  getRedis: jest.fn().mockResolvedValue(redisMock),
}));

jest.mock('../../src/shared/db', () => ({
  pool: { query: jest.fn() },
  searchDb: { exec: jest.fn(), prepare: jest.fn(() => ({ run: jest.fn() })), transaction: jest.fn(() => () => {}) },
}));

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
  // Rebuild multi mock after clear
  redisMock.multi = jest.fn(() => {
    const ops: Array<() => unknown> = [];
    const pipeline = {
      zRemRangeByScore: jest.fn((key: string, _min: string, max: string) => {
        ops.push(() => {
          const entries = store.get(key) || [];
          const filtered = entries.filter(e => e.score > parseFloat(max));
          store.set(key, filtered);
        });
        return pipeline;
      }),
      zCard: jest.fn((key: string) => {
        ops.push(() => (store.get(key) || []).length);
        return pipeline;
      }),
      zAdd: jest.fn((key: string, entry: { score: number; value: string }) => {
        ops.push(() => {
          const entries = store.get(key) || [];
          entries.push(entry);
          store.set(key, entries);
          return 1;
        });
        return pipeline;
      }),
      expire: jest.fn(() => { ops.push(() => 1); return pipeline; }),
      exec: jest.fn(() => ops.map(op => op())),
    };
    return pipeline;
  });
});

// ─── Tests ────────────────────────────────────────────────────────────────────

const config = { windowMs: 60_000, maxRequests: 5, keyPrefix: 'test' };

describe('rate limiter: basic', () => {
  it('allows requests under limit', async () => {
    for (let i = 0; i < 5; i++) {
      const result = await checkRateLimit('user-a', config);
      expect(result.allowed).toBe(true);
    }
  });

  it('blocks the request that exceeds limit', async () => {
    for (let i = 0; i < 5; i++) await checkRateLimit('user-b', config);
    const result = await checkRateLimit('user-b', config);
    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
  });

  it('remaining decrements with each request', async () => {
    const r1 = await checkRateLimit('user-c', config);
    const r2 = await checkRateLimit('user-c', config);
    expect(r2.remaining).toBeLessThan(r1.remaining);
  });

  it('different identifiers have independent counters', async () => {
    for (let i = 0; i < 5; i++) await checkRateLimit('user-d', config);
    const result = await checkRateLimit('user-e', config);
    expect(result.allowed).toBe(true);
  });

  it('returns retryAfterMs > 0 when blocked', async () => {
    for (let i = 0; i < 5; i++) await checkRateLimit('user-f', config);
    const result = await checkRateLimit('user-f', config);
    expect(result.retryAfterMs).toBeGreaterThan(0);
  });

  it('clears stale entries outside the window', async () => {
    const shortConfig = { windowMs: 100, maxRequests: 2, keyPrefix: 'short' };
    // Fill up
    for (let i = 0; i < 2; i++) await checkRateLimit('user-g', shortConfig);
    // Manually expire entries
    const key = 'short:user-g';
    const entries = store.get(key) || [];
    entries.forEach(e => (e.score = Date.now() - 200)); // simulate old timestamps
    store.set(key, entries);
    // Should now be allowed again
    const result = await checkRateLimit('user-g', shortConfig);
    expect(result.allowed).toBe(true);
  });
});

// test: retryAfterMs must be <= windowMs, not 2*windowMs
