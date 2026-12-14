---
'@hydra-sdk/transaction': minor
'@hydra-sdk/core': minor
'@hydra-sdk/bridge': minor
'@hydra-sdk/evaluator': patch
---

Build Plutus script withdrawals (withdraw-zero) and spend/mint/withdraw with reference scripts (CIP-33).

- `@hydra-sdk/transaction`: `withdrawalScript()`, `withdrawalTxInReference()`, `withdrawalRedeemerValue()`, `spendingTxInReference()` and `mintTxInReference()`. The reference script size is taken from the size, script CBOR or UTxO passed in, or resolved with `fetcher.fetchUTxOsByRef`. `withdrawal()` now keeps every withdrawal and throws on an invalid reward address, a bad amount or a duplicate instead of dropping it silently. Script inputs no longer borrow another input's script, reference inputs are counted in the fee, and evaluated `REWARD` budgets are written back.
- `@hydra-sdk/core`: optional `IFetcher.fetchUTxOsByRef` implemented by the Blockfrost, Demeter and Ogmios providers; `PlutusUtils.getScriptSize()` and `PlutusUtils.normalizePlutusScriptCbor()`; `convertUTxOObjectToUTxO` maps `referenceScript` to `scriptRef`.
- `@hydra-sdk/bridge`: `HydraBridge.queryUTxOsByRef()` and `HydraBridge.asFetcher()`.
- `@hydra-sdk/evaluator`: `REWARD` is no longer flagged `unmapped`, and reference scripts are encoded the way the engine expects (fixes "Invalid script ref bytes").
