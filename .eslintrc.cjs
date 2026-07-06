module.exports = {
	root: true,
	env: { browser: true, node: true, es2022: true },
	parser: '@typescript-eslint/parser',
	parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
	plugins: ['@typescript-eslint', 'react-hooks'],
	extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
	ignorePatterns: ['dist', 'node_modules', 'examples', '*.cjs'],
	rules: {
		// A library must never write to a consumer's console uninvited.
		'no-console': 'error',
		'@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
		'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
		'@typescript-eslint/no-explicit-any': 'error',
	},
	overrides: [
		{
			files: ['src/react/**/*.ts'],
			rules: {
				'react-hooks/rules-of-hooks': 'error',
				'react-hooks/exhaustive-deps': 'warn',
			},
		},
		{
			files: ['src/**/*.test.ts'],
			rules: {
				// Test doubles legitimately need loose shapes and unused params.
				'@typescript-eslint/no-explicit-any': 'off',
				'@typescript-eslint/no-unused-vars': 'off',
			},
		},
	],
};
