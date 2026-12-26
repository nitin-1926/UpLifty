'use client';

/**
 * Client component pairing with `route.ts`.
 *
 * Note what is absent: no credentials, no provider name, no bucket. Switching
 * from S3 to R2 is a change in `route.ts` alone - this file does not move.
 */
import { useUpload } from 'uplifty/react';
import type { UploadResult } from 'uplifty';

export function UploadButton({ onUploaded }: { onUploaded?: (result: UploadResult) => void }) {
	const { upload, progress, isUploading, error, abort } = useUpload({
		getTicket: '/api/upload',

		// Mirrors the server limits so users get an instant error instead of a
		// round trip. The server is the boundary that actually enforces them.
		maxSize: 25 * 1024 * 1024,
		allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
	});

	const handleChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = ''; // let the same file be picked again after a failure
		if (!file) return;

		try {
			onUploaded?.(await upload(file));
		} catch {
			// `error` below already holds it; rethrowing would be an unhandled rejection.
		}
	};

	return (
		<div>
			<input type="file" onChange={handleChange} disabled={isUploading} />

			{isUploading && (
				<div>
					<progress value={progress} max={100} />
					<span>{progress}%</span>
					<button type="button" onClick={abort}>
						Cancel
					</button>
				</div>
			)}

			{error && error.code !== 'aborted' && <p role="alert">{error.message}</p>}
		</div>
	);
}
