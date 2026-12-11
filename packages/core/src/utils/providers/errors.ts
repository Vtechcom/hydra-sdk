/**
 * Error thrown by providers when an HTTP request fails.
 * Carries only the status and a truncated body, never the request config or headers (which may hold API keys).
 */
export class ProviderHttpError extends Error {
	constructor(
		message: string,
		readonly status?: number,
		readonly body?: string
	) {
		super(message)
		this.name = 'ProviderHttpError'
	}
}
