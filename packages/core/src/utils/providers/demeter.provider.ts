import { UTxO } from '../../types/cardano'
import { IFetcher } from '../../types/wallet/fetcher'
import { ISubmitter } from '../../types/wallet/submitter'
import { toBytes } from './../parser'
import { BlockfrostProvider, BlockfrostProviderConfig } from './blockfrost.provider'
import { ProviderHttpError } from './errors'

type DemeterSupportedNetworks = 'mainnet' | 'preprod' | 'preview'

export interface DemeterProviderConfig {
	/**
	 * Demeter API key
	 * @description Your Demeter API key. Sent via the `dmtr-api-key` header, never placed in the URL.
	 * @example 'blockfrost102lx3ckhzvkjjh7677g'
	 */
	authToken: string
	network: DemeterSupportedNetworks
	/**
	 * Override the base URL.
	 * @default `https://{network}.blockfrost-m1.dmtr.host`
	 */
	baseURL?: string
	/**
	 * @deprecated Ignored. The Demeter endpoint has no `/api/v{n}` prefix.
	 */
	apiVersion?: number
	/**
	 * Caching options
	 * @description Options for caching responses to reduce the number of API calls.
	 * @default { enabled: false, maxSize: 100, ttl: 300000 } (5 minutes)
	 */
	cachingOptions?: BlockfrostProviderConfig['cachingOptions']
}

const PAGE_SIZE = 100
const MAX_BODY_LENGTH = 1000

const stringifyBody = (data: unknown): string => {
	if (data === undefined || data === null) return ''
	const text = typeof data === 'string' ? data : JSON.stringify(data)
	return (text ?? '').slice(0, MAX_BODY_LENGTH)
}

/**
 * Provider for Demeter's Blockfrost-compatible hosted endpoints.
 *
 * The API key is sent in the `dmtr-api-key` header, so the URL is not a secret.
 * Default endpoint: `https://{network}.blockfrost-m1.dmtr.host`
 *
 * Error handling differs from {@link BlockfrostProvider}:
 * - `fetchAddressUTxOs` returns `[]` only on 404 (address never seen on chain). Any other failure
 *   (401/403, 429, 5xx, timeout) throws a {@link ProviderHttpError}.
 * - `submitTx` throws a {@link ProviderHttpError} with the HTTP status and a truncated body.
 *   Note that Demeter answers 500 `Something went wrong` for mempool failures (duplicate tx,
 *   double-spend, missing input), so callers should re-check `GET /txs/{hash}` on 500.
 *
 * @example
 * ```ts
 * const provider = new DemeterProvider({ authToken: 'blockfrost102lx3ckhzvkjjh7677g', network: 'mainnet' })
 * ```
 *
 * @see https://demeter.run/docs/blockfrost
 */
export class DemeterProvider extends BlockfrostProvider {
	constructor(config: DemeterProviderConfig) {
		super({
			apiKey: config.authToken,
			network: config.network,
			baseURL: config.baseURL ?? `https://${config.network}.blockfrost-m1.dmtr.host`,
			headers: { 'dmtr-api-key': config.authToken },
			cachingOptions: config.cachingOptions
		})
		this.fetcher = this.buildDemeterFetcher()
		this.submitter = this.buildDemeterSubmitter()
	}

	private toHttpError(action: string, error: any): ProviderHttpError {
		if (error instanceof ProviderHttpError) return error
		const status: number | undefined = error?.response?.status
		return new ProviderHttpError(
			`${action} failed (${status ?? error?.code ?? 'unknown'})`,
			status,
			stringifyBody(error?.response?.data)
		)
	}

	private buildDemeterFetcher(): IFetcher {
		const fetchAddressUTxOs = async (address: string, asset?: string): Promise<UTxO[]> => {
			const url = `/addresses/${address}/utxos${asset ? `/${asset}` : ''}`
			const result: UTxO[] = []

			for (let page = 1; ; page++) {
				let data: any
				try {
					const res = await this._axiosInstance.get(url, { params: { page, count: PAGE_SIZE, order: 'asc' } })
					if (res.status === 404) return page === 1 ? [] : result
					if (res.status !== 200) {
						throw new ProviderHttpError(`fetchAddressUTxOs failed (${res.status})`, res.status, stringifyBody(res.data))
					}
					data = res.data
				} catch (error: any) {
					// 404 means the address has never appeared on chain
					if (error?.response?.status === 404) return page === 1 ? [] : result
					throw this.toHttpError('fetchAddressUTxOs', error)
				}

				if (!Array.isArray(data) || data.length === 0) return result
				result.push(...this.toUTxO(data))
				if (data.length < PAGE_SIZE) return result
			}
		}
		return {
			fetchAddressUTxOs,
			fetchUTxOsByRef: refs => this.resolveOutRefs(refs, (action, error) => this.toHttpError(action, error))
		}
	}

	private buildDemeterSubmitter(): ISubmitter {
		const submitTx = async (txHex: string): Promise<string> => {
			try {
				const headers = { 'Content-Type': 'application/cbor' }
				const { data, status } = await this._axiosInstance.post('tx/submit', toBytes(txHex), { headers })
				if (status === 200 || status === 202) return data
				throw new ProviderHttpError(`submitTx failed (${status})`, status, stringifyBody(data))
			} catch (error) {
				throw this.toHttpError('submitTx', error)
			}
		}
		return { submitTx }
	}
}
