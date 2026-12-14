import { CardanoWASM } from '@hydra-sdk/cardano-wasm'
import { LanguageVersion, PlutusUtils } from '@hydra-sdk/core'
import type { RefScriptInfo, RefScriptSource } from '../types'

export const toLanguage = (version: LanguageVersion): CardanoWASM.Language => {
	switch (version) {
		case 'V1':
			return CardanoWASM.Language.new_plutus_v1()
		case 'V2':
			return CardanoWASM.Language.new_plutus_v2()
		case 'V3':
			return CardanoWASM.Language.new_plutus_v3()
		default:
			throw new Error(`Unsupported Plutus version: ${version}`)
	}
}

/**
 * The ways a script CBOR hex can be read. The normalized (double-CBOR) reading is
 * what the ledger sees for single- or double-wrapped input; the as-is reading keeps
 * compatibility with scripts the SDK previously built with `from_hex_with_version`.
 */
const cborReadings = (scriptCbor: string): string[] => {
	const readings: string[] = []
	try {
		readings.push(PlutusUtils.normalizePlutusScriptCbor(scriptCbor))
	} catch {
		/* not CBOR-wrapped in a way cbor-x understands; fall back to as-is */
	}
	if (!readings.includes(scriptCbor)) readings.push(scriptCbor)
	return readings
}

/**
 * Parse a Plutus script. When `expectedHash` is given, the reading whose hash
 * matches is returned, otherwise an error is thrown. The caller owns the result.
 */
export const parsePlutusScript = (
	scriptCbor: string,
	version: LanguageVersion,
	expectedHash: string | undefined,
	label: string
): CardanoWASM.PlutusScript => {
	const hashes: string[] = []
	let firstError: unknown
	for (const reading of cborReadings(scriptCbor)) {
		const language = toLanguage(version)
		let script: CardanoWASM.PlutusScript
		try {
			script = CardanoWASM.PlutusScript.from_hex_with_version(reading, language)
		} catch (error) {
			firstError ??= error
			continue
		} finally {
			language.free()
		}
		const hash = script.hash()
		const hex = hash.to_hex()
		hash.free()
		if (!expectedHash || hex === expectedHash) return script
		hashes.push(hex)
		script.free()
	}
	if (!hashes.length) {
		throw new Error(`${label}: invalid Plutus script CBOR (${String((firstError as Error)?.message ?? firstError)})`)
	}
	throw new Error(`${label}: script hash ${hashes[0]} does not match the expected hash ${expectedHash}`)
}

/** Size and hash of every reading of a script CBOR. */
const candidatesFromCbor = (scriptCbor: string, version: LanguageVersion, label: string) => {
	const candidates: Array<{ size: number; scriptHash: string }> = []
	for (const reading of cborReadings(scriptCbor)) {
		const language = toLanguage(version)
		try {
			const script = CardanoWASM.PlutusScript.from_hex_with_version(reading, language)
			const hash = script.hash()
			candidates.push({ size: script.bytes().length, scriptHash: hash.to_hex() })
			hash.free()
			script.free()
		} catch {
			/* skip readings CSL cannot parse */
		} finally {
			language.free()
		}
	}
	if (!candidates.length) throw new Error(`${label}: invalid Plutus script CBOR`)
	return candidates
}

const pickVersion = (
	explicit: LanguageVersion | undefined,
	derived: LanguageVersion | undefined,
	label: string
): LanguageVersion => {
	if (explicit && derived && explicit !== derived) {
		throw new Error(`${label}: Plutus version ${explicit} does not match the reference script version ${derived}`)
	}
	return explicit ?? derived ?? 'V3'
}

export const refLabel = (source: Pick<RefScriptSource, 'txHash' | 'outputIndex'>) =>
	`${source.txHash}#${source.outputIndex}`

const isUTxO = (info: RefScriptInfo): info is Extract<RefScriptInfo, { input: unknown }> =>
	typeof info === 'object' && info !== null && 'input' in info && 'output' in info

/**
 * Work out size and version of a reference script from `info`. Returns undefined
 * when `info` does not carry enough to tell (the caller then asks the fetcher).
 */
export const resolveRefScript = (
	source: RefScriptSource,
	info: RefScriptInfo | undefined,
	label: string
): RefScriptSource['resolved'] => {
	if (info === undefined) return undefined
	if (typeof info === 'number') {
		if (!Number.isInteger(info) || info <= 0) {
			throw new Error(`${label}: reference script size must be a positive integer, got ${info}`)
		}
		return { version: source.version ?? 'V3', candidates: [{ size: info }] }
	}
	if (isUTxO(info)) {
		if (info.input.txHash !== source.txHash || info.input.outputIndex !== source.outputIndex) {
			throw new Error(`${label}: the UTxO passed is ${refLabel(info.input)}, not ${refLabel(source)}`)
		}
		const scriptRef = info.output.scriptRef
		if (!scriptRef?.scriptCbor) {
			throw new Error(`${label}: UTxO ${refLabel(source)} carries no Plutus reference script (output.scriptRef)`)
		}
		const version = pickVersion(source.version, scriptRef.version, label)
		return { version, candidates: candidatesFromCbor(scriptRef.scriptCbor, version, label) }
	}
	if (typeof info === 'object' && typeof info.scriptCbor === 'string') {
		const version = pickVersion(source.version, info.version, label)
		return { version, candidates: candidatesFromCbor(info.scriptCbor, version, label) }
	}
	throw new Error(`${label}: unsupported reference script info`)
}
