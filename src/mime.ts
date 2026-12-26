/**
 * Browsers leave `File.type` empty more often than you would expect - notably
 * for uncommon extensions and for files dragged from some archive tools. This
 * fills the gap so the signed content type is never blank.
 */
// Null-prototype: a plain object literal would resolve `EXTENSION_TYPES['constructor']`
// up the prototype chain and return a function, which is truthy and therefore
// defeats the fallback below. A file named `report.constructor` would then carry
// a function as its "content type" - which JSON.stringify silently drops, and
// which throws a raw TypeError on `.toLowerCase()`.
const EXTENSION_TYPES: Record<string, string> = Object.assign(Object.create(null), {
	avif: 'image/avif',
	bmp: 'image/bmp',
	csv: 'text/csv',
	doc: 'application/msword',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	gif: 'image/gif',
	gz: 'application/gzip',
	heic: 'image/heic',
	html: 'text/html',
	ico: 'image/x-icon',
	jpeg: 'image/jpeg',
	jpg: 'image/jpeg',
	json: 'application/json',
	m4a: 'audio/mp4',
	md: 'text/markdown',
	mov: 'video/quicktime',
	mp3: 'audio/mpeg',
	mp4: 'video/mp4',
	ogg: 'audio/ogg',
	pdf: 'application/pdf',
	png: 'image/png',
	ppt: 'application/vnd.ms-powerpoint',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	svg: 'image/svg+xml',
	tiff: 'image/tiff',
	txt: 'text/plain',
	wav: 'audio/wav',
	webm: 'video/webm',
	webp: 'image/webp',
	xls: 'application/vnd.ms-excel',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	xml: 'application/xml',
	zip: 'application/zip',
});

/** `type/subtype`, each an RFC 7230 token. */
const MEDIA_TYPE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/;

export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/** Best-effort content type from a file name. Never throws, never returns empty. */
export const guessContentType = (fileName: string): string => {
	const extension = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() : undefined;
	return (extension && EXTENSION_TYPES[extension]) || DEFAULT_CONTENT_TYPE;
};

/** The content type to sign for a file: what the browser reported, else a guess. */
export const resolveContentType = (file: { name: string; type?: string }): string =>
	file.type && file.type.length > 0 ? file.type : guessContentType(file.name);

/**
 * Checks a content type against an allowlist supporting `type/*` wildcards.
 * An empty or absent allowlist permits everything.
 *
 * Lives here, in the one module both halves already import, because the client
 * runs this as a fast-fail preview of the server's decision. If the two copies
 * ever disagreed, a file would pass in the browser and be rejected by the
 * server - the exact confusion the client-side check exists to prevent.
 *
 * Note `image/*` matches `image/svg+xml`, which is a script-bearing format.
 * Enumerate raster types explicitly if the bucket is publicly readable.
 */
export const isContentTypeAllowed = (contentType: string, allowed?: string[]): boolean => {
	if (!allowed || allowed.length === 0) return true;
	const patterns = allowed.map(pattern => pattern.toLowerCase().trim());
	if (patterns.some(p => p === '*' || p === '*/*')) return true;

	// Browsers split Content-Type on commas and obey the LAST valid type, so
	// `image/png;,text/html` is stored under an image allowlist and then runs as
	// HTML. Every comma-separated part that could be a type has to pass, not just
	// the first. A comma alone is legitimate: MediaRecorder reports
	// `video/webm;codecs=vp8,opus`. Deliberately not quote-aware - refusing an
	// exotic quoted parameter is cheaper than parsing it differently to a browser.
	return contentType
		.toLowerCase()
		.split(',')
		.filter((part, index) => index === 0 || part.includes('/'))
		.every(part => {
			const type = part.split(';')[0].trim();
			// `image/` alone would satisfy `image/*` and leave the browser to sniff.
			if (!MEDIA_TYPE.test(type)) return false;
			return patterns.some(p => (p.endsWith('/*') ? type.startsWith(p.slice(0, -1)) : type === p));
		});
};
