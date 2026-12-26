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
	if (typeof key !== 'string') {
		throw new UpliftyError('validation', 'Object key must be a string');
	}
	// An unpaired surrogate has no UTF-8 encoding: it would be signed as U+FFFD,
	// addressing a different object than the key we return.
	if (/\p{Surrogate}/u.test(key)) {
		throw new UpliftyError('validation', 'Object key must be well-formed Unicode');
	}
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

/**
 * Builds a collision-free object key.
 *
 * Two users uploading `photo.jpg` must not overwrite each other, so a random
 * UUID always precedes the readable name. The original name is kept in the key
 * because opaque keys make buckets miserable to debug.
 *
 * @param fileName - The client-supplied file name.
 * @param prefix - Optional folder prefix, e.g. `avatars/`. A trailing slash is added if missing.
 */
export const generateKey = (fileName: string, prefix = ''): string => {
	// Matches the WebCrypto guard in sigv4.ts, so an unsupported runtime fails
	// with a UpliftyError naming the requirement rather than a raw TypeError.
	if (typeof crypto === 'undefined' || typeof crypto.randomUUID !== 'function') {
		throw new UpliftyError(
			'config',
			'crypto.randomUUID is unavailable. Uplifty needs Node 20+, Bun, Deno, or a secure browser context.',
		);
	}
	const normalizedPrefix = prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix;
	const key = `${normalizedPrefix}${crypto.randomUUID()}-${sanitizeFileName(fileName)}`;
	assertSafeKey(key);
	return key;
};

/**
 * The key a ticket is minted for: the caller's own, or a generated one.
 *
 * A generated key is inside the prefix by construction; an explicit one has to
 * prove it. That stops a client-chosen `key` landing in another tenant's folder,
 * but only while `prefix` itself is yours. Spread a request body into the ticket
 * options and the body can replace the prefix too - so never do that.
 */
export const resolveKey = (options: { key?: string | null; fileName: string; prefix: string }): string => {
	const { key, fileName, prefix } = options;
	if (key == null) return generateKey(fileName, prefix);
	assertSafeKey(key);
	const normalized = prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix;
	if (!key.startsWith(normalized)) {
		throw new UpliftyError(
			'validation',
			`Explicit key "${key}" must start with the configured prefix "${normalized}". Never build a key from unvalidated client input.`,
		);
	}
	return key;
};

// `isContentTypeAllowed` lives in ../mime so the client and server share one
// implementation - see the note there on why they must not diverge.
