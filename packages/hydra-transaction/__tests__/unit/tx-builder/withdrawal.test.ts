import { describe, it, expect, vi } from 'vitest'
import { CardanoWASM } from '@hydra-sdk/cardano-wasm'
import { DEFAULT_PROTOCOL_PARAMETERS, type IFetcher, type UTxO } from '@hydra-sdk/core'
import { TxBuilder } from '../../../src/tx-builder'
import {
	ADDRESS,
	ALWAYS_SUCCEEDS_V3,
	ALWAYS_SUCCEEDS_V3_HASH,
	ALWAYS_SUCCEEDS_V3_SIZE,
	OTHER_ADDRESS,
	REWARD_ADDRESS,
	SCRIPT_ADDRESS,
	SCRIPT_REWARD_ADDRESS,
	alwaysSucceedsHash,
	fee,
	intRedeemer,
	lovelace,
	minFee,
	mockEvaluator,
	recomputeScriptDataHashV3,
	ref,
	scriptRewardAddress,
	sumInputs,
	sumOutputs,
	txHash,
	utxo,
	withTx
} from '../../helpers/fixtures'

const REF = { txHash: txHash('e'), outputIndex: 0 }
const REF_UTXO: UTxO = {
	input: REF,
	output: {
		address: ADDRESS,
		amount: lovelace(10_000_000),
		scriptRef: { scriptCbor: ALWAYS_SUCCEEDS_V3, version: 'V3' }
	}
}

/** Hydra-mode skeleton: one key input paying one output at fee 0, with collateral for scripts. */
const hydra = (options: ConstructorParameters<typeof TxBuilder>[0] = {}) =>
	new TxBuilder({ isHydra: true, ...options })
		.txIn(txHash('a'), 0, lovelace(5_000_000), ADDRESS)
		.txOut(OTHER_ADDRESS, lovelace(5_000_000))
		.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
		.setFee('0')

/** L1 skeleton: coin selection over FUND with change back to ADDRESS. */
const FUND = utxo(txHash('a'), 0, lovelace(20_000_000))
const balanced = (options: ConstructorParameters<typeof TxBuilder>[0] = {}) =>
	new TxBuilder(options)
		.setInputs([FUND])
		.txOut(OTHER_ADDRESS, lovelace(2_000_000))
		.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
		.changeAddress(ADDRESS)

const redeemerInts = (tx: { witness_set: { redeemers?: unknown[] | null } }) =>
	(tx.witness_set.redeemers as Array<{ tag: string; index: string; data: string }>).map(r => ({
		tag: r.tag,
		index: r.index,
		data: JSON.parse(r.data)
	}))

const fetcherOf = (utxos: UTxO[]) => {
	const fetchUTxOsByRef = vi.fn(async (refs: Array<{ txHash: string; outputIndex: number }>) =>
		utxos.filter(u => refs.some(r => r.txHash === u.input.txHash && r.outputIndex === u.input.outputIndex))
	)
	const fetcher: IFetcher = { fetchAddressUTxOs: vi.fn(async () => []), fetchUTxOsByRef }
	return { fetcher, fetchUTxOsByRef }
}

describe('withdrawal() — staging checks', () => {
	it.each([
		['a payment address', ADDRESS, /is not a reward \(stake\) address/],
		['garbage', 'stake_test1notanaddress', /invalid address/]
	])('rejects %s instead of silently dropping the withdrawal', (_name, address, error) => {
		expect(() => new TxBuilder().withdrawal(address, '0')).toThrow(error)
	})

	it.each(['-1', '1.5', 'abc', ''])('rejects the amount %j', amount => {
		expect(() => new TxBuilder().withdrawal(REWARD_ADDRESS, amount)).toThrow(/non-negative integer/)
	})

	it('rejects the same reward address twice', () => {
		expect(() => new TxBuilder().withdrawal(REWARD_ADDRESS, '1').withdrawal(REWARD_ADDRESS, '2')).toThrow(/already added/)
	})

	it.each([
		['withdrawalScript', (b: TxBuilder) => b.withdrawalScript(ALWAYS_SUCCEEDS_V3)],
		['withdrawalTxInReference', (b: TxBuilder) => b.withdrawalTxInReference(REF.txHash, 0, 10)],
		['withdrawalRedeemerValue', (b: TxBuilder) => b.withdrawalRedeemerValue(intRedeemer(1))]
	])('%s() needs a withdrawal() first', (method, call) => {
		expect(() => call(new TxBuilder())).toThrow(new RegExp(`before ${method}`))
	})

	it('accepts only one script source per withdrawal', () => {
		expect(() =>
			new TxBuilder()
				.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
				.withdrawalScript(ALWAYS_SUCCEEDS_V3)
				.withdrawalTxInReference(REF.txHash, 0, 10)
		).toThrow(/either withdrawalScript\(\) or withdrawalTxInReference\(\)/)
		expect(() =>
			new TxBuilder()
				.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
				.withdrawalTxInReference(REF.txHash, 0, 10)
				.withdrawalScript(ALWAYS_SUCCEEDS_V3)
		).toThrow(/either withdrawalScript\(\) or withdrawalTxInReference\(\)/)
	})
})

describe('withdrawal() — key credential', () => {
	it('adds a key-hash withdrawal without witness scripts or redeemers', async () => {
		await withTx(hydra().withdrawal(REWARD_ADDRESS, '1500000'), tx => {
			expect(tx.body.withdrawals).toEqual({ [REWARD_ADDRESS]: '1500000' })
			expect(tx.witness_set.redeemers).toBeNull()
			expect(tx.body.script_data_hash).toBeNull()
		})
	})

	it.each([
		['a script', (b: TxBuilder) => b.withdrawalScript(ALWAYS_SUCCEEDS_V3)],
		['a redeemer', (b: TxBuilder) => b.withdrawalRedeemerValue(intRedeemer(1))]
	])('refuses %s on a key credential', async (_name, attach) => {
		await expect(attach(hydra().withdrawal(REWARD_ADDRESS, '0')).complete()).rejects.toThrow(/credential is a key hash/)
	})
})

describe('script withdrawal — embedded script', () => {
	it('builds withdraw-zero: withdrawal, script witness, REWARD redeemer and script_data_hash', async () => {
		const builder = hydra()
			.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
			.withdrawalScript(ALWAYS_SUCCEEDS_V3, 'V3')
			.withdrawalRedeemerValue(intRedeemer(42))

		await withTx(builder, (tx, raw) => {
			expect(tx.body.withdrawals).toEqual({ [SCRIPT_REWARD_ADDRESS]: '0' })
			expect(tx.witness_set.plutus_scripts).toHaveLength(1)
			expect(redeemerInts(tx)).toEqual([{ tag: 'Reward', index: '0', data: { int: 42 } }])
			expect(tx.body.script_data_hash).toBe(recomputeScriptDataHashV3(raw))
		})
	})

	it.each(['V1', 'V2', 'V3'] as const)('supports Plutus %s', async version => {
		const address = scriptRewardAddress(alwaysSucceedsHash(version))
		await withTx(hydra().withdrawal(address, '0').withdrawalScript(ALWAYS_SUCCEEDS_V3, version), tx => {
			expect(tx.body.withdrawals).toEqual({ [address]: '0' })
			expect(tx.witness_set.plutus_scripts).toHaveLength(1)
			expect(tx.witness_set.redeemers?.map(r => r.tag)).toEqual(['Reward'])
		})
	})

	it('defaults the redeemer to an empty constructor', async () => {
		await withTx(hydra().withdrawal(SCRIPT_REWARD_ADDRESS, '0').withdrawalScript(ALWAYS_SUCCEEDS_V3), tx => {
			expect(redeemerInts(tx)).toEqual([{ tag: 'Reward', index: '0', data: { constructor: 0, fields: [] } }])
		})
	})

	it('accepts the single-wrapped script CBOR (e.g. Aiken compiledCode)', async () => {
		const singleWrapped = ALWAYS_SUCCEEDS_V3.slice(2) // drop the outer 46 bytestring header
		await withTx(hydra().withdrawal(SCRIPT_REWARD_ADDRESS, '0').withdrawalScript(singleWrapped), tx => {
			expect(tx.body.withdrawals).toEqual({ [SCRIPT_REWARD_ADDRESS]: '0' })
		})
	})

	it('rejects a script whose hash is not the reward credential', async () => {
		const builder = hydra().withdrawal(SCRIPT_REWARD_ADDRESS, '0').withdrawalScript(ALWAYS_SUCCEEDS_V3, 'V2')
		await expect(builder.complete()).rejects.toThrow(/does not match the expected hash/)
	})

	it('rejects a script credential with no script attached', async () => {
		await expect(hydra().withdrawal(SCRIPT_REWARD_ADDRESS, '0').complete()).rejects.toThrow(
			new RegExp(`credential is a script \\(${ALWAYS_SUCCEEDS_V3_HASH}\\)`)
		)
	})

	it('orders REWARD redeemers like the withdrawals map, whatever the call order', async () => {
		const addressOf = (v: 'V1' | 'V2' | 'V3') => scriptRewardAddress(alwaysSucceedsHash(v))
		const n = { V1: 1, V2: 2, V3: 3 }
		const builder = hydra()
		for (const v of ['V2', 'V1', 'V3'] as const) {
			builder
				.withdrawal(addressOf(v), '0')
				.withdrawalScript(ALWAYS_SUCCEEDS_V3, v)
				.withdrawalRedeemerValue(intRedeemer(n[v]))
		}
		await withTx(builder, tx => {
			const keys = Object.keys(tx.body.withdrawals!)
			expect(keys).toHaveLength(3)
			const byIndex = redeemerInts(tx).sort((a, b) => Number(a.index) - Number(b.index))
			const versionOf = (address: string) => (['V1', 'V2', 'V3'] as const).find(v => addressOf(v) === address)!
			expect(byIndex.map(r => r.data.int)).toEqual(keys.map(k => n[versionOf(k)]))
		})
	})

	it('combines withdraw-zero with a script spend and a Plutus mint', async () => {
		const tok = Buffer.from('tok').toString('hex')
		const builder = new TxBuilder({ isHydra: true })
			.txIn(txHash('b'), 1, lovelace(5_000_000), SCRIPT_ADDRESS)
			.txInScript(ALWAYS_SUCCEEDS_V3)
			.txInRedeemerValue(intRedeemer(1, 'SPEND'))
			.mint('1', ALWAYS_SUCCEEDS_V3_HASH, 'tok')
			.mintingScript({ type: 'PlutusV3', scriptCborHex: ALWAYS_SUCCEEDS_V3 })
			.mintRedeemerValue(intRedeemer(2, 'MINT'))
			.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
			.withdrawalScript(ALWAYS_SUCCEEDS_V3)
			.withdrawalRedeemerValue(intRedeemer(3))
			.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
			.txOut(ADDRESS, [...lovelace(5_000_000), { unit: ALWAYS_SUCCEEDS_V3_HASH + tok, quantity: '1' }])
			.setFee('0')

		await withTx(builder, (tx, raw) => {
			expect(
				redeemerInts(tx)
					.map(r => [r.tag, r.data.int])
					.sort()
			).toEqual([
				['Mint', 2],
				['Reward', 3],
				['Spend', 1]
			])
			expect(tx.body.script_data_hash).toBe(recomputeScriptDataHashV3(raw))
		})
	})

	it('balances an L1 build and pays for the script execution', async () => {
		const builder = balanced()
			.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
			.withdrawalScript(ALWAYS_SUCCEEDS_V3)
			.withdrawalRedeemerValue(intRedeemer(7))

		await withTx(builder, (tx, raw) => {
			expect(tx.body.withdrawals).toEqual({ [SCRIPT_REWARD_ADDRESS]: '0' })
			expect(sumInputs(tx, [FUND])).toBe(sumOutputs(tx) + fee(tx))
			expect(fee(tx)).toBeGreaterThanOrEqual(minFee(raw))
			expect(tx.body.script_data_hash).toBe(recomputeScriptDataHashV3(raw))
		})
	})
})

describe('script withdrawal — reference script (CIP-33)', () => {
	const withRef = (info?: Parameters<TxBuilder['withdrawalTxInReference']>[2], options = {}) =>
		hydra(options)
			.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
			.withdrawalTxInReference(REF.txHash, REF.outputIndex, info)
			.withdrawalRedeemerValue(intRedeemer(5))

	it.each([
		['the size', ALWAYS_SUCCEEDS_V3_SIZE],
		['the script CBOR', { scriptCbor: ALWAYS_SUCCEEDS_V3 }],
		['the reference UTxO', REF_UTXO]
	] as const)('reads the script from the reference input given %s', async (_name, info) => {
		await withTx(withRef(info), (tx, raw) => {
			expect(tx.body.reference_inputs?.map(ref)).toEqual([`${REF.txHash}#0`])
			expect(tx.witness_set.plutus_scripts ?? []).toHaveLength(0)
			expect(redeemerInts(tx)).toEqual([{ tag: 'Reward', index: '0', data: { int: 5 } }])
			expect(tx.body.script_data_hash).toBe(recomputeScriptDataHashV3(raw))
		})
	})

	it('resolves the script through fetcher.fetchUTxOsByRef when no info is given', async () => {
		const { fetcher, fetchUTxOsByRef } = fetcherOf([REF_UTXO])
		await withTx(withRef(undefined, { fetcher }), tx => {
			expect(tx.body.reference_inputs?.map(ref)).toEqual([`${REF.txHash}#0`])
		})
		expect(fetchUTxOsByRef).toHaveBeenCalledTimes(1)
		expect(fetchUTxOsByRef).toHaveBeenCalledWith([REF])
	})

	it('asks the fetcher once for a reference shared by a spend and a withdrawal', async () => {
		const { fetcher, fetchUTxOsByRef } = fetcherOf([REF_UTXO])
		const builder = new TxBuilder({ isHydra: true, fetcher })
			.txIn(txHash('b'), 1, lovelace(5_000_000), SCRIPT_ADDRESS)
			.spendingTxInReference(REF.txHash, REF.outputIndex)
			.txInRedeemerValue(intRedeemer(1, 'SPEND'))
			.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
			.withdrawalTxInReference(REF.txHash, REF.outputIndex)
			.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
			.txOut(ADDRESS, lovelace(5_000_000))
			.setFee('0')

		await withTx(builder, tx => {
			expect(tx.body.reference_inputs?.map(ref)).toEqual([`${REF.txHash}#0`])
			expect(
				redeemerInts(tx)
					.map(r => r.tag)
					.sort()
			).toEqual(['Reward', 'Spend'])
		})
		expect(fetchUTxOsByRef).toHaveBeenCalledTimes(1)
		expect(fetchUTxOsByRef).toHaveBeenCalledWith([REF])
	})

	it('explains how to supply the size when it cannot be determined', async () => {
		await expect(withRef().complete()).rejects.toThrow(/Cannot determine the size of reference script\(s\) e+#0/)
		const { fetchUTxOsByRef: _omit, ...withoutByRef } = fetcherOf([]).fetcher
		await expect(withRef(undefined, { fetcher: withoutByRef }).complete()).rejects.toThrow(/fetchUTxOsByRef/)
	})

	it('fails when the fetcher does not know the reference', async () => {
		await expect(withRef(undefined, { fetcher: fetcherOf([]).fetcher }).complete()).rejects.toThrow(
			/did not return this UTxO/
		)
	})

	it('rejects a reference UTxO without a script, or for another output', async () => {
		const noScript: UTxO = { input: REF, output: { address: ADDRESS, amount: lovelace(1) } }
		await expect(withRef(noScript).complete()).rejects.toThrow(/carries no Plutus reference script/)
		const other: UTxO = { ...REF_UTXO, input: { txHash: txHash('f'), outputIndex: 0 } }
		await expect(withRef(other).complete()).rejects.toThrow(/the UTxO passed is f+#0/)
	})

	it('rejects a reference script whose hash is not the reward credential', async () => {
		await expect(withRef({ scriptCbor: ALWAYS_SUCCEEDS_V3, version: 'V2' }).complete()).rejects.toThrow(
			/has hash .* expected/
		)
	})

	it('rejects an explicit version that contradicts the reference UTxO', async () => {
		const builder = hydra()
			.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
			.withdrawalTxInReference(REF.txHash, REF.outputIndex, REF_UTXO, 'V2')
		await expect(builder.complete()).rejects.toThrow(/version V2 does not match the reference script version V3/)
	})

	it.each([0, -1, 1.5])('rejects the size %s', async size => {
		await expect(withRef(size).complete()).rejects.toThrow(/positive integer/)
	})

	it('does not duplicate a reference input also staged with txInReference()', async () => {
		await withTx(withRef(ALWAYS_SUCCEEDS_V3_SIZE).txInReference(REF.txHash, REF.outputIndex), tx => {
			expect(tx.body.reference_inputs?.map(ref)).toEqual([`${REF.txHash}#0`])
		})
	})

	it('charges the Conway reference-script fee by size on an L1 build', async () => {
		const build = async (size: number) => {
			const builder = balanced()
				.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
				.withdrawalTxInReference(REF.txHash, REF.outputIndex, size)
			return withTx(builder, tx => {
				expect(sumInputs(tx, [FUND])).toBe(sumOutputs(tx) + fee(tx))
				return fee(tx)
			})
		}
		const small = await build(100)
		const large = await build(10_100)
		// minFeeRefScriptCostPerByte is 15 for the first 25 KiB tier
		expect(large - small).toBe(BigInt(10_000 * DEFAULT_PROTOCOL_PARAMETERS.minFeeRefScriptCostPerByte))
	})
})

describe('script withdrawal — evaluator', () => {
	// setFee() does not survive the evaluator's rebuild pass, so balance with a change address instead
	const evaluated = (options: ConstructorParameters<typeof TxBuilder>[0]) =>
		new TxBuilder({ isHydra: true, ...options })
			.txIn(FUND.input.txHash, 0, FUND.output.amount, ADDRESS)
			.txOut(OTHER_ADDRESS, lovelace(2_000_000))
			.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
			.changeAddress(ADDRESS)

	it('writes the evaluated REWARD budget back onto the redeemer, scaled by the multiplier', async () => {
		const { evaluator, calls } = mockEvaluator({ mem: 1_000, steps: 2_000 }, [{ tag: 'REWARD', index: 0 }])
		const builder = evaluated({ evaluator, txEvaluationMultiplier: 1.5 })
			.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
			.withdrawalScript(ALWAYS_SUCCEEDS_V3)

		await withTx(builder, tx => {
			expect(calls).toHaveLength(1)
			expect(tx.witness_set.redeemers).toEqual([
				expect.objectContaining({ tag: 'Reward', index: '0', ex_units: { mem: '1500', steps: '3000' } })
			])
		})
	})

	it('maps a REWARD index to the right withdrawal', async () => {
		const v2 = scriptRewardAddress(alwaysSucceedsHash('V2'))
		const { evaluator } = mockEvaluator({ mem: 9, steps: 9 }, [{ tag: 'REWARD', index: 1 }])
		const builder = evaluated({ evaluator })
			.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
			.withdrawalScript(ALWAYS_SUCCEEDS_V3)
			.withdrawalRedeemerValue(intRedeemer(3))
			.withdrawal(v2, '0')
			.withdrawalScript(ALWAYS_SUCCEEDS_V3, 'V2')
			.withdrawalRedeemerValue(intRedeemer(2))

		await withTx(builder, tx => {
			const keys = Object.keys(tx.body.withdrawals!)
			const second = keys[1] === v2 ? 2 : 3
			const updated = (tx.witness_set.redeemers as Array<{ data: string; ex_units: { mem: string } }>).find(
				r => r.ex_units.mem === '9'
			)!
			expect(JSON.parse(updated.data).int).toBe(second)
		})
	})
})
