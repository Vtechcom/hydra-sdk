/**
 * End-to-end tests for script withdrawals (withdraw-zero) and reference scripts
 * (CIP-33) against a real hydra-node 2.3.0 head.
 *
 * Every transaction is built by TxBuilder with the head's own protocol
 * parameters (script execution prices and minFeeRefScriptCostPerByte included),
 * signed and submitted with `POST /transaction`; the node's L2 ledger must accept
 * it — so the ledger, not CSL, is the judge of fees, redeemer pointers, script
 * hashes and script_data_hash.
 *
 * Transactions are chained on the head's local ledger (outputs of an accepted tx
 * are spent right away), so the suite does not wait for each snapshot. Only the
 * fetcher test waits for the reference script to reach a confirmed snapshot,
 * because `bridge.asFetcher()` reads the snapshot. A slow node (e.g. an x86 image
 * under emulation) can take minutes per snapshot: raise HYDRA_E2E_TIMEOUT_MS.
 *
 * Requires a node on :4002 (see packages/hydra-bridge/e2e/README.md). The wallet
 * defaults to the seeded E2E mnemonic; set HYDRA_E2E_MNEMONIC to use another
 * funded wallet. Run with `pnpm test:e2e`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CardanoWASM } from '@hydra-sdk/cardano-wasm'
import { AppWallet, NETWORK_ID, PlutusUtils, Resolver, type Protocol, type UTxO } from '@hydra-sdk/core'
import { buildRedeemer, TxBuilder } from '@hydra-sdk/transaction'
import { HydraBridge, HydraHeadTag, type HydraPayload } from '@hydra-sdk/bridge'
import { createEvaluator, fromUtxos } from '@hydra-sdk/evaluator'
import { E2E_MNEMONIC } from '../../../infra/hydra-offline/seed-utxo.mjs'

const API_PORT = Number(process.env.HYDRA_API_PORT ?? 4002)
const TIMEOUT = Number(process.env.HYDRA_E2E_TIMEOUT_MS ?? 120_000)
const WS_URL = `ws://localhost:${API_PORT}`
const HTTP_URL = `http://localhost:${API_PORT}`

const wallet = new AppWallet({
	networkId: NETWORK_ID.PREPROD,
	key: { type: 'mnemonic', words: (process.env.HYDRA_E2E_MNEMONIC ?? E2E_MNEMONIC).trim().split(/\s+/) }
})
const account = wallet.getAccount(0, 0)

/** Always-succeeds Plutus V3 validator `\_ -> ()` (double-wrapped CBOR). */
const ALWAYS_SUCCEEDS_V3 = '46450101002499'

const free = <T extends { free(): void }, R>(o: T, fn: (o: T) => R): R => {
	try {
		return fn(o)
	} finally {
		o.free()
	}
}
const SCRIPT_HASH = free(
	CardanoWASM.PlutusScript.from_hex_with_version(ALWAYS_SUCCEEDS_V3, CardanoWASM.Language.new_plutus_v3()),
	s => free(s.hash(), h => h.to_hex())
)
const credential = () => CardanoWASM.Credential.from_scripthash(CardanoWASM.ScriptHash.from_hex(SCRIPT_HASH))
const SCRIPT_ADDRESS = free(CardanoWASM.EnterpriseAddress.new(0, credential()), a =>
	free(a.to_address(), x => x.to_bech32())
)
const SCRIPT_REWARD_ADDRESS = free(CardanoWASM.RewardAddress.new(0, credential()), a =>
	free(a.to_address(), x => x.to_bech32())
)
const TOKEN = Buffer.from('wz-e2e').toString('hex')

const lovelaceOf = (u: UTxO) => BigInt(u.output.amount.find(a => a.unit === 'lovelace')?.quantity ?? '0')
const adaOnly = (u: UTxO) => u.output.amount.every(a => a.unit === 'lovelace')
const refOf = (u: UTxO) => `${u.input.txHash}#${u.input.outputIndex}`

describe('e2e: script withdrawals and reference scripts ↔ hydra-node 2.3.0', () => {
	let bridge: HydraBridge
	let params: Protocol
	let walletAddress: string
	/** Reference input holding ALWAYS_SUCCEEDS_V3, deployed by the first reference test. */
	let refScript: { txHash: string; outputIndex: number } | undefined
	/** UTxOs locked at SCRIPT_ADDRESS by the lock test. */
	let locked: UTxO[] = []

	/**
	 * Wallet UTxOs on the head's local ledger: seeded from the snapshot, then
	 * updated from every accepted transaction (spent inputs out, new outputs in).
	 */
	let local: UTxO[] = []

	/** A collateral (ADA-only, ≥ 5 ADA) and funding inputs from the local wallet UTxOs. */
	const walletUtxos = () => {
		const utxos = local
			.filter(u => u.output.address === walletAddress && adaOnly(u))
			.sort((a, b) => (lovelaceOf(a) < lovelaceOf(b) ? -1 : 1))
		// the smallest UTxO of at least 5 ADA is the collateral, the largest ones fund the tx
		const collateral = utxos.find(u => lovelaceOf(u) >= 5_000_000n)
		if (!collateral) throw new Error(`no ADA-only UTxO ≥ 5 ADA at ${walletAddress}`)
		const inputs = utxos
			.filter(u => refOf(u) !== refOf(collateral) && lovelaceOf(u) >= 20_000_000n)
			.reverse()
			.slice(0, 3)
		if (!inputs.length) throw new Error(`no funding UTxO at ${walletAddress}`)
		return { collateral, inputs }
	}

	const builder = (options: ConstructorParameters<typeof TxBuilder>[0] = {}) =>
		new TxBuilder({ isHydra: true, params, ...options })

	const withCollateral = (b: TxBuilder, c: UTxO) =>
		b.txInCollateral(c.input.txHash, c.input.outputIndex, c.output.amount, c.output.address)

	type BodyJson = {
		inputs: Array<{ transaction_id: string; index: number }>
		outputs: Array<{
			address: string
			amount: { coin: string; multiasset?: Record<string, Record<string, string>> | null }
		}>
		withdrawals?: Record<string, string> | null
		reference_inputs?: Array<{ transaction_id: string; index: number }> | null
	}

	/** Apply an accepted transaction to the local UTxO set. */
	const applyToLocal = (txId: string, body: BodyJson) => {
		const spent = new Set(body.inputs.map(i => `${i.transaction_id}#${i.index}`))
		local = local.filter(u => !spent.has(refOf(u)))
		body.outputs.forEach((o, outputIndex) => {
			const amount = [{ unit: 'lovelace', quantity: o.amount.coin }]
			for (const [policy, assets] of Object.entries(o.amount.multiasset ?? {})) {
				for (const [name, quantity] of Object.entries(assets)) amount.push({ unit: policy + name, quantity })
			}
			local.push({ input: { txHash: txId, outputIndex }, output: { address: o.address, amount } })
		})
	}

	/** Sign and submit; the L2 ledger must accept it. Returns the tx id and decoded body. */
	const submit = async (b: TxBuilder, description: string) => {
		const tx = await b.complete()
		const body: BodyJson = JSON.parse(tx.to_json()).body
		const unsigned = tx.to_hex()
		tx.free()
		b.dispose()
		const cborHex = await wallet.signTx(unsigned, true)
		const txId = Resolver.resolveTxHash(cborHex)
		const res = await bridge.submitL2Tx(
			{ cborHex, txId, type: 'Witnessed Tx ConwayEra', description },
			{ timeout: TIMEOUT }
		)
		if (res.tag === 'SubmitTxInvalid' || res.tag === 'SubmitTxRejected') {
			throw new Error(`${description} rejected: ${JSON.stringify(res)}`)
		}
		expect(['SubmitTxConfirmed', 'SubmitTxSubmitted']).toContain(res.tag)
		console.log(`${description}: ${res.tag} ${txId}`)
		applyToLocal(txId, body)
		return { txId, body }
	}

	/** Resolve once a SnapshotConfirmed includes `txId` (or the snapshot already holds its output). */
	const confirmed = (txId: string) =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				bridge.events.off('onMessage', handler)
				reject(new Error(`${txId} not in a confirmed snapshot after ${TIMEOUT} ms`))
			}, TIMEOUT)
			const handler = (p: HydraPayload) => {
				if (p.tag !== HydraHeadTag.SnapshotConfirmed) return
				if (!p.snapshot.confirmed.some(tx => tx.txId === txId)) return
				clearTimeout(timer)
				bridge.events.off('onMessage', handler)
				resolve()
			}
			bridge.events.on('onMessage', handler)
			bridge.queryUTxOsByRef([{ txHash: txId, outputIndex: 0 }]).then(found => {
				if (!found.length) return
				clearTimeout(timer)
				bridge.events.off('onMessage', handler)
				resolve()
			})
		})

	beforeAll(async () => {
		const res = await fetch(`${HTTP_URL}/protocol-parameters`).catch(() => null)
		if (!res?.ok) throw new Error(`No hydra-node on ${HTTP_URL}. Start it with: pnpm e2e:node`)

		bridge = new HydraBridge({ url: WS_URL, history: false })
		await bridge.connect()
		await new Promise<void>(resolve => {
			const handler = (p: { tag: string }) => {
				if (p.tag !== HydraHeadTag.Greetings) return
				bridge.events.off('onMessage', handler)
				resolve()
			}
			bridge.events.on('onMessage', handler)
		})
		params = await bridge.getProtocolParameters()

		// The wallet may hold funds at its base or enterprise address
		const candidates = [account.baseAddressBech32, account.enterpriseAddressBech32]
		const balances = await Promise.all(
			candidates.map(async a => (await bridge.queryAddressUTxO(a)).reduce((s, u) => s + lovelaceOf(u), 0n))
		)
		const i = balances.findIndex(b => b > 0n)
		if (i < 0) throw new Error(`wallet has no funds in the head (${candidates.join(', ')})`)
		walletAddress = candidates[i]
		local = await bridge.queryAddressUTxO(walletAddress)
		const adaUtxos = local.filter(u => adaOnly(u) && lovelaceOf(u) >= 5_000_000n)
		if (adaUtxos.length < 2) {
			// one big UTxO: split off a collateral so the tests have a separate funding input
			const big = adaUtxos[0]
			await submit(
				builder()
					.setInputs([big])
					.txOut(walletAddress, [{ unit: 'lovelace', quantity: '10000000' }])
					.changeAddress(walletAddress),
				'split collateral'
			)
		}
		console.log(
			`wallet ${walletAddress}: ${balances[i]} lovelace, minFeeRefScriptCostPerByte=${params.minFeeRefScriptCostPerByte}`
		)
	}, TIMEOUT)

	afterAll(async () => {
		await bridge?.disconnect()
	})

	it(
		'withdraw-zero with an embedded script (unregistered credential)',
		async () => {
			const { collateral, inputs } = walletUtxos()
			const b = withCollateral(
				builder()
					.setInputs(inputs)
					.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
					.withdrawalScript(ALWAYS_SUCCEEDS_V3, 'V3')
					.txOut(walletAddress, [{ unit: 'lovelace', quantity: '2000000' }])
					.changeAddress(walletAddress),
				collateral
			)
			const { body } = await submit(b, 'withdraw-zero embedded')
			expect(body.withdrawals).toEqual({ [SCRIPT_REWARD_ADDRESS]: '0' })
		},
		TIMEOUT
	)

	it(
		'runs the withdraw-zero snippet from the docs (Aiken single-wrapped CBOR, buildRedeemer REWARD)',
		async () => {
			// As in docs-v2 guides/transactions: compiledCode is single-wrapped, normalized before hashing
			const logicScriptCbor = ALWAYS_SUCCEEDS_V3.slice(2)
			const scriptHash = CardanoWASM.PlutusScript.from_hex_with_version(
				PlutusUtils.normalizePlutusScriptCbor(logicScriptCbor),
				CardanoWASM.Language.new_plutus_v3()
			).hash()
			const scriptRewardAddress = CardanoWASM.RewardAddress.new(0, CardanoWASM.Credential.from_scripthash(scriptHash))
				.to_address()
				.to_bech32()
			expect(scriptRewardAddress).toBe(SCRIPT_REWARD_ADDRESS)

			const redeemer = buildRedeemer({ action: 'check' }, { tag: 'REWARD' })
			const { collateral, inputs } = walletUtxos()
			const b = withCollateral(
				builder()
					.setInputs(inputs)
					.withdrawal(scriptRewardAddress, '0')
					.withdrawalScript(logicScriptCbor, 'V3')
					.withdrawalRedeemerValue(redeemer)
					.txOut(walletAddress, [{ unit: 'lovelace', quantity: '2000000' }])
					.changeAddress(walletAddress),
				collateral
			)
			await submit(b, 'docs snippet withdraw-zero')
		},
		TIMEOUT
	)

	it(
		'deploys the script as a reference script',
		async () => {
			const { collateral, inputs } = walletUtxos()
			const b = withCollateral(
				builder()
					.setInputs(inputs)
					.txOut(walletAddress, [{ unit: 'lovelace', quantity: '10000000' }])
					.txOutReferenceScript(ALWAYS_SUCCEEDS_V3, 'V3')
					.changeAddress(walletAddress),
				collateral
			)
			const { txId } = await submit(b, 'deploy reference script')
			refScript = { txHash: txId, outputIndex: 0 }
			// keep the reference UTxO out of coin selection
			local = local.filter(u => refOf(u) !== `${txId}#0`)
			expect(PlutusUtils.getScriptSize(ALWAYS_SUCCEEDS_V3)).toBe(6)
		},
		TIMEOUT
	)

	it(
		'withdraw-zero with a reference script, size given as the script CBOR',
		async () => {
			const { collateral, inputs } = walletUtxos()
			const b = withCollateral(
				builder()
					.setInputs(inputs)
					.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
					.withdrawalTxInReference(refScript!.txHash, refScript!.outputIndex, { scriptCbor: ALWAYS_SUCCEEDS_V3 })
					.txOut(walletAddress, [{ unit: 'lovelace', quantity: '2000000' }])
					.changeAddress(walletAddress),
				collateral
			)
			const { body } = await submit(b, 'withdraw-zero reference (cbor)')
			expect(body.reference_inputs).toEqual([{ transaction_id: refScript!.txHash, index: refScript!.outputIndex }])
		},
		TIMEOUT
	)

	it(
		'withdraw-zero with a reference script, size resolved through bridge.asFetcher()',
		async () => {
			// asFetcher() reads the snapshot, so the reference script must be confirmed first
			await confirmed(refScript!.txHash)
			const [refUtxo] = await bridge.queryUTxOsByRef([refScript!])
			expect(refUtxo.output.scriptRef?.version).toBe('V3')
			expect(PlutusUtils.getScriptSize(refUtxo.output.scriptRef!.scriptCbor)).toBe(6)

			const { collateral, inputs } = walletUtxos()
			const b = withCollateral(
				builder({ fetcher: bridge.asFetcher() })
					.setInputs(inputs)
					.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
					.withdrawalTxInReference(refScript!.txHash, refScript!.outputIndex)
					.txOut(walletAddress, [{ unit: 'lovelace', quantity: '2000000' }])
					.changeAddress(walletAddress),
				collateral
			)
			const { body } = await submit(b, 'withdraw-zero reference')
			expect(body.reference_inputs).toEqual([{ transaction_id: refScript!.txHash, index: refScript!.outputIndex }])
		},
		2 * TIMEOUT
	)

	it(
		'locks two UTxOs at the script address',
		async () => {
			const { collateral, inputs } = walletUtxos()
			const b = withCollateral(
				builder()
					.setInputs(inputs)
					.txOut(SCRIPT_ADDRESS, [{ unit: 'lovelace', quantity: '3000000' }])
					.txOut(SCRIPT_ADDRESS, [{ unit: 'lovelace', quantity: '4000000' }])
					.changeAddress(walletAddress),
				collateral
			)
			const { txId } = await submit(b, 'lock at script')
			locked = local.filter(u => u.input.txHash === txId && u.output.address === SCRIPT_ADDRESS)
			expect(locked).toHaveLength(2)
		},
		TIMEOUT
	)

	it(
		'spends a script UTxO with spendingTxInReference()',
		async () => {
			const { collateral, inputs } = walletUtxos()
			const target = locked[0]
			const b = withCollateral(
				builder({ fetcher: bridge.asFetcher() })
					.setInputs(inputs)
					.txIn(target.input.txHash, target.input.outputIndex, target.output.amount, target.output.address)
					.spendingTxInReference(refScript!.txHash, refScript!.outputIndex)
					.txInEmptyRedeemer()
					.txOut(walletAddress, target.output.amount)
					.changeAddress(walletAddress),
				collateral
			)
			await submit(b, 'spend with reference script')
		},
		TIMEOUT
	)

	it(
		'mints with mintTxInReference()',
		async () => {
			const { collateral, inputs } = walletUtxos()
			const b = withCollateral(
				builder({ fetcher: bridge.asFetcher() })
					.setInputs(inputs)
					.mint('10', SCRIPT_HASH, TOKEN)
					.mintTxInReference(refScript!.txHash, refScript!.outputIndex)
					.txOut(walletAddress, [
						{ unit: 'lovelace', quantity: '2000000' },
						{ unit: SCRIPT_HASH + TOKEN, quantity: '10' }
					])
					.changeAddress(walletAddress),
				collateral
			)
			await submit(b, 'mint with reference script')
		},
		TIMEOUT
	)

	it(
		'combines spend + mint + withdraw-zero from one reference script, with evaluated budgets',
		async () => {
			const { collateral, inputs } = walletUtxos()
			const target = locked[1]
			const refUtxo: UTxO = {
				input: refScript!,
				output: {
					address: walletAddress,
					amount: [{ unit: 'lovelace', quantity: '10000000' }],
					scriptRef: { scriptCbor: ALWAYS_SUCCEEDS_V3, version: 'V3' }
				}
			}
			const evaluator = await createEvaluator({ source: fromUtxos([...local, refUtxo]) })
			const b = withCollateral(
				builder({ fetcher: bridge.asFetcher(), evaluator })
					.setInputs(inputs)
					.txIn(target.input.txHash, target.input.outputIndex, target.output.amount, target.output.address)
					.spendingTxInReference(refScript!.txHash, refScript!.outputIndex)
					.txInEmptyRedeemer()
					.mint('-10', SCRIPT_HASH, TOKEN)
					.mintTxInReference(refScript!.txHash, refScript!.outputIndex)
					.withdrawal(SCRIPT_REWARD_ADDRESS, '0')
					.withdrawalTxInReference(refScript!.txHash, refScript!.outputIndex)
					.txOut(walletAddress, target.output.amount)
					.changeAddress(walletAddress),
				collateral
			)
			// burn the tokens minted above, so they must be in the inputs
			const tokenUtxo = local.find(u => u.output.amount.some(a => a.unit === SCRIPT_HASH + TOKEN))!
			b.txIn(tokenUtxo.input.txHash, tokenUtxo.input.outputIndex, tokenUtxo.output.amount, tokenUtxo.output.address)
			b.txOut(
				walletAddress,
				tokenUtxo.output.amount.filter(a => a.unit === 'lovelace')
			)

			const { body } = await submit(b, 'spend + burn + withdraw-zero')
			expect(body.reference_inputs).toEqual([{ transaction_id: refScript!.txHash, index: refScript!.outputIndex }])
		},
		TIMEOUT
	)
})
