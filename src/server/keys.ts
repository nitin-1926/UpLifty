import { UpliftyError } from '../errors';

/**
 * Strips characters that cause trouble in object keys, URLs and, later, on
 * whatever filesystem someone syncs the bucket to.
 *
 * This is cosmetic, not a security boundary - `assertSafeKey` is the boundary.
 */
const scrub = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '-').replace(/-{2,}/g, '-');

export const sanitizeFileName = (fileName: string): string => {
	const base = fileName
		// NFKD before the directory strip, so a fullwidth solidus that
		// decomposes to `/` cannot survive as a path separator.
		.normalize('NFKD')
		// Drop any directory component a client may have sent.
		.replace(/^.*[\\/]/, '')
		.replace(/\s+/g, '-');

	// Stem and extension are scrubbed separately. Scrubbing the whole string
	// first turned `日本語.png` into `png` - a key with no extension at all,
	// which breaks CDN content-type inference for every non-Latin filename.
	const dot = base.lastIndexOf('.');
	const hasExtension = dot > 0 && dot < base.length - 1;
	const extension = hasExtension ? scrub(base.slice(dot + 1)).replace(/^[.-]+|[.-]+$/g, '').slice(0, 16) : '';

	let stem = scrub(hasExtension ? base.slice(0, dot) : base).replace(/^[.-]+/, '');
	// Never return an empty name - keys must be addressable.
	if (stem.length === 0) stem = 'file';
	// Truncate the stem, not the extension.
	stem = stem.slice(0, Math.max(1, 120 - (extension ? extension.length + 1 : 0)));

	return extension ? `${stem}.${extension}` : stem;
};

/**
 * Rejects keys that could escape their prefix or confuse an S3 path.
 * Called on every key, including caller-supplied ones.
 */
export const assertSafeKey = (key: string): void => {
	// S3 measures keys in UTF-8 bytes, not characters, so a 1024-character key
	// of accented text is 2048 bytes and gets rejected at the provider with a
	// message that names neither the limit nor the key.
	const byteLength = new TextEncoder().encode(key).length;
	if (key.length === 0 || byteLength > 1024) {
		throw new UpliftyError('validation', `Object key must be 1-1024 bytes, got ${byteLength}`);
	}
	if (key.startsWith('/') || key.includes('//')) {
		throw new UpliftyError('validation', `Object key must not start with or contain empty path segments: "${key}"`);
	}
	if (key.split('/').some(segment => segment === '..' || segment === '.')) {
		throw new UpliftyError('validation', `Object key must not contain relative path segments: "${key}"`);
	}
	// eslint-disable-next-line no-control-regex
	if (/[\x00-\x1f\x7f]/.test(key)) {
		throw new UpliftyError('validation', 'Object key must not contain control characters');
	}
};
