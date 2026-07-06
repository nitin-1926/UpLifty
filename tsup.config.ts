import { defineConfig } from 'tsup';

export default defineConfig({
	entry: {
		index: 'src/index.ts',
		'server/index': 'src/server/index.ts',
		'react/index': 'src/react/index.ts',
	},
	format: ['esm', 'cjs'],
	dts: true,
	clean: true,
	// Every entry is tree-shakeable on its own, and importing `uplifty` must
	// never drag in the server half.
	splitting: false,
	treeshake: true,
	sourcemap: true,
	target: 'es2022',
	external: ['react'],
});
