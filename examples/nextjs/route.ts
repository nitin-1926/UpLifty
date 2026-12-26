/**
 * Next.js App Router ticket endpoint.
 *
 * Place at `app/api/upload/route.ts`.
 *
 * Runs on the edge runtime as well - the signer uses WebCrypto, not Node
 * built-ins. Add `export const runtime = 'edge'` if you want that.
 */
import { S3, isUpliftyError } from 'uplifty/server';
import type { NextRequest } from 'next/server';

const storage = new S3({
	// Server-only variables. A NEXT_PUBLIC_ prefix here would put your secret
	// key in the client bundle, which is the exact mistake Uplifty 1.x made.
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: process.env.S3_REGION ?? 'us-east-1',
	bucket: process.env.S3_BUCKET!,

	maxSize: 25 * 1024 * 1024,
	allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
	expiresIn: 300,
});

export async function POST(request: NextRequest) {
	const session = await auth(); // your auth
	if (!session) {
		return Response.json({ error: 'Unauthorized' }, { status: 401 });
	}

	try {
		const body = await request.json();
		const ticket = await storage.createUploadTicket({
			fileName: body.fileName,
			contentType: body.contentType,
			size: body.size,
			prefix: `users/${session.user.id}/`,
		});

		return Response.json(ticket);
	} catch (error) {
		if (isUpliftyError(error) && error.code === 'validation') {
			return Response.json({ error: error.message }, { status: 400 });
		}
		return Response.json({ error: 'Could not create upload' }, { status: 500 });
	}
}

declare function auth(): Promise<{ user: { id: string } } | null>;
