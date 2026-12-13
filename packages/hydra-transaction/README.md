# @hydra-sdk/transaction

`TxBuilder` — a fluent Cardano transaction builder covering multi-asset transfers, minting and burning, Plutus scripts, staking and Hydra L2.

[![npm](https://img.shields.io/npm/v/@hydra-sdk/transaction)](https://npmjs.com/package/@hydra-sdk/transaction)

## 🎮 Try it first

The [**Transaction Builder playground**](https://playground.hydrasdk.com/transaction-builder) is this package with a UI on top: pick inputs, add outputs, mint, attach scripts and datums, then read the generated TypeScript next to the built CBOR. Every builder method below has a control there, so it doubles as a live reference.

## 🚀 Quick Start

```bash
pnpm add @hydra-sdk/transaction @hydra-sdk/cardano-wasm
```

```typescript
import { TxBuilder } from '@hydra-sdk/transaction'

const cbor = await new TxBuilder()
  .setInputs(utxos)
  .txOut('addr_test1...', [{ unit: 'lovelace', quantity: '2000000' }])
  .changeAddress(changeAddress)
  .completeCbor()

const signedTx = await wallet.signTx(cbor)
const txHash = await wallet.submitTx(signedTx)
```

For a Hydra head, pass `isHydra: true` (and the head's protocol parameters) to the constructor:

```typescript
const builder = new TxBuilder({ isHydra: true, params: await bridge.getProtocolParameters() })
```

## 🧠 WASM memory — the one thing to get right

Every object the builder touches lives in WASM linear memory and is only reclaimed by `.free()`. The JS garbage collector will not do it promptly, so a build loop leaks unless you help it.

| You need | Use | Who frees |
| --- | --- | --- |
| Just the CBOR | `completeCbor()` | The builder — nothing to free |
| A live `Transaction` | `complete()` | **You** — call `tx.free()` when done |
| Done with the builder | `dispose()`, or `using builder = new TxBuilder()` | The builder frees everything it holds |

For high-volume workloads, reuse one builder with `reset()` between transactions and `dispose()` it at the end. See [Performance](https://hydrasdk.com/resources/performance) for measurements.

## ✨ What it builds

- **Inputs** — `setInputs()` with four coin-selection strategies, or explicit `txIn()`
- **Outputs** — `txOut()` / `addOutput()`, multi-asset, inline datums
- **Mint & burn** — `mint()`, `mintingScript()`, `mintRedeemerValue()`
- **Plutus V1/V2/V3** — script inputs, datum hashes, inline datums, redeemers, collateral, reference inputs
- **Reference scripts (CIP-33)** — `spendingTxInReference()`, `mintTxInReference()`, `withdrawalTxInReference()`; deploy with `txOutReferenceScript()`
- **Staking** — `registerStake()`, `deregisterStake()`, `delegateStake()`, `withdrawal()`
- **Script withdrawals** — `withdrawalScript()` / `withdrawalTxInReference()` + `withdrawalRedeemerValue()`, including withdraw-zero
- **Metadata & validity** — `metadataValue()`, `invalidBefore()`, `invalidAfter()`
- **Fees** — computed from protocol parameters, or pinned with `setFee()` / `setMinFee()`
- **Script budgets** — pass an `evaluator` and `complete()` rebuilds with real `exUnits` so the fee is accurate (omit it for Hydra, which has no on-chain evaluation)

## 🔁 Withdraw-zero and reference scripts

Withdrawing `0` lovelace from a reward address whose credential is a script makes the ledger run that script once per transaction. This **withdraw-zero** pattern splits a large validator into a small core plus logic scripts. Hydra v2.3.0 accepts it without registering the credential; on L1 register the stake credential first.

```ts
import { buildRedeemer, TxBuilder } from '@hydra-sdk/transaction'

const redeemer = buildRedeemer({ action: 'check' }, { tag: 'REWARD' })

// Script embedded in the transaction (Plutus V1/V2/V3)
txBuilder.withdrawal(scriptRewardAddress, '0').withdrawalScript(scriptCbor, 'V3').withdrawalRedeemerValue(redeemer)

// Script read from a reference input (CIP-33)
txBuilder.withdrawal(scriptRewardAddress, '0').withdrawalTxInReference(refTxHash, 0, refUtxo).withdrawalRedeemerValue(redeemer)
```

Spending and minting work the same way with `spendingTxInReference()` and `mintTxInReference()`. The script hash is checked against the script address, the policy id or the reward credential.

The ledger charges a fee per byte of every reference script, so the builder needs the script size. You never compute it — the third argument takes whichever you have:

| Pass | The builder |
| --- | --- |
| the size (`number`) | uses it |
| `{ scriptCbor }` | counts the script bytes and checks the hash |
| the reference `UTxO` | same, and takes the version from `output.scriptRef` |
| nothing | resolves the UTxO in `complete()` through `fetcher.fetchUTxOsByRef` |

```ts
new TxBuilder({ fetcher: provider.fetcher }) // Blockfrost, Demeter or Ogmios provider on L1
new TxBuilder({ isHydra: true, params, fetcher: bridge.asFetcher() }) // the head snapshot
```

Without any of these, `complete()` throws and says what to pass rather than guessing a size that would fail with `FeeTooSmall`. With an `evaluator`, the real `REWARD` budget is written back into the redeemer.

> Since v1.3.0, `withdrawal()` keeps every call and throws on an invalid reward address, a bad amount or a duplicate address. Earlier versions kept only the last withdrawal and dropped invalid ones silently.

## 📚 Documentation

- [API reference](https://hydrasdk.com/api/transaction) · [Building transactions guide](https://hydrasdk.com/guides/transactions)
- [Mint and burn tokens](https://hydrasdk.com/guides/mint-burn-tokens) · [Configuration](https://hydrasdk.com/getting-started/configuration)
- [Changelog](https://hydrasdk.com/resources/changelog)

## License

Apache 2.0. [Repo](https://github.com/Vtechcom/hydra-sdk) | [Issues](https://github.com/Vtechcom/hydra-sdk/issues)
