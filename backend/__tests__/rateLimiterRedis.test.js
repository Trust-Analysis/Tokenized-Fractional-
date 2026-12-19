import { RateLimiterService } from '../src/services/rateLimiterService.js';

describe('RateLimiterService shared counter store', () => {
  test('two service instances enforce one shared rate limit', async () => {
    const counts = new Map();
    const sharedStore = {
      async check(apiKey, config) {
        const current = (counts.get(apiKey) || 0) + 1;
        counts.set(apiKey, current);
        return {
          allowed: current <= config.maxRequests,
          reason: current <= config.maxRequests ? null : 'rate_limit',
          current,
          resetMs: 60000,
          burstRemaining: config.burstCapacity,
          status: current <= config.maxRequests ? 200 : 429,
        };
      },
      async reset(apiKey) {
        counts.delete(apiKey);
      },
    };

    const first = new RateLimiterService({ counterStore: sharedStore });
    const second = new RateLimiterService({ counterStore: sharedStore });
    first.configureApiKey('distributed-test-key', 'free');
    second.configureApiKey('distributed-test-key', 'free');
    first.updateTierConfig('free', { maxRequests: 1 });
    second.updateTierConfig('free', { maxRequests: 1 });

    try {
      const firstRequest = await first.checkRateLimit('distributed-test-key');
      const secondRequest = await second.checkRateLimit('distributed-test-key');

      expect(firstRequest.allowed).toBe(true);
      expect(secondRequest.allowed).toBe(false);
      expect(secondRequest.reason).toBe('rate_limit');
    } finally {
      first.updateTierConfig('free', { maxRequests: 100 });
      first.destroy();
      second.destroy();
    }
  });
});
