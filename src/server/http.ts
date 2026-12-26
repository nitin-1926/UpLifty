/** Long enough for a slow provider, short enough to beat a platform kill. */
const PROVIDER_TIMEOUT_MS = 15_000;

/**
 * `fetch` with a deadline, for the calls this server makes to a provider.
 * Without one, a provider that accepts the connection and stalls hangs the
 * ticket route until the platform kills it, and no UpliftyError is ever thrown.
 */
export const providerFetch = (url: string, init: RequestInit): Promise<Response> =>
	fetch(url, { ...init, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
