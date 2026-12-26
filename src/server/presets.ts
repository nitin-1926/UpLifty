/**
 * Thin constructors for S3-compatible backends, so callers do not have to
 * remember each vendor's endpoint format and addressing quirks.
 *
 * Every one of these returns a plain `S3` instance - there is no per-vendor
 * behaviour, only per-vendor configuration.
 */

import { S3, type S3Options } from './s3';
import { assertHostPart } from './validate';

/** Options shared by every preset: everything except how to reach the endpoint. */
type PresetOptions = Omit<S3Options, 'endpoint' | 'forcePathStyle' | 'region'> & { region?: string };

/**
 * Cloudflare R2. Region is always `auto`; R2 addresses buckets by path.
 *
 * @param accountId - Your Cloudflare account ID.
 */
export const R2 = (options: PresetOptions & { accountId: string }): S3 => {
	const { accountId, ...rest } = options;
	assertHostPart('accountId', accountId);
	return new S3({
		...rest,
		region: rest.region ?? 'auto',
		endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
		forcePathStyle: true,
	});
};

/**
 * DigitalOcean Spaces.
 *
 * @param region - Spaces region slug, e.g. `nyc3`, `fra1`.
 */
export const Spaces = (options: PresetOptions & { region: string }): S3 => {
	assertHostPart('region', options.region);
	return new S3({
		...options,
		region: options.region,
		endpoint: `https://${options.region}.digitaloceanspaces.com`,
		publicUrl: options.publicUrl ?? `https://${options.bucket}.${options.region}.digitaloceanspaces.com`,
	});
};

/**
 * MinIO or any self-hosted S3-compatible server. Path-style addressing, since
 * self-hosted deployments rarely have wildcard DNS.
 *
 * @param endpoint - Full base URL of the server, e.g. `https://minio.example.com`.
 */
export const MinIO = (options: PresetOptions & { endpoint: string }): S3 =>
	new S3({
		...options,
		region: options.region ?? 'us-east-1',
		endpoint: options.endpoint,
		forcePathStyle: true,
	});

/**
 * Backblaze B2 via its S3-compatible API.
 *
 * @param region - B2 region, e.g. `us-west-004`.
 */
export const Backblaze = (options: PresetOptions & { region: string }): S3 => {
	assertHostPart('region', options.region);
	return new S3({
		...options,
		region: options.region,
		endpoint: `https://s3.${options.region}.backblazeb2.com`,
	});
};

/**
 * Wasabi.
 *
 * @param region - Wasabi region, e.g. `us-east-1`, `eu-central-1`.
 */
export const Wasabi = (options: PresetOptions & { region: string }): S3 => {
	assertHostPart('region', options.region);
	return new S3({
		...options,
		region: options.region,
		endpoint: `https://s3.${options.region}.wasabisys.com`,
	});
};

/**
 * Tigris (Fly.io object storage). Region is always `auto`.
 */
export const Tigris = (options: PresetOptions): S3 =>
	new S3({
		...options,
		region: options.region ?? 'auto',
		endpoint: 'https://fly.storage.tigris.dev',
	});

/**
 * Supabase Storage through its S3-compatible endpoint.
 *
 * Credentials are the S3 access keys from Project Settings → Storage, not your
 * anon or service-role JWT.
 *
 * @param projectRef - Your project reference, the subdomain of your Supabase URL.
 */
export const Supabase = (options: PresetOptions & { projectRef: string; region: string }): S3 => {
	const { projectRef, ...rest } = options;
	assertHostPart('projectRef', projectRef);
	return new S3({
		...rest,
		region: rest.region,
		endpoint: `https://${projectRef}.supabase.co/storage/v1/s3`,
		forcePathStyle: true,
		publicUrl:
			rest.publicUrl ??
			`https://${projectRef}.supabase.co/storage/v1/object/public/${encodeURIComponent(rest.bucket)}`,
	});
};
