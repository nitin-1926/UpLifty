/**
 * Thin constructors for S3-compatible backends, so callers do not have to
 * remember each vendor's endpoint format and addressing quirks.
 *
 * Every one of these returns a plain `S3` instance - there is no per-vendor
 * behaviour, only per-vendor configuration.
 */

import { S3, type S3Options } from './s3';

/** Options shared by every preset: everything except how to reach the endpoint. */
type PresetOptions = Omit<S3Options, 'endpoint' | 'forcePathStyle' | 'region'> & { region?: string };

/**
 * Cloudflare R2. Region is always `auto`; R2 addresses buckets by path.
 *
 * @param accountId - Your Cloudflare account ID.
 */
export const R2 = (options: PresetOptions & { accountId: string }): S3 => {
	const { accountId, ...rest } = options;
	return new S3({
		...rest,
		region: rest.region ?? 'auto',
		endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
		forcePathStyle: true,
	});
};

