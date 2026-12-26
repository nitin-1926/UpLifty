/**
 * Live round trip against a real S3-compatible server.
 *
 * The unit tests assert the shape of a signed URL. They cannot tell you whether
 * a real server accepts it, and a signer can be self-consistently wrong: every
 * unit test passes while every upload 403s. This file closes that gap.
 *
 * The two tests that matter most are the negative ones. The library's headline
 * claim is that `content-type` and `content-length` are bound into the signature,
 * so a ticket issued for a 2 MB PNG cannot be redeemed for a 5 GB binary. That
 * is a claim about a remote server's behaviour, and nothing local can verify it.
 *
 * Skipped unless the environment names a server:
 *
 *   UPLIFTY_IT_ENDPOINT   e.g. http://127.0.0.1:9000
 *   UPLIFTY_IT_KEY
 *   UPLIFTY_IT_SECRET
 *   UPLIFTY_IT_BUCKET
 *   UPLIFTY_IT_REGION     optional, defaults to us-east-1
 *
 * `npm run s3:up` starts a local server and prints values for all of these.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MinIO } from '../../src/server';
import type { S3 } from '../../src/server';
import { presign } from '../../src/server/sigv4';

const env = {
	endpoint: process.env.UPLIFTY_IT_ENDPOINT,
	accessKeyId: process.env.UPLIFTY_IT_KEY,
	secretAccessKey: process.env.UPLIFTY_IT_SECRET,
	bucket: process.env.UPLIFTY_IT_BUCKET,
	region: process.env.UPLIFTY_IT_REGION ?? 'us-east-1',
};

const configured = Boolean(env.endpoint && env.accessKeyId && env.secretAccessKey && env.bucket);

// Locally, an unconfigured run should skip quietly - not everyone has Docker
// running. In CI it is a broken workflow, and a skipped suite there reports
// green while proving nothing, which is the failure mode this file exists to
// prevent. Fail instead.
if (!configured && process.env.CI) {
	throw new Error(
		'integration suite ran in CI without a server configured: expected UPLIFTY_IT_ENDPOINT, _KEY, _SECRET and _BUCKET',
	);
}

/**
 * Distinguishable content so a truncated or substituted body is obvious.
 *
 * Typed over a concrete `ArrayBuffer` rather than `ArrayBufferLike`, because
 * only the former satisfies `BodyInit` - a `Uint8Array<ArrayBufferLike>` could
 * be backed by a `SharedArrayBuffer`, which `fetch` will not send.
 */
const makeBytes = (size: number): Uint8Array<ArrayBuffer> => {
	const bytes = new Uint8Array(new ArrayBuffer(size));
	for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 11) % 256;
	return bytes;
};

const put = (url: string, headers: Record<string, string> | undefined, body: BodyInit): Promise<Response> =>
	fetch(url, { method: 'PUT', headers, body });

/**
 * Creates the bucket if it is not there, with a signed PUT built by the
 * library's own signer.
 *
 * Uplifty has no bucket-creation call - minting tickets needs no such
 * permission, so exposing one would widen the credential it asks for. Signing
 * the request here keeps the harness free of `mc`, the AWS CLI, or any other
 * per-vendor tool, which matters more in CI than locally.
 */
const ensureBucket = async (): Promise<void> => {
	const { protocol, host } = new URL(env.endpoint as string);
	const url = await presign({
		method: 'PUT',
		host,
		protocol,
		path: `/${env.bucket}`,
		region: env.region,
		accessKeyId: env.accessKeyId as string,
		secretAccessKey: env.secretAccessKey as string,
		expiresIn: 60,
	});
	// Retried, because this doubles as the readiness gate. A freshly started
	// server answers on its port before it can serve objects, so the shell
	// harness cannot tell when it is truly up - but a signed PUT that succeeds
	// proves it, and proves the credentials work, in one request.
	let last = '';
	for (let attempt = 0; attempt < 30; attempt++) {
		if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 1000));
		try {
			const response = await fetch(url, { method: 'PUT' });
			// 409 is BucketAlreadyExists / BucketAlreadyOwnedByYou, the state we wanted.
			if (response.ok || response.status === 409) return;
			last = `${response.status} ${await response.text().catch(() => '')}`;
			// A rejected signature will not start working; retrying only hides it.
			if (response.status === 403) break;
		} catch (error) {
			last = String((error as Error)?.message ?? error);
		}
	}
	throw new Error(`could not create bucket "${env.bucket}" at ${env.endpoint}: ${last}`);
};

describe.skipIf(!configured)('S3 round trip against a live server', () => {
	let storage: S3;
	const keys: string[] = [];

	beforeAll(async () => {
		await ensureBucket();
		storage = MinIO({
			endpoint: env.endpoint as string,
			accessKeyId: env.accessKeyId as string,
			secretAccessKey: env.secretAccessKey as string,
			bucket: env.bucket as string,
			region: env.region,
			prefix: 'it',
		});
	});

	// The target may be a real bucket, so leave nothing in it.
	afterAll(() => Promise.all(keys.map(key => storage.deleteObject(key))));

	it('uploads bytes that read back byte-for-byte identical', async () => {
		const bytes = makeBytes(4096);
		const ticket = await storage.createUploadTicket({
			fileName: 'roundtrip.bin',
			contentType: 'application/octet-stream',
			size: bytes.byteLength,
		});
		keys.push(ticket.key);

		const uploaded = await put(ticket.url, ticket.headers, bytes);
		expect(uploaded.status, await uploaded.text().catch(() => '')).toBe(200);

		// A 200 only says the server accepted something. Read it back and compare,
		// or a signer that silently truncates still looks healthy.
		const downloadUrl = await storage.createDownloadUrl(ticket.key);
		const fetched = await fetch(downloadUrl);
		expect(fetched.status).toBe(200);
		expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(bytes);
		expect(fetched.headers.get('content-type')).toBe('application/octet-stream');
	});

	it('rejects a body longer than the size the ticket was signed for', async () => {
		// The security claim, tested against a real server rather than asserted.
		const ticket = await storage.createUploadTicket({
			fileName: 'short.bin',
			contentType: 'application/octet-stream',
			size: 100,
		});

		const response = await put(ticket.url, ticket.headers, makeBytes(5000));
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(response.status).toBeLessThan(500);
	});

	it('rejects a content type other than the one signed', async () => {
		const bytes = makeBytes(64);
		const ticket = await storage.createUploadTicket({
			fileName: 'typed.png',
			contentType: 'image/png',
			size: bytes.byteLength,
		});

		const response = await put(ticket.url, { ...ticket.headers, 'content-type': 'text/html' }, bytes);
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(response.status).toBeLessThan(500);
	});

	it('round-trips a key with characters that have to be encoded consistently', async () => {
		// The signed path and the plain object URL are encoded separately, so a
		// mismatch here addresses a different object than the one signed.
		const bytes = makeBytes(32);
		const ticket = await storage.createUploadTicket({
			fileName: 'awkward name (1)+&.bin',
			contentType: 'application/octet-stream',
			size: bytes.byteLength,
			key: 'it/awkward name (1)+&.bin',
		});
		keys.push(ticket.key);

		expect((await put(ticket.url, ticket.headers, bytes)).status).toBe(200);
		const fetched = await fetch(await storage.createDownloadUrl(ticket.key));
		expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(bytes);
	});

	it('deletes an object, and deleting it twice is still success', async () => {
		const bytes = makeBytes(16);
		const ticket = await storage.createUploadTicket({
			fileName: 'doomed.bin',
			contentType: 'application/octet-stream',
			size: bytes.byteLength,
		});
		expect((await put(ticket.url, ticket.headers, bytes)).status).toBe(200);

		await storage.deleteObject(ticket.key);
		expect((await fetch(await storage.createDownloadUrl(ticket.key))).status).toBe(404);
		await expect(storage.deleteObject(ticket.key)).resolves.toBeUndefined();
	});

	it('refuses a presigned URL once it has expired', async () => {
		const bytes = makeBytes(16);
		const ticket = await storage.createUploadTicket({
			fileName: 'expired.bin',
			contentType: 'application/octet-stream',
			size: bytes.byteLength,
			expiresIn: 1,
		});
		await new Promise(resolve => setTimeout(resolve, 1500));

		const response = await put(ticket.url, ticket.headers, bytes);
		expect(response.status).toBe(403);
	});
});
