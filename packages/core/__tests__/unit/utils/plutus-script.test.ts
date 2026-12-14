import { describe, it, expect } from 'vitest'
import * as PlutusUtils from '../../../src/utils/plutus-script.util'
import * as DatumUtils from '../../../src/utils/datum'
import { Script, SpendingValidator } from '../../../src/types/cardano/plutus-script'
import { BASE_SCRIPT_ADDRESS, NATIVE_SIG_SCRIPT, PLUTUS_SCRIPT, TEST_WALLET } from '../../helpers/fixtures'

describe('plutus script utilities', () => {
	const plutusScript =
		'5901a2010100229800aba2aba1aba0aab9faab9eaab9dab9a488888896600264653001300800198041804800cdc3a400130080024888966002600460106ea800e266446644b300130060018acc004c034dd5004400a2c80722b300130030018acc004c034dd5004400a2c80722c805900b099192cc004c04400626464b30013008300e3754015159800980418071baa32330010013758602600a44b30010018a6103d87a80008992cc004cdd7980a98091baa001018899ba548000cc0500052f5c113300300330160024040602800280922b30013371e6eb8c03800922010089802800c528201a8b201a899b870014800500d1bad300e00130100018b201c3259800980198061baa0018a5eb7bdb18226eacc040c034dd5000a016323300100137566020602260226022602200444b30010018a60103d87a8000899192cc004cdc8803800c56600266e3c01c006266e9520003301230100024bd7045300103d87a80004039133004004301400340386eb8c038004c04400500f18059baa003300a375400c6eb8c030c024dd50019b874800a2c8038601000260066ea802229344d95900101'
	const params = [
		DatumUtils.mkConstr(0, [
			DatumUtils.mkConstr(0, [DatumUtils.mkBytes('ad773d3065356ed8ffa006f9770b716f97c0f41a259be24672d089f292735126')]),
			DatumUtils.mkInt(2) //
		]).to_bytes()
	]
	const expectedAppliedScript =
		'5901d55901d20101003229800aba2aba1aba0aab9faab9eaab9dab9a488888896600264653001300800198041804800cdc3a400130080024888966002600460106ea800e266446644b300130060018acc004c034dd5004400a2c80722b300130030018acc004c034dd5004400a2c80722c805900b099192cc004c04400626464b30013008300e3754015159800980418071baa32330010013758602600a44b30010018a60103d87a80008992cc004cdd7980a98091baa001018899ba548000cc0500052f5c113300300330160024040602800280922b30013371e6eb8c03800922010089802800c528201a8b201a899b870014800500d1bad300e00130100018b201c3259800980198061baa0018a5eb7bdb18226eacc040c034dd5000a016323300100137566020602260226022602200444b30010018a60103d87a8000899192cc004cdc8803800c56600266e3c01c006266e9520003301230100024bd7045300103d87a80004039133004004301400340386eb8c038004c04400500f18059baa003300a375400c6eb8c030c024dd50019b874800a2c8038601000260066ea802229344d95900113012bd8799fd8799f5820ad773d3065356ed8ffa006f9770b716f97c0f41a259be24672d089f292735126ff02ff0001'
	const expectedScriptHash = 'aeeca3f0679f758248745affcd72d298294aa0488eb4f327d8f86028'
	const expectedAddress = 'addr_test1wzhweglsv70htqjgw3d0lntj62vzjj4qfz8tfue8mruxq2qds8h40'
	describe('Apply Params To Script', () => {
		it('should apply parameters to the plutus script correctly', () => {
			const appliedScript = PlutusUtils.applyParamsToScript(plutusScript, params)
			expect(appliedScript).toBe(expectedAppliedScript)
		})
	})

	describe('Minting Policy To Id', () => {
		it('should convert minting policy script to script hash correctly', () => {
			const mintingPolicy = {
				type: 'PlutusV3',
				scriptCborHex: expectedAppliedScript
			} as SpendingValidator
			const scriptHash = PlutusUtils.mintingPolicyToId(mintingPolicy)
			expect(scriptHash).toBe(expectedScriptHash)
		})
	})

	describe('Validator To Script Hash', () => {
		it('should convert validator script to script hash correctly', () => {
			const validator: SpendingValidator = {
				type: 'PlutusV3',
				scriptCborHex: expectedAppliedScript
			}
			const scriptHash = PlutusUtils.validatorToScriptHash(validator)
			expect(scriptHash).toBe(expectedScriptHash)
		})
	})

	describe('Validator To Address', () => {
		it('should convert validator script to address correctly', () => {
			const validator: SpendingValidator = {
				type: 'PlutusV3',
				scriptCborHex: expectedAppliedScript
			}
			const networkId = 0 // Testnet
			const address = PlutusUtils.validatorToAddress(validator, networkId)
			expect(address).toBe(expectedAddress)
		})
	})

	describe('validatorToScriptHash per script type', () => {
		it.each([
			['PlutusV1', PLUTUS_SCRIPT.cborHex, PLUTUS_SCRIPT.hashV1],
			['PlutusV2', PLUTUS_SCRIPT.cborHex, PLUTUS_SCRIPT.hashV2],
			['PlutusV3', PLUTUS_SCRIPT.cborHex, PLUTUS_SCRIPT.hashV3],
			['Native', NATIVE_SIG_SCRIPT.cborHex, NATIVE_SIG_SCRIPT.policyId]
		] as const)('hashes a %s script', (type, scriptCborHex, hash) => {
			expect(PlutusUtils.validatorToScriptHash({ type, scriptCborHex })).toBe(hash)
			expect(PlutusUtils.mintingPolicyToId({ type, scriptCborHex })).toBe(hash)
		})

		it('rejects an unknown script type', () => {
			expect(() =>
				PlutusUtils.validatorToScriptHash({ type: 'PlutusV4', scriptCborHex: PLUTUS_SCRIPT.cborHex } as unknown as Script)
			).toThrow(/No variant matched/)
		})
	})

	describe('validatorToAddress with a stake credential', () => {
		it('builds a base address from the script hash and the stake credential (CBOR hex)', () => {
			const validator: SpendingValidator = { type: 'PlutusV2', scriptCborHex: PLUTUS_SCRIPT.cborHex }

			expect(PlutusUtils.validatorToAddress(validator, 0, `8200581c${TEST_WALLET.stakeKeyHash}`)).toBe(BASE_SCRIPT_ADDRESS)
		})

		it('builds a mainnet enterprise address when no stake credential is given', () => {
			const validator: SpendingValidator = { type: 'PlutusV1', scriptCborHex: PLUTUS_SCRIPT.cborHex }

			// golden: CSL EnterpriseAddress(1, ScriptHash(hashV1))
			expect(PlutusUtils.validatorToAddress(validator, 1)).toBe(
				'addr1w8cfng8r7xq8d7vfylsuasteaz7wl8ry8k7jyyw2kuy26qqrrpndg'
			)
		})
	})

	describe('Script size and normalization', () => {
		const single = PLUTUS_SCRIPT.cborHex
		const flat = single.slice(6) // drop the 5901a2 bytestring header
		const double = '5901a5' + single

		it('normalizes every wrapping to the double-CBOR form', () => {
			expect(PlutusUtils.normalizePlutusScriptCbor(flat)).toBe(double)
			expect(PlutusUtils.normalizePlutusScriptCbor(single)).toBe(double)
			expect(PlutusUtils.normalizePlutusScriptCbor(double)).toBe(double)
		})

		it('counts the single-wrapped script bytes, whatever the input wrapping', () => {
			// 0x1a2 payload + 3-byte header: the length of PlutusScript.bytes(), which the ledger counts
			expect(PlutusUtils.getScriptSize(flat)).toBe(421)
			expect(PlutusUtils.getScriptSize(single)).toBe(421)
			expect(PlutusUtils.getScriptSize(double)).toBe(421)
		})
	})
})
