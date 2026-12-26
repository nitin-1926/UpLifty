/**
 * Cloudflare Images, via Direct Creator Upload.
 *
 * This is a different product from R2, and a different shape from every other
 * adapter here. Three differences matter before you choose it:
 *
 * 1. **Minting hits the network.** Every other adapter computes a signature
 *    locally and cannot fail except on bad input. This one calls Cloudflare's
 *    API to reserve an image record, so `createUploadTicket()` is a round trip
 *    that can time out, rate-limit, or reject your token.
 * 2. **The URL is one-shot.** A `singleUse` ticket is spent by any attempt,
 *    successful or not. The client mints a fresh one to retry, which means a
 *    retry lands under a *different* image id and leaves a draft record behind.
 * 3. **Size and content type are not enforced.** `maxSize` and
 *    `allowedContentTypes` are checked here, before the URL is handed out - but
 *    nothing binds them to the URL itself. A caller who gets a ticket for a
 *    200 KB PNG can redeem it with a 9 MB JPEG. Cloudflare still applies its own
 *    limits (10 MB, 100 megapixels, images only), so this is not unbounded, but
 *    it is weaker than the S3 adapter, where `content-length` and `content-type`
 *    are inside the signature. Do not describe the two as equivalent.
 */

import { UpliftyError } from '../errors';
import type { UploadTicket } from '../types';
import { providerFetch } from './http';
import { validateUpload } from './validate';

const API_BASE = 'https://api.cloudflare.com/client/v4';

/**
 * Cloudflare's documented bounds for `expiry`: "a minimum of two minutes and
 * maximum of six hours in the future". An unused URL lapses after 30 minutes
 * when no expiry is given, which is the default used here.
 */
const MIN_EXPIRES_IN = 120;
const MAX_EXPIRES_IN = 6 * 60 * 60;
const DEFAULT_EXPIRES_IN = 30 * 60;

/** Cloudflare's own limits for images stored in Images. */
const CF_MAX_FILE_SIZE = 10 * 1024 * 1024;
const CF_METADATA_BUDGET = 1024;

/** The variant every account has unless it was deleted. */
const DEFAULT_VARIANT = 'public';

export interface CloudflareImagesOptions {
	/** Cloudflare account ID. */
	accountId: string;
	/** API token with Cloudflare Images write permission. A secret - server only. */
	apiToken: string;
	/**
	 * Account hash, used to build delivery URLs. Found under Images in the
	 * dashboard; it is not the account ID. Without it, tickets carry no
	 * `publicUrl`, because guessing one would hand you a URL that 404s.
	 */
	accountHash?: string;
	/** Variant for delivery URLs. Defaults to `public`. */
	variant?: string;
	/** Default ticket lifetime in seconds. 120 to 21600. Defaults to 1800. */
	expiresIn?: number;
	/** Largest upload permitted, in bytes. Defaults to Cloudflare's 10 MB ceiling. */
	maxSize?: number;
	/** Allowlist of content types. Supports `image/*` wildcards. */
	allowedContentTypes?: string[];
	/** Require signed delivery URLs for images uploaded through this instance. */
	requireSignedURLs?: boolean;
}

export interface CreateImageTicketOptions {
	/** Original file name. Not sent to Cloudflare; used for validation only. */
	fileName: string;
	/**
	 * MIME type. Validated against `allowedContentTypes` here, but NOT bound to
	 * the upload URL - see the note at the top of this module.
	 */
	contentType: string;
	/** Byte length. Validated against `maxSize` here, but likewise not bound. */
	size: number;
	/**
	 * Stored on the image record and never shared with end users. Serialised as
	 * JSON, which Cloudflare caps at 1024 bytes.
	 */
	metadata?: Record<string, string>;
	/** Overrides the instance lifetime for this ticket only. */
	expiresIn?: number;
	/**
	 * Custom image ID, in place of the generated UUID. Note that Cloudflare
	 * cannot make a custom-ID image private with signed URL tokens.
	 */
	id?: string;
	/** Overrides the instance setting for this ticket only. */
	requireSignedURLs?: boolean;
}

interface DirectUploadResponse {
	success?: boolean;
	result?: { id?: string; uploadURL?: string };
	errors?: { code?: number; message?: string }[];
}

const byteLength = (value: string): number => new TextEncoder().encode(value).length;

/** Cloudflare's errors array, flattened into something worth reading. */
const describeErrors = (errors: DirectUploadResponse['errors']): string =>
	(Array.isArray(errors) ? errors : [])
		.map(e => (e.code ? `${e.code}: ${e.message ?? ''}` : (e.message ?? '')))
		.filter(Boolean)
		.join('; ') || 'no error detail returned';

/** A failed API call as an UpliftyError, blaming the token when it is the token. */
const apiError = (
	action: string,
	status: number,
	raw: string,
	errors?: DirectUploadResponse['errors'],
): UpliftyError =>
	status === 401 || status === 403
		? new UpliftyError(
				'config',
				`Cloudflare rejected the API token (${status}) and would not ${action}. It needs the Cloudflare Images Write permission on this account. ${describeErrors(errors)}`,
				{ status, response: raw.slice(0, 500) },
			)
		: new UpliftyError('upload', `Cloudflare Images refused to ${action}: ${status} ${describeErrors(errors)}`, {
				status,
				response: raw.slice(0, 500),
			});

/** The JSON body, or `{}` when a proxy or an outage answered with something else. */
const parseBody = (raw: string): DirectUploadResponse => {
	try {
		return (JSON.parse(raw) as DirectUploadResponse | null) ?? {};
	} catch {
		return {};
	}
};

/**
 * Mints one-shot upload URLs for Cloudflare Images.
 *
 * Holds an API token, so construct it only on a server or an edge runtime.
 */
export class CloudflareImages {
	private readonly options: CloudflareImagesOptions;

	constructor(options: CloudflareImagesOptions) {
		const missing = (['accountId', 'apiToken'] as const).filter(k => !options[k]);
		if (missing.length > 0) {
			throw new UpliftyError('config', `CloudflareImages requires: ${missing.join(', ')}`);
		}
		// The account ID goes into the request path. Cloudflare account IDs are
		// 32-character hex; anything else is a configuration mistake, and left
		// unchecked it would be a way to aim an authenticated request elsewhere.
		if (!/^[a-f0-9]{32}$/i.test(options.accountId)) {
			throw new UpliftyError('config', `accountId "${options.accountId}" is not a 32-character hex account ID`);
		}
		this.options = options;
	}

	private resolveExpiresIn(override?: number): number {
		const expiresIn = override ?? this.options.expiresIn ?? DEFAULT_EXPIRES_IN;
		if (!Number.isInteger(expiresIn) || expiresIn < MIN_EXPIRES_IN || expiresIn > MAX_EXPIRES_IN) {
			// Clamping silently would hand back a ticket whose `expiresAt` lies,
			// and the client's expiry guards trust that field.
			throw new UpliftyError(
				'validation',
				`expiresIn must be between ${MIN_EXPIRES_IN} and ${MAX_EXPIRES_IN} seconds for Cloudflare Images, got ${expiresIn}`,
			);
		}
		return expiresIn;
	}

	/**
	 * Reserves an image record and returns a ticket for the one-time URL.
	 *
	 * Unlike the S3 adapter this performs a network request, so it can fail for
	 * transport reasons as well as validation ones.
	 *
	 * @throws {UpliftyError} `validation` on bad input, `config` on a rejected
	 * token, `upload` when Cloudflare is unreachable or returns an error.
	 */
	async createUploadTicket(options: CreateImageTicketOptions): Promise<UploadTicket> {
		const { metadata, id } = options;
		const { accountId, apiToken, accountHash, variant, maxSize, allowedContentTypes } = this.options;

		validateUpload(options, { maxSize: maxSize ?? CF_MAX_FILE_SIZE, allowedContentTypes });

		const expiresIn = this.resolveExpiresIn(options.expiresIn);

		const form = new FormData();
		// Sent as an absolute ISO-8601 instant, which is what the API expects -
		// not a duration.
		const expiresAt = Date.now() + expiresIn * 1000;
		form.append('expiry', new Date(expiresAt).toISOString());

		const requireSignedURLs = options.requireSignedURLs ?? this.options.requireSignedURLs;
		if (requireSignedURLs !== undefined) {
			form.append('requireSignedURLs', String(requireSignedURLs));
		}
		if (metadata !== undefined) {
			const encoded = JSON.stringify(metadata);
			if (byteLength(encoded) > CF_METADATA_BUDGET) {
				throw new UpliftyError(
					'validation',
					`metadata serialises to ${byteLength(encoded)} bytes, over Cloudflare's ${CF_METADATA_BUDGET} byte limit`,
				);
			}
			form.append('metadata', encoded);
		}
		if (id !== undefined) {
			if (!id || /[\s?#]|^\/|\/$/.test(id)) {
				throw new UpliftyError(
					'validation',
					`custom image id "${id}" must be non-empty and URL-safe, and must not start or end with "/"`,
				);
			}
			form.append('id', id);
		}

		let response: Response;
		try {
			response = await providerFetch(`${API_BASE}/accounts/${accountId}/images/v2/direct_upload`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${apiToken}` },
				body: form,
			});
		} catch (error) {
			throw new UpliftyError('upload', 'Could not reach the Cloudflare Images API to mint an upload URL', {
				cause: error,
			});
		}

		const raw = await response.text().catch(() => '');
		const payload = parseBody(raw);
		if (!response.ok || payload.success === false) {
			throw apiError('mint an upload URL', response.status, raw, payload.errors);
		}

		const uploadUrl = payload.result?.uploadURL;
		const imageId = payload.result?.id;
		if (!uploadUrl || !imageId) {
			throw new UpliftyError(
				'upload',
				'Cloudflare Images returned success without an uploadURL and id, which should be impossible',
				{ status: response.status, response: raw.slice(0, 500) },
			);
		}

		return {
			method: 'POST',
			url: uploadUrl,
			// The documented form field for the file, and the one the example
			// HTML form in Cloudflare's own docs uses.
			fileField: 'file',
			key: imageId,
			publicUrl: accountHash
				? // Cloudflare requires a literal `%` in a custom id to be encoded here.
					`https://imagedelivery.net/${accountHash}/${imageId.replace(/%/g, '%25')}/${variant ?? DEFAULT_VARIANT}`
				: undefined,
			expiresAt,
			singleUse: true,
		};
	}

	/**
	 * Deletes an image, draft records included.
	 *
	 * @throws {UpliftyError} `config` on a rejected token, `upload` when
	 * Cloudflare is unreachable or refuses.
	 */
	async deleteObject(imageId: string): Promise<void> {
		if (!imageId) {
			throw new UpliftyError('validation', 'imageId is required');
		}
		const { accountId, apiToken } = this.options;
		const url = `${API_BASE}/accounts/${accountId}/images/v1/${encodeURIComponent(imageId)}`;

		let response: Response;
		try {
			response = await providerFetch(url, {
				method: 'DELETE',
				headers: { Authorization: `Bearer ${apiToken}` },
			});
		} catch (error) {
			throw new UpliftyError('upload', `Could not reach Cloudflare Images to delete "${imageId}"`, {
				cause: error,
			});
		}
		// Deleting something already gone is the state the caller wanted.
		if (!response.ok && response.status !== 404) {
			const raw = await response.text().catch(() => '');
			throw apiError(`delete image "${imageId}"`, response.status, raw, parseBody(raw).errors);
		}
	}
}
