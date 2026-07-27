/**
 * Regression tests for defects found in the pre-2.0.0 audit.
 *
 * Each case here was a real bug, reproduced before it was fixed. They live in
 * one file so the reasoning stays together: these are not feature tests, they
 * are tripwires for specific mistakes that shipped once.
 */
import { describe, expect, it } from 'vitest';
import { guessContentType, isContentTypeAllowed } from '../mime';
import { S3 } from '../server';
import { assertSafeKey, sanitizeFileName } from '../server/keys';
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
