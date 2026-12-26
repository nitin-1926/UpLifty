/**
 * The whole server half in one file: Node's built-in HTTP server, no framework.
 *
 *   npm install uplifty
 *   node server.mjs
 *   open http://localhost:3000
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { S3 } from 'uplifty/server';

const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
	region: process.env.S3_REGION ?? 'us-east-1',
	bucket: process.env.S3_BUCKET,

	// These are the real limits. The browser has its own copy purely so users
	// get an instant error, but anyone can bypass those.
	maxSize: 10 * 1024 * 1024,
	allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
	prefix: 'uploads/',
	expiresIn: 300,
});

const readJson = async request => {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	return JSON.parse(Buffer.concat(chunks).toString());
};

createServer(async (request, response) => {
	if (request.method === 'POST' && request.url === '/api/upload') {
		// Authenticate here. Without a check, this is an open upload endpoint.
		try {
			const body = await readJson(request);
			// Fields are listed explicitly, never spread. Passing the body
			// straight through would let a client supply its own `key` and
			// overwrite another user's object, or its own `expiresIn`.
			const ticket = await storage.createUploadTicket({
				fileName: body.fileName,
				contentType: body.contentType,
				size: body.size,
			});
			response.writeHead(200, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify(ticket));
		} catch (error) {
			// `validation` means the client sent something disallowed; anything
			// else is our problem, and its message should not reach the client.
			const status = error.code === 'validation' ? 400 : 500;
			response.writeHead(status, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ error: status === 400 ? error.message : 'Could not create upload' }));
		}
		return;
	}

	response.writeHead(200, { 'Content-Type': 'text/html' });
	response.end(await readFile(new URL('./index.html', import.meta.url)));
}).listen(3000, () => console.log('http://localhost:3000'));
