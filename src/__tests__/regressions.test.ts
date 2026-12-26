/**
 * Regression tests for defects found in the pre-2.0.0 audit and the 2.1.1
 * whole-codebase review.
 *
 * Each case here was a real bug, reproduced before it was fixed. They live in
 * one file so the reasoning stays together: these are not feature tests, they
 * are tripwires for specific mistakes that shipped once.
 */
import { describe, expect, it } from 'vitest';
import { guessContentType, isContentTypeAllowed } from '../mime';
import { Backblaze, R2, S3, Spaces, Supabase, Wasabi } from '../server';
import { assertSafeKey, resolveKey, sanitizeFileName } from '../server/keys';
import { presign } from '../server/sigv4';

const credentials = {
	accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
	secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};
const png = { fileName: 'cat.png', contentType: 'image/png', size: 1024 };
const s3 = new S3({ ...credentials, region: 'us-east-1', bucket: 'my-bucket' });

describe('mime: prototype chain', () => {
	// A plain object literal resolved `EXTENSION_TYPES['constructor']` up the
	// prototype chain, returning a function. It is truthy, so the fallback never
	// fired, and the "string" escaped into JSON.stringify (which drops it) and
	// into .toLowerCase() (which throws a raw TypeError).
	it('does not leak Object.prototype members as content types', () => {
		for (const name of ['report.constructor', 'shot.__proto__', 'a.toString', 'b.hasOwnProperty']) {
			expect(typeof guessContentType(name)).toBe('string');
			expect(guessContentType(name)).toBe('application/octet-stream');
		}
	});

	it('still resolves real extensions', () => {
		expect(guessContentType('a.png')).toBe('image/png');
		// A file literally named `png`, with no dot, is not a PNG.
		expect(guessContentType('png')).toBe('application/octet-stream');
	});
});

describe('keys: filenames that are not ASCII', () => {
	// Scrubbing the whole string collapsed the stem to dashes and then stripped
	// them, taking the extension with it: `日本語.png` became `png`.
	it('keeps the extension when the stem is non-Latin', () => {
		expect(sanitizeFileName('日本語.png')).toBe('file.png');
		expect(sanitizeFileName('фото.jpg')).toBe('file.jpg');
		expect(sanitizeFileName('صورة.jpeg')).toBe('file.jpeg');
	});

	it('truncates the stem rather than the extension', () => {
		const result = sanitizeFileName(`${'a'.repeat(200)}.png`);
		expect(result.endsWith('.png')).toBe(true);
		expect(result.length).toBeLessThanOrEqual(120);
	});

	it('still strips directory components and leading dots', () => {
		expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
		expect(sanitizeFileName('C:\\Users\\bob\\report.pdf')).toBe('report.pdf');
		// Fullwidth solidus decomposes to `/` under NFKD, so normalization has
		// to happen before the directory strip, not after.
		expect(sanitizeFileName('．．／etc／passwd')).toBe('passwd');
	});

	it('measures the key limit in UTF-8 bytes, as S3 does', () => {
		// 1024 characters, 2048 bytes - previously accepted, then rejected by S3.
		expect(() => assertSafeKey('é'.repeat(1024))).toThrow(/1-1024 bytes/);
		expect(() => assertSafeKey('a'.repeat(1024))).not.toThrow();
	});
});

describe('sigv4: input validation', () => {
	const base = { method: 'PUT' as const, host: 'h.example.com', path: '/k', region: 'us-east-1', ...credentials };

	// Both range comparisons are false for NaN, so `Number(undefined)` sailed
	// through and produced `X-Amz-Expires=NaN` plus a NaN `expiresAt`, which
	// silently disabled every client-side expiry guard.
	it('rejects NaN and non-integer lifetimes', async () => {
		await expect(presign({ ...base, expiresIn: Number.NaN })).rejects.toThrow(/integer between 1 and 604800/);
		await expect(presign({ ...base, expiresIn: 900.5 })).rejects.toThrow(/integer between 1 and 604800/);
		await expect(presign({ ...base, expiresIn: 0 })).rejects.toThrow(/integer/);
		await expect(presign({ ...base, expiresIn: 604801 })).rejects.toThrow(/integer/);
	});

	it('collapses internal whitespace in signed header values', async () => {
		// SigV4 requires sequential spaces collapsed; providers do it when they
		// recompute, so skipping it meant SignatureDoesNotMatch for an ordinary
		// `text/plain;  charset=utf-8`.
		const spaced = await presign({ ...base, expiresIn: 60, headers: { 'content-type': 'text/plain;  x=1' } });
		const single = await presign({ ...base, expiresIn: 60, headers: { 'content-type': 'text/plain; x=1' } });
		expect(new URL(spaced).searchParams.get('X-Amz-Signature')).toBe(
			new URL(single).searchParams.get('X-Amz-Signature'),
		);
	});

	it('dedupes header names that differ only by case', async () => {
		const url = await presign({
			...base,
			expiresIn: 60,
			headers: { 'Content-Type': 'a/b', 'content-type': 'a/b' },
		});
		expect(new URL(url).searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host');
	});
});

describe('S3: constructor hardening', () => {
	// `{ expiresIn: 900, ...options }` let an explicit `undefined` overwrite the
	// default while `Required<>` claimed otherwise.
	it('an explicit undefined does not defeat the defaults', async () => {
		const instance = new S3({ ...credentials, region: 'us-east-1', bucket: 'my-bucket', expiresIn: undefined });
		const ticket = await instance.createUploadTicket(png);
		expect(new URL(ticket.url).searchParams.get('X-Amz-Expires')).toBe('900');
		expect(Number.isFinite(ticket.expiresAt)).toBe(true);
	});
});

describe('S3: ticket input is not trusted', () => {
	const scoped = new S3({ ...credentials, region: 'us-east-1', bucket: 'my-bucket', prefix: 'users/42/' });

	// The damaging misuse is spreading a request body into these options. A
	// client-chosen `key` then overwrites another tenant's object.
	it('refuses an explicit key outside the configured prefix', async () => {
		await expect(scoped.createUploadTicket({ ...png, key: 'users/victim/avatar.png' })).rejects.toThrow(
			/must start with the configured prefix/,
		);
	});

	it('allows an explicit key inside the prefix', async () => {
		const ticket = await scoped.createUploadTicket({ ...png, key: 'users/42/avatar.png' });
		expect(ticket.key).toBe('users/42/avatar.png');
	});

	// Metadata names become header names verbatim: `;` splits the SignedHeaders
	// list S3 parses, and CRLF lands inside a header name.
	it('rejects metadata names that are not valid header tokens', async () => {
		for (const bad of ['a;x-amz-acl', 'b\r\nX-Evil', 'user id', 'x:y']) {
			await expect(s3.createUploadTicket({ ...png, metadata: { [bad]: 'v' } })).rejects.toThrow(
				/not a valid HTTP header name/,
			);
		}
	});

	it('rejects control characters in metadata values and content types', async () => {
		await expect(s3.createUploadTicket({ ...png, metadata: { ok: 'a\r\nb' } })).rejects.toThrow(
			/must not contain control characters/,
		);
		await expect(s3.createUploadTicket({ ...png, contentType: 'image/png\nx-amz-acl:public-read' })).rejects.toThrow(
			/contentType must not contain control characters/,
		);
	});
});

describe('S3: URLs are encoded consistently', () => {
	// The signed path was percent-encoded but the public URL was not, so a key
	// containing `#` addressed a different object than the one signed.
	it('percent-encodes the public URL the same way as the signed path', async () => {
		const cdn = new S3({
			...credentials,
			region: 'us-east-1',
			bucket: 'my-bucket',
			publicUrl: 'https://cdn.example.com',
		});
		const ticket = await cdn.createUploadTicket({ ...png, key: 'a b#c.png' });
		expect(ticket.publicUrl).toBe('https://cdn.example.com/a%20b%23c.png');
	});

	it('preserves a plain-http endpoint instead of rewriting it to https', async () => {
		// Dropping the scheme broke every local MinIO setup with a TLS error
		// that pointed nowhere near the cause.
		const local = new S3({
			...credentials,
			region: 'us-east-1',
			bucket: 'my-bucket',
			endpoint: 'http://127.0.0.1:9000',
			forcePathStyle: true,
		});
		const ticket = await local.createUploadTicket({ ...png, key: 'k.png' });
		expect(ticket.url.startsWith('http://127.0.0.1:9000/')).toBe(true);
		expect(ticket.publicUrl).toBe('http://127.0.0.1:9000/my-bucket/k.png');
	});
});

describe('content-type allowlist is shared by both halves', () => {
	// The client and server had byte-identical copies of this. If they drifted,
	// a file would pass in the browser and be rejected by the server.
	it('image/* still admits svg, which is script-bearing', () => {
		expect(isContentTypeAllowed('image/svg+xml', ['image/*'])).toBe(true);
	});

	it('matches wildcards, exact types and casing consistently', () => {
		expect(isContentTypeAllowed('image/webp', ['image/*'])).toBe(true);
		expect(isContentTypeAllowed('video/mp4', ['image/*'])).toBe(false);
		expect(isContentTypeAllowed('TEXT/PLAIN; charset=utf-8', ['text/plain'])).toBe(true);
		expect(isContentTypeAllowed('image/png-evil', ['image/png'])).toBe(false);
		expect(isContentTypeAllowed('anything/at-all', [])).toBe(true);
	});
});

describe('content-type allowlist cannot be smuggled past (2.1.1)', () => {
	// Only the text before the first `;` was checked, but the whole string was
	// signed and stored. Browsers obey the last comma-separated type, so Chrome
	// ran each of these as HTML from a bucket that "only allowed images".
	it.each([
		['image/png;,text/html', ['image/png']],
		['image/png;x=x,text/html', ['image/png']],
		['image/png,text/html', ['image/*']],
		['application/pdf;, TEXT/HTML ;x', ['application/pdf']],
		['image/png;x="a,text/html"', ['image/png']],
		// Not a media type at all, which leaves the browser to sniff for HTML.
		['image/', ['image/*']],
	])('refuses %s against %j', async (contentType, allowedContentTypes) => {
		expect(isContentTypeAllowed(contentType, allowedContentTypes)).toBe(false);
		const limited = new S3({ ...credentials, region: 'us-east-1', bucket: 'my-bucket', allowedContentTypes });
		await expect(limited.createUploadTicket({ ...png, contentType })).rejects.toMatchObject({ code: 'validation' });
	});

	it('still accepts the comma MediaRecorder puts in a codecs list', () => {
		expect(isContentTypeAllowed('video/webm;codecs=vp8,opus', ['video/webm'])).toBe(true);
		expect(isContentTypeAllowed('video/webm;codecs=vp8,opus', ['video/*'])).toBe(true);
	});
});

describe('tenant-supplied config cannot choose the host (2.1.1)', () => {
	const evil = 'evil.example/x';
	it.each([
		['S3 region', () => new S3({ ...credentials, region: evil, bucket: 'my-bucket' })],
		['R2 accountId', () => R2({ ...credentials, accountId: evil, bucket: 'my-bucket' })],
		['Spaces region', () => Spaces({ ...credentials, region: evil, bucket: 'my-bucket' })],
		['Backblaze region', () => Backblaze({ ...credentials, region: evil, bucket: 'my-bucket' })],
		['Wasabi region', () => Wasabi({ ...credentials, region: evil, bucket: 'my-bucket' })],
		['Supabase projectRef', () => Supabase({ ...credentials, projectRef: evil, region: 'x', bucket: 'my-bucket' })],
	])('%s', (_name, make) => {
		expect(make).toThrow(/only letters, digits, dots and hyphens/);
	});
});

describe('server: values that fail silently or raw (2.1.1)', () => {
	it('refuses maxSize: NaN instead of removing the limit', async () => {
		const unlimited = new S3({ ...credentials, region: 'us-east-1', bucket: 'my-bucket', maxSize: Number(undefined) });
		await expect(unlimited.createUploadTicket({ ...png, size: 5e9 })).rejects.toMatchObject({ code: 'config' });
	});

	it('answers non-string JSON fields with a validation error, not a TypeError', async () => {
		for (const bad of [{ fileName: 123 }, { contentType: ['image/png'] }]) {
			await expect(s3.createUploadTicket({ ...png, ...(bad as object) })).rejects.toMatchObject({
				code: 'validation',
			});
		}
	});

	it('refuses header values that clients cannot send as the UTF-8 we would sign', async () => {
		await expect(s3.createUploadTicket({ ...png, metadata: { author: 'José' } })).rejects.toThrow(/must be ASCII/);
		await expect(s3.createUploadTicket({ ...png, contentType: 'text/plain; name=é' })).rejects.toThrow(/ASCII/);
	});

	it('refuses a key with an unpaired surrogate, but not an emoji', () => {
		expect(() => assertSafeKey('a\ud800b')).toThrow(/well-formed Unicode/);
		expect(() => assertSafeKey('a😀b')).not.toThrow();
	});
});

describe('resolveKey: the prefix is a folder, not a string prefix', () => {
	it('does not let users/4 reach users/42', () => {
		expect(() => resolveKey({ key: 'users/42/a.png', fileName: 'a', prefix: 'users/4' })).toThrow(/must start with/);
		// `null`, as a nullable database column gives you, means "generate one".
		expect(resolveKey({ key: null, fileName: 'a.png', prefix: 'users/4' })).toMatch(/^users\/4\/.+-a\.png$/);
		expect(resolveKey({ key: 'users/4/a.png', fileName: 'a', prefix: 'users/4' })).toBe('users/4/a.png');
	});
});
