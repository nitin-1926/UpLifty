import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		globals: true,
		// Node by default so the signer gets real WebCrypto. Client tests opt into
		// jsdom with a `@vitest-environment` docblock where they need XHR and File.
		environment: 'node',
		include: ['src/**/*.test.ts'],
	},
});
