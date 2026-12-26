/**
 * React bindings. `react` is an optional peer dependency - importing this
 * module is the only thing that pulls it in, so non-React consumers of
 * `uplifty` carry none of it.
 *
 * @packageDocumentation
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Uplifty, type UpliftyOptions, type UploadAllOptions, type UploadOptions } from '../client';
import { UpliftyError, isUpliftyError } from '../errors';
import type { ProgressEvent, UploadResult } from '../types';

export interface UseUploadResult {
	/** Uploads one file. Resolves to the result, or throws an `UpliftyError`. */
	upload: (file: File, options?: UploadOptions) => Promise<UploadResult>;
	/** Uploads many files with the configured concurrency. */
	uploadAll: (files: File[], options?: UploadAllOptions) => Promise<UploadResult[]>;
	/** Cancels whatever is in flight. Safe to call when idle. */
	abort: () => void;
	/** Clears progress, error and results without cancelling. */
	reset: () => void;
	/** Aggregate progress, 0-100. */
	progress: number;
	/** Detailed byte counts, or null before the first tick. */
	progressEvent: ProgressEvent | null;
	isUploading: boolean;
	error: UpliftyError | null;
	/** Results of the most recent successful call. */
	results: UploadResult[];
}

/**
 * Wraps the core client in React state.
 *
 * `options` is read fresh on every call, so passing an inline object literal is
 * fine - there is nothing to memoize and no stale-closure trap.
 *
 * @example
 * ```tsx
 * const { upload, progress, isUploading, error } = useUpload({
 *   getTicket: '/api/upload-ticket',
 * });
 * ```
 */
export const useUpload = (options: UpliftyOptions): UseUploadResult => {
	const optionsRef = useRef(options);
	optionsRef.current = options;

	const controllerRef = useRef<AbortController | null>(null);
	const mountedRef = useRef(true);

	const [progressEvent, setProgressEvent] = useState<ProgressEvent | null>(null);
	const [isUploading, setIsUploading] = useState(false);
	const [error, setError] = useState<UpliftyError | null>(null);
	const [results, setResults] = useState<UploadResult[]>([]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			// Do not leave a request running against an unmounted component.
			controllerRef.current?.abort();
		};
	}, []);

	/** Shared prologue/epilogue for both upload paths. */
	const run = useCallback(
		async <T>(
			operation: (client: Uplifty, signal: AbortSignal, onProgress: (p: ProgressEvent) => void) => Promise<T>,
			collect: (value: T) => UploadResult[],
			externalSignal?: AbortSignal,
		): Promise<T> => {
			controllerRef.current?.abort();
			const controller = new AbortController();
			controllerRef.current = controller;

			// A caller-supplied signal is chained onto the hook's controller
			// rather than replacing it. Replacing it meant `abort()` and the
			// unmount cleanup silently controlled nothing whenever a caller
			// passed their own signal.
			const onExternalAbort = (): void => controller.abort();
			if (externalSignal?.aborted) controller.abort();
			else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

			// Every write after the first await must check this. Starting a new
			// upload aborts the previous one, whose rejection then lands a
			// microtask later - and without this guard it would overwrite the
			// new call's state, leaving `isUploading: false` mid-flight and an
			// `aborted` error sitting next to a successful result.
			const isCurrent = (): boolean => mountedRef.current && controllerRef.current === controller;

			if (mountedRef.current) {
				setIsUploading(true);
				setError(null);
				setProgressEvent(null);
			}

			try {
				// Constructed per call rather than memoized: it is a pure object with
				// no I/O, and this makes stale options structurally impossible. Inside
				// the try because it throws on bad options, and `isUploading` is
				// already true by now.
				const client = new Uplifty(optionsRef.current);
				const value = await operation(client, controller.signal, p => {
					if (isCurrent()) setProgressEvent(p);
				});
				if (isCurrent()) setResults(collect(value));
				return value;
			} catch (caught) {
				const upliftyError = isUpliftyError(caught)
					? caught
					: new UpliftyError('upload', (caught as Error)?.message ?? 'Upload failed', { cause: caught });
				if (isCurrent()) setError(upliftyError);
				throw upliftyError;
			} finally {
				if (isCurrent()) setIsUploading(false);
				if (controllerRef.current === controller) controllerRef.current = null;
				// `once` only cleans up if it fires; a page-long signal never does.
				externalSignal?.removeEventListener('abort', onExternalAbort);
			}
		},
		[],
	);

	const upload = useCallback(
		(file: File, callOptions: UploadOptions = {}) =>
			run(
				(client, signal, onProgress) =>
					client.upload(file, {
						...callOptions,
						signal,
						// Both run: the hook needs it to drive `progress`, and
						// silently dropping the caller's was a trap, since the
						// option is part of the documented `UploadOptions`.
						onProgress: progress => {
							onProgress(progress);
							callOptions.onProgress?.(progress);
						},
					}),
				result => [result],
				callOptions.signal,
			),
		[run],
	);

	const uploadAll = useCallback(
		(files: File[], callOptions: UploadAllOptions = {}) =>
			run(
				(client, signal, onProgress) =>
					client.uploadAll(files, {
						...callOptions,
						signal,
						onProgress: progress => {
							onProgress(progress);
							callOptions.onProgress?.(progress);
						},
					}),
				uploaded => uploaded,
				callOptions.signal,
			),
		[run],
	);

	const abort = useCallback(() => controllerRef.current?.abort(), []);

	const reset = useCallback(() => {
		setProgressEvent(null);
		setError(null);
		setResults([]);
	}, []);

	return {
		upload,
		uploadAll,
		abort,
		reset,
		progress: progressEvent?.percent ?? 0,
		progressEvent,
		isUploading,
		error,
		results,
	};
};

export type { UpliftyOptions, UploadOptions, UploadAllOptions } from '../client';
export { UpliftyError, isUpliftyError } from '../errors';
export type { UploadResult, ProgressEvent, UploadTicket } from '../types';
