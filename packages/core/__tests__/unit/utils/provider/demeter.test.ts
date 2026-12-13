import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DemeterProvider, DemeterProviderConfig } from '../../../../src/utils/providers/demeter.provider'
import { ProviderHttpError } from '../../../../src/utils/providers/errors'

// DemeterProvider differs from BlockfrostProvider in its endpoint, auth header and error handling.

const { mockGet, mockPost, mockCreate } = vi.hoisted(() => {
	const mockGet = vi.fn()
	const mockPost = vi.fn()
	const mockCreate = vi.fn(() => ({ get: mockGet, post: mockPost }))
	return { mockGet, mockPost, mockCreate }
})

vi.mock('axios', () => ({
	default: {
		create: mockCreate
	}
}))

const config: DemeterProviderConfig = {
	authToken: 'blockfrost102lx3ckhzvkjjh7677g',
	network: 'mainnet'
}

const utxo = {
	address: 'addr1qp6ew9rwqwkjz7qeamdnusswmwz2trcghejdg4vhuwafau4d4a2eagwntdps020vc570z5rsqfcy9z4sa23yl7m8hhps86y5sz',
	tx_hash: '1d2e5b97f1cad7bea2b06144abc4974012fa786c9e7e5faddd03243b967a03f6',
	tx_index: 0,
	output_index: 0,
	amount: [{ unit: 'lovelace', quantity: '5000000' }],
	block: 'block123',
	data_hash: null,
	inline_datum: null,
	reference_script_hash: null
}

describe('DemeterProvider', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	describe('constructor', () => {
		it.each(['mainnet', 'preprod', 'preview'] as const)('uses the dmtr.host endpoint for %s', network => {
			new DemeterProvider({ ...config, network })

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({ baseURL: `https://${network}.blockfrost-m1.dmtr.host` })
			)
		})

		it('sends the key in the dmtr-api-key header and never in the URL', () => {
			new DemeterProvider(config)

			const options = (mockCreate.mock.calls[0] as any[])[0]
			expect(options.headers).toEqual({ 'dmtr-api-key': config.authToken })
			expect(options.baseURL).not.toContain(config.authToken)
		})

		it('allows overriding baseURL and ignores the deprecated apiVersion', () => {
			new DemeterProvider({ ...config, baseURL: 'https://custom.example.com', apiVersion: 1 })

			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://custom.example.com' }))
		})

		it('requires an auth token', () => {
			expect(() => new DemeterProvider({ ...config, authToken: '' })).toThrow(/Blockfrost API key is required/)
		})
	})

	describe('fetcher.fetchAddressUTxOs', () => {
		it('returns the UTxOs of an address', async () => {
			mockGet.mockResolvedValueOnce({ data: [utxo], status: 200 })

			const result = await new DemeterProvider(config).fetcher.fetchAddressUTxOs(utxo.address)

			expect(result).toHaveLength(1)
			expect(result[0].input.txHash).toBe(utxo.tx_hash)
			expect(result[0].output.amount).toEqual(utxo.amount)
		})

		it.each([
			['a 404 response', { data: null, status: 404 }, 'resolve'],
			['an axios rejection with 404', { response: { status: 404, data: {} } }, 'reject']
		] as const)('returns [] for %s', async (_name, reply, mode) => {
			mode === 'resolve' ? mockGet.mockResolvedValueOnce(reply) : mockGet.mockRejectedValueOnce(reply)

			expect(await new DemeterProvider(config).fetcher.fetchAddressUTxOs('addr1_unused')).toEqual([])
		})

		it.each([400, 401, 403, 429, 500])('throws ProviderHttpError on %i instead of returning []', async status => {
			mockGet.mockRejectedValueOnce({
				response: { status, data: '' },
				config: { headers: { 'dmtr-api-key': 'secret' } }
			})

			const error: any = await new DemeterProvider(config).fetcher.fetchAddressUTxOs('addr1_test').catch(e => e)

			expect(error).toBeInstanceOf(ProviderHttpError)
			expect(error.status).toBe(status)
			expect(JSON.stringify(error)).not.toContain('secret')
		})

		it('reports the error code when there is no HTTP response', async () => {
			mockGet.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }))

			await expect(new DemeterProvider(config).fetcher.fetchAddressUTxOs('addr1_test')).rejects.toThrow('ECONNABORTED')
		})

		it('does not return partial results when a later page fails', async () => {
			const page = Array.from({ length: 100 }, (_, i) => ({ ...utxo, output_index: i }))
			mockGet.mockResolvedValueOnce({ data: page, status: 200 })
			mockGet.mockRejectedValueOnce({ response: { status: 429, data: '' } })

			await expect(new DemeterProvider(config).fetcher.fetchAddressUTxOs('addr1_test')).rejects.toMatchObject({
				status: 429
			})
		})

		it('paginates until a short page', async () => {
			const page = Array.from({ length: 100 }, (_, i) => ({ ...utxo, output_index: i }))
			mockGet.mockResolvedValueOnce({ data: page, status: 200 })
			mockGet.mockResolvedValueOnce({ data: [utxo], status: 200 })

			expect(await new DemeterProvider(config).fetcher.fetchAddressUTxOs('addr1_test')).toHaveLength(101)
		})
	})

	describe('fetcher.fetchUTxOsByRef', () => {
		it('resolves outputs through /txs/{hash}/utxos', async () => {
			mockGet.mockResolvedValueOnce({
				data: { hash: utxo.tx_hash, outputs: [{ ...utxo, collateral: false }] },
				status: 200
			})

			const result = await new DemeterProvider(config).fetcher.fetchUTxOsByRef!([{ txHash: utxo.tx_hash, outputIndex: 0 }])

			expect(mockGet).toHaveBeenCalledWith(`/txs/${utxo.tx_hash}/utxos`)
			expect(result).toHaveLength(1)
			expect(result[0].output.amount).toEqual(utxo.amount)
		})

		it('throws ProviderHttpError on failures other than 404', async () => {
			mockGet.mockRejectedValueOnce({ response: { status: 403, data: { message: 'forbidden' } } })

			const promise = new DemeterProvider(config).fetcher.fetchUTxOsByRef!([{ txHash: utxo.tx_hash, outputIndex: 0 }])

			await expect(promise).rejects.toBeInstanceOf(ProviderHttpError)
			await expect(promise).rejects.toMatchObject({ status: 403 })
		})

		it('omits a transaction that returns 404', async () => {
			mockGet.mockRejectedValueOnce({ response: { status: 404 } })

			expect(
				await new DemeterProvider(config).fetcher.fetchUTxOsByRef!([{ txHash: utxo.tx_hash, outputIndex: 0 }])
			).toEqual([])
		})
	})

	describe('submitter.submitTx', () => {
		it('returns the tx hash and sends CBOR', async () => {
			mockPost.mockResolvedValueOnce({ data: 'f7867871', status: 200 })

			expect(await new DemeterProvider(config).submitter.submitTx('84a400d9')).toBe('f7867871')
			expect(mockPost).toHaveBeenCalledWith(
				'tx/submit',
				expect.any(Uint8Array),
				expect.objectContaining({ headers: { 'Content-Type': 'application/cbor' } })
			)
		})

		it('keeps the status and truncates the body of a rejected tx', async () => {
			mockPost.mockRejectedValueOnce({ response: { status: 400, data: { error: 'x'.repeat(5000) } } })

			const error: any = await new DemeterProvider(config).submitter.submitTx('84a4').catch(e => e)

			expect(error).toBeInstanceOf(ProviderHttpError)
			expect(error.status).toBe(400)
			expect(error.body).toHaveLength(1000)
		})

		it('surfaces the 500 text/plain of a mempool failure without logging or leaking the key', async () => {
			const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
			mockPost.mockRejectedValueOnce({
				response: { status: 500, data: 'Something went wrong' },
				config: { baseURL: 'https://x', headers: { 'dmtr-api-key': 'secret' } }
			})

			const error: any = await new DemeterProvider(config).submitter.submitTx('84a4').catch(e => e)

			expect(error.status).toBe(500)
			expect(error.body).toBe('Something went wrong')
			expect(spy).not.toHaveBeenCalled()
			expect(JSON.stringify(error)).not.toContain('secret')
			spy.mockRestore()
		})
	})
})
