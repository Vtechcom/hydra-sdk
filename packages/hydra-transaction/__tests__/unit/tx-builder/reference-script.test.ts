import { describe, it, expect } from 'vitest'
import { CardanoWASM } from '@hydra-sdk/cardano-wasm'
import type { UTxO } from '@hydra-sdk/core'
import { TxBuilder } from '../../../src/tx-builder'
import {
	ADDRESS,
	ALWAYS_SUCCEEDS_V3,
	ALWAYS_SUCCEEDS_V3_HASH,
	ALWAYS_SUCCEEDS_V3_SIZE,
	OTHER_ADDRESS,
	SCRIPT_ADDRESS,
	alwaysSucceedsHash,
	fee,
	intRedeemer,
	lovelace,
	recomputeScriptDataHashV3,
	ref,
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
const SCRIPT_UTXO = utxo(txHash('b'), 1, lovelace(5_000_000), SCRIPT_ADDRESS)
const tok = Buffer.from('tok').toString('hex')

const redeemers = (tx: { witness_set: { redeemers?: unknown[] | null } }) =>
	(tx.witness_set.redeemers as Array<{ tag: string; index: string; data: string }>).map(r => ({
		tag: r.tag,
		data: JSON.parse(r.data)
	}))

const spendFromRef = (info?: Parameters<TxBuilder['spendingTxInReference']>[2]) =>
	new TxBuilder({ isHydra: true })
		.txIn(SCRIPT_UTXO.input.txHash, 1, SCRIPT_UTXO.output.amount, SCRIPT_ADDRESS)
		.spendingTxInReference(REF.txHash, REF.outputIndex, info)
		.txInRedeemerValue(intRedeemer(1, 'SPEND'))
		.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
		.txOut(ADDRESS, lovelace(5_000_000))
		.setFee('0')

describe('spendingTxInReference()', () => {
	it('spends a script input with the script read from a reference input', async () => {
		await withTx(spendFromRef(REF_UTXO), (tx, raw) => {
			expect(tx.body.inputs.map(ref)).toEqual([`${SCRIPT_UTXO.input.txHash}#1`])
			expect(tx.body.reference_inputs?.map(ref)).toEqual([`${REF.txHash}#0`])
			expect(tx.witness_set.plutus_scripts ?? []).toHaveLength(0)
			expect(redeemers(tx)).toEqual([{ tag: 'Spend', data: { int: 1 } }])
			expect(tx.body.script_data_hash).toBe(recomputeScriptDataHashV3(raw))
		})
	})

	it('puts a hash datum in the witness set', async () => {
		const datum = CardanoWASM.PlutusData.new_integer(CardanoWASM.BigInt.from_str('9'))
		const builder = new TxBuilder({ isHydra: true })
			.txIn(SCRIPT_UTXO.input.txHash, 1, SCRIPT_UTXO.output.amount, SCRIPT_ADDRESS)
			.txInDatumHash(datum)
			.spendingTxInReference(REF.txHash, REF.outputIndex, ALWAYS_SUCCEEDS_V3_SIZE)
			.txInRedeemerValue(intRedeemer(1, 'SPEND'))
			.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
			.txOut(ADDRESS, lovelace(5_000_000))
			.setFee('0')
		await withTx(builder, tx => {
			expect(JSON.stringify(tx.witness_set.plutus_data)).toContain('9')
		})
		datum.free()
	})

	it('rejects a reference script that does not lock the input address', async () => {
		await expect(spendFromRef({ scriptCbor: ALWAYS_SUCCEEDS_V3, version: 'V2' }).complete()).rejects.toThrow(
			new RegExp(`has hash ${alwaysSucceedsHash('V2')}, expected ${ALWAYS_SUCCEEDS_V3_HASH}`)
		)
	})

	it('rejects a key-locked input', async () => {
		const builder = new TxBuilder({ isHydra: true })
			.txIn(txHash('d'), 0, lovelace(5_000_000), ADDRESS)
			.spendingTxInReference(REF.txHash, REF.outputIndex, ALWAYS_SUCCEEDS_V3_SIZE)
			.txOut(ADDRESS, lovelace(5_000_000))
			.setFee('0')
		await expect(builder.complete()).rejects.toThrow(/is not a script address/)
	})

	it('accepts only one script source per input', () => {
		expect(() =>
			new TxBuilder().txIn(txHash('b'), 1).txInScript(ALWAYS_SUCCEEDS_V3).spendingTxInReference(REF.txHash, 0, 10)
		).toThrow(/either txInScript\(\) or spendingTxInReference\(\)/)
		expect(() =>
			new TxBuilder().txIn(txHash('b'), 1).spendingTxInReference(REF.txHash, 0, 10).txInScript(ALWAYS_SUCCEEDS_V3)
		).toThrow(/either txInScript\(\) or spendingTxInReference\(\)/)
	})

	it('lets spendingPlutusScript() set the version of a reference script', async () => {
		const builder = spendFromRef({ scriptCbor: ALWAYS_SUCCEEDS_V3 }).spendingPlutusScript('V2')
		// V2 changes the hash, so the address no longer matches — proof the version was applied
		await expect(builder.complete()).rejects.toThrow(/has hash/)
	})

	it('pairs every input with its own script when embedded and reference scripts are mixed', async () => {
		const v2Address = (() => {
			const hash = CardanoWASM.ScriptHash.from_hex(alwaysSucceedsHash('V2'))
			const cred = CardanoWASM.Credential.from_scripthash(hash)
			const ent = CardanoWASM.EnterpriseAddress.new(0, cred)
			const addr = ent.to_address()
			try {
				return addr.to_bech32()
			} finally {
				;[hash, cred, ent, addr].forEach(o => o.free())
			}
		})()
		const builder = new TxBuilder({ isHydra: true })
			.txIn(txHash('d'), 0, lovelace(5_000_000), SCRIPT_ADDRESS)
			.spendingTxInReference(REF.txHash, REF.outputIndex, REF_UTXO)
			.txInRedeemerValue(intRedeemer(1, 'SPEND'))
			.txIn(txHash('b'), 1, lovelace(5_000_000), v2Address)
			.txInScript(ALWAYS_SUCCEEDS_V3, 'V2')
			.txInRedeemerValue(intRedeemer(2, 'SPEND'))
			.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
			.txOut(ADDRESS, lovelace(10_000_000))
			.setFee('0')
		await withTx(builder, tx => {
			// only the embedded V2 script is in the witness set; the V3 one comes from the reference input
			expect(tx.witness_set.plutus_scripts).toHaveLength(1)
			expect(tx.body.reference_inputs?.map(ref)).toEqual([`${REF.txHash}#0`])
			expect(
				redeemers(tx)
					.map(r => r.data.int)
					.sort()
			).toEqual([1, 2])
		})
	})
})

describe('mintTxInReference()', () => {
	const mintFromRef = (info?: Parameters<TxBuilder['mintTxInReference']>[2], policyId = ALWAYS_SUCCEEDS_V3_HASH) =>
		new TxBuilder({ isHydra: true })
			.txIn(txHash('a'), 0, lovelace(5_000_000), ADDRESS)
			.mint('5', policyId, 'tok')
			.mintTxInReference(REF.txHash, REF.outputIndex, info)
			.mintRedeemerValue(intRedeemer(2, 'MINT'))
			.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
			.txOut(ADDRESS, [...lovelace(5_000_000), { unit: policyId + tok, quantity: '5' }])
			.setFee('0')

	it('mints with a policy read from a reference input', async () => {
		await withTx(mintFromRef({ scriptCbor: ALWAYS_SUCCEEDS_V3 }), (tx, raw) => {
			expect(tx.body.mint).toEqual([[ALWAYS_SUCCEEDS_V3_HASH, { [tok]: '5' }]])
			expect(tx.body.reference_inputs?.map(ref)).toEqual([`${REF.txHash}#0`])
			expect(tx.witness_set.plutus_scripts ?? []).toHaveLength(0)
			expect(redeemers(tx)).toEqual([{ tag: 'Mint', data: { int: 2 } }])
			expect(tx.body.script_data_hash).toBe(recomputeScriptDataHashV3(raw))
		})
	})

	it('rejects a reference script whose hash is not the policy id', async () => {
		await expect(mintFromRef({ scriptCbor: ALWAYS_SUCCEEDS_V3 }, alwaysSucceedsHash('V2')).complete()).rejects.toThrow(
			/has hash .* expected/
		)
	})

	it('accepts only one script source per mint', () => {
		expect(() =>
			new TxBuilder()
				.mint('1', ALWAYS_SUCCEEDS_V3_HASH, 'tok')
				.mintingScript({ type: 'PlutusV3', scriptCborHex: ALWAYS_SUCCEEDS_V3 })
				.mintTxInReference(REF.txHash, 0, 10)
		).toThrow(/either mintingScript\(\) or mintTxInReference\(\)/)
	})

	it('balances an L1 build that mints from a reference script', async () => {
		const FUND = utxo(txHash('a'), 0, lovelace(20_000_000))
		const builder = new TxBuilder()
			.setInputs([FUND])
			.mint('5', ALWAYS_SUCCEEDS_V3_HASH, 'tok')
			.mintTxInReference(REF.txHash, REF.outputIndex, REF_UTXO)
			.txInCollateral(txHash('c'), 0, lovelace(5_000_000), ADDRESS)
			.txOut(OTHER_ADDRESS, [...lovelace(2_000_000), { unit: ALWAYS_SUCCEEDS_V3_HASH + tok, quantity: '5' }])
			.changeAddress(ADDRESS)
		await withTx(builder, tx => {
			expect(sumInputs(tx, [FUND])).toBe(sumOutputs(tx) + fee(tx))
			expect(tx.body.reference_inputs?.map(ref)).toEqual([`${REF.txHash}#0`])
		})
	})
})
