import { defineConfig } from 'vitest/config';

/**
 * Integration tests, kept out of `npm test` on purpose: they need a live
 * S3-compatible server and would otherwise turn a missing Docker daemon into a
 * failing unit suite. They skip themselves when the environment does not name
 * one. A run with no server reports "6 skipped" rather than "6 passed", so an
 * unconfigured CI job cannot look green while testing nothing.
 */
export default defineConfig({
	test: {
		globals: true,
		environment: 'node',
		include: ['tests/integration/**/*.test.ts'],
		// A real network round trip is slower than a signature calculation, one
		// test deliberately waits for a URL to expire, and a cold container
		// allocates storage on its first object write - measured at ~15s for the
		// first upload against a just-started SeaweedFS. A CI runner is slower
		// than a laptop, so the margin is generous on purpose: a flaky
		// integration job gets muted, and a muted job proves nothing.
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
