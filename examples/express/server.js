/**
 * Express ticket endpoint.
 *
 *   npm install express uplifty
 *   node server.js
 */
import express from 'express';
import { S3, isUpliftyError } from 'uplifty/server';

const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
	region: process.env.S3_REGION ?? 'us-east-1',
	bucket: process.env.S3_BUCKET,
	maxSize: 25 * 1024 * 1024,
	allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
	expiresIn: 300,
});

const app = express();
app.use(express.json());

/** Replace with your real session handling. */
const requireUser = (request, response, next) => {
	const userId = request.header('x-demo-user');
	if (!userId) return response.status(401).json({ error: 'Unauthorized' });
	request.userId = userId;
	next();
};

app.post('/api/upload', requireUser, async (request, response) => {
	try {
		const ticket = await storage.createUploadTicket({
			fileName: request.body.fileName,
			contentType: request.body.contentType,
			size: request.body.size,

			// Scoping keys per user is what stops one user overwriting another's
			// objects. Never let the client choose the prefix.
			prefix: `users/${request.userId}/`,
		});

		response.json(ticket);
	} catch (error) {
		if (isUpliftyError(error) && error.code === 'validation') {
			return response.status(400).json({ error: error.message });
		}
		// Do not leak internal messages - they can describe your bucket layout.
		response.status(500).json({ error: 'Could not create upload' });
	}
});

/** Presigned read URL, for objects in a private bucket. */
app.get('/api/download', requireUser, async (request, response) => {
	const key = String(request.query.key ?? '');
	if (!key.startsWith(`users/${request.userId}/`)) {
		return response.status(403).json({ error: 'Forbidden' });
	}
	response.json({ url: await storage.createDownloadUrl(key, 60) });
});

app.listen(3000, () => console.log('http://localhost:3000'));
