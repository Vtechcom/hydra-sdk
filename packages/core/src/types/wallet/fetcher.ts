import type { UTxO } from '../cardano'

/** A transaction output reference (`txHash#outputIndex`). */
export type OutRef = {
	txHash: string
	outputIndex: number
}

export interface IFetcher {
	/**
	 * Fetch UTxOs for a specific address.
	 * @param address The address to fetch UTxOs for.
	 * @param asset The asset to filter UTxOs by (optional).
	 * @returns A promise that resolves to an array of UTxOs.
	 * @example
	 * ```typescript
	 * const utxos = await fetcher.fetchAddressUTxOs('addr_test1...');
	 * console.log(utxos);
	 * ```
	 */
	fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]>

	/**
	 * Fetch UTxOs by their output references (`txHash#outputIndex`).
	 *
	 * Optional so that existing custom fetchers keep compiling. `TxBuilder` uses it
	 * to resolve reference scripts (CIP-33) whose size was not supplied.
	 *
	 * - Outputs carrying a reference script must have `output.scriptRef` set.
	 * - References that do not exist are omitted from the result, not thrown.
	 * - Network or provider failures throw.
	 * - Outputs already spent may still be returned; callers must not rely on this
	 *   method to check that an output is unspent.
	 *
	 * @example
	 * ```typescript
	 * const [utxo] = await fetcher.fetchUTxOsByRef?.([{ txHash: 'abc...', outputIndex: 0 }]) ?? []
	 * ```
	 */
	fetchUTxOsByRef?(refs: OutRef[]): Promise<UTxO[]>
}
