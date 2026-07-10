import { describe, expect, it } from 'vitest';
import { isContentTypeAllowed } from '../mime';
import { assertSafeKey, generateKey, sanitizeFileName } from '../server/keys';

describe('sanitizeFileName', () => {
	it('strips directory components a client may have sent', () => {
		expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
		expect(sanitizeFileName('C:\\Users\\bob\\report.pdf')).toBe('report.pdf');
	});

	it('replaces whitespace and unsafe characters', () => {
		expect(sanitizeFileName('my holiday photo!.jpg')).toBe('my-holiday-photo-.jpg');
	});

	it('collapses repeated dashes', () => {
		expect(sanitizeFileName('a???b.png')).toBe('a-b.png');
	});

	it('never returns an empty name', () => {
		expect(sanitizeFileName('???')).toBe('file');
		expect(sanitizeFileName('')).toBe('file');
	});

	it('caps length so keys stay under the S3 limit', () => {
		expect(sanitizeFileName(`${'a'.repeat(500)}.jpg`).length).toBeLessThanOrEqual(120);
	});

	it('does not leave a leading dot that would create a hidden file', () => {
		expect(sanitizeFileName('.env')).toBe('env');
	});
});

describe('assertSafeKey', () => {
	it.each([
		['leading slash', '/uploads/a.png'],
		['empty segment', 'uploads//a.png'],
		['parent traversal', 'uploads/../../secret'],
		['current dir segment', 'uploads/./a.png'],
		['empty key', ''],
		['control character', 'uploads/a\u0000.png'],
	])('rejects %s', (_label, key) => {
		expect(() => assertSafeKey(key)).toThrow();
	});

	it.each([['uploads/a.png'], ['a.png'], ['deeply/nested/path/file.tar.gz']])('accepts %s', key => {
		expect(() => assertSafeKey(key)).not.toThrow();
	});

	it('rejects keys longer than the S3 maximum', () => {
		expect(() => assertSafeKey('a'.repeat(1025))).toThrow(/1-1024/);
	});
});
