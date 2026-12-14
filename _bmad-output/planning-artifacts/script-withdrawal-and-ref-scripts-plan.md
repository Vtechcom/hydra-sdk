# Kế hoạch: Withdrawal từ Plutus script và build bằng reference script

- Ngày: 2026-12-13
- Branch: `feat/script-withdrawal-and-ref-scripts`
- Phạm vi: **1 PR duy nhất**
- Package bị ảnh hưởng: `@hydra-sdk/transaction` (minor), `@hydra-sdk/core` (minor), `@hydra-sdk/evaluator` (patch), `@hydra-sdk/bridge` (minor)
- Issue gốc: "[Transaction] Hỗ trợ build withdrawal từ Plutus script"

## 0. Hiện trạng (đã kiểm tra trên `master` @ `fe40eb9`)

| Hạng mục | Trạng thái | Vị trí |
|---|---|---|
| `withdrawal()` chỉ nhận `(rewardAddress, amount)`, không gắn được script hay redeemer | ❌ | `packages/hydra-transaction/src/tx-builder/index.ts:666`, type `Withdrawal` ở `src/types/index.ts:115` |
| Gọi `withdrawal()` nhiều lần chỉ còn withdrawal cuối, vì mỗi lần tạo `Withdrawals.new()` rồi `set_withdrawals()` (hàm này đã deprecated trong CSL) | ❌ | `tx-builder/index.ts:1596-1598` |
| Reward address sai bị nuốt lỗi: `try/catch` chỉ `console.warn` khi `verbose`, và `from_address` trả `undefined` thì bỏ qua | ❌ | `tx-builder/index.ts:1586-1605` |
| `_hasRedeemers()` không xét withdrawal; `_applyEvaluatedExUnits` bỏ qua `REWARD`; evaluator đánh dấu `REWARD` là `unmapped` | ❌ | `tx-builder/index.ts:941`, `:993`; `packages/evaluator/src/evaluator.ts:29` |
| Spend bằng reference script | ❌ (`txInScript()` bắt buộc nhúng CBOR) | `tx-builder/index.ts:225` |
| Mint bằng reference script | ❌ (chỉ `PlutusScriptSource.new(script)`) | `tx-builder/index.ts:1497` |
| `txInReference()` chỉ thêm reference input chỉ đọc | ✅ | `tx-builder/index.ts:253` |
| `txOutReferenceScript()` tạo output chứa reference script | ✅ | `tx-builder/index.ts:327` |
| Bug: witness spend lấy bằng `_plutusScripts.get(index)` theo thứ tự script input, lệch khi có script input không gọi `txInScript()` | 🐞 | `tx-builder/index.ts:1344` |
| `IFetcher` chỉ có `fetchAddressUTxOs`, không tra được UTxO theo `txHash#index`; `TxBuilder._fetcher` hiện không được dùng | ⚠️ | `packages/core/src/types/wallet/fetcher.ts` |

CSL 14.1.2 đã có đủ: `WithdrawalsBuilder` (`add`, `add_with_plutus_witness`, `add_with_native_script`), `TransactionBuilder.set_withdrawals_builder()`, `PlutusScriptSource.new_ref_input(scriptHash, input, lang, scriptSize)`.

## 1. Thiết kế API

```ts
// Withdrawal key-based (giữ nguyên chữ ký)
tx.withdrawal(stakeAddr, '1000000')

// Withdraw-zero, nhúng CBOR
tx.withdrawal(scriptRewardAddr, '0')
	.withdrawalScript(scriptCbor, 'V3')
	.withdrawalRedeemerValue(redeemer)

// Withdraw-zero, dùng reference script (CIP-33)
tx.withdrawal(scriptRewardAddr, '0')
	.withdrawalTxInReference(txHash, outputIndex, refInfo?, version?)
	.withdrawalRedeemerValue(redeemer)

// Spend bằng reference script
tx.txIn(txHash, idx, amount, scriptAddr)
	.txInInlineDatum(...)
	.spendingTxInReference(refTxHash, refIdx, refInfo?, version?)
	.txInRedeemerValue(redeemer)

// Mint bằng reference script (thay cho mintingScript())
tx.mint(qty, policyId, assetName)
	.mintTxInReference(refTxHash, refIdx, refInfo?, version?)
	.mintRedeemerValue(redeemer)
```

Script hash không bao giờ phải truyền vào, vì SDK tự suy ra trong cả 3 trường hợp:

- withdrawal: lấy từ credential của reward address;
- mint: chính là `policyId`;
- spend: lấy từ payment credential của địa chỉ input (script input vốn đã bắt buộc có `address`).

### 1.1. `refInfo` và `scriptSize`

CSL bắt buộc có `scriptSize` để tính phí reference script của Conway (`minFeeRefScriptCostPerByte`). Ledger không kiểm tra con số này, chỉ dùng để tính phí, nên khai thiếu trên L1 sẽ bị reject `FeeTooSmall`, còn khai thừa thì chỉ tốn thêm chút phí.

Người dùng **không bắt buộc** phải tự truyền size. `refInfo` là tham số tuỳ chọn:

```ts
type RefScriptInfo =
	| number // đã biết size
	| { scriptCbor: string; version?: LanguageVersion } // SDK tự đếm bytes
	| UTxO // UTxO từ fetcher hoặc snapshot Hydra, SDK đọc referenceScript/scriptRef rồi tự đếm
```

Thứ tự SDK xác định size:

1. Có `number` thì dùng luôn.
2. Có `scriptCbor` hoặc `UTxO` chứa script thì tự tính bằng `getScriptSize()`. Đồng thời kiểm tra hash của script khớp với credential hoặc policy, và lấy `version` từ UTxO nếu người dùng không truyền.
3. Không truyền gì thì trong `complete()` gọi `fetcher.fetchUTxOsByRef()` (mục 2) để lấy UTxO reference rồi tính như bước 2. Các ref cần tra được gom lại thành một lần gọi.
4. Không có fetcher, hoặc fetcher không có `fetchUTxOsByRef`, hoặc UTxO không chứa script thì throw lỗi rõ ràng, nêu `txHash#index` và hướng dẫn truyền `scriptCbor` hoặc `UTxO`. **Không tự lấy 0.**

Ở chế độ đồng bộ (`completeSync`, nếu có) bỏ qua bước 3.

### 1.2. Helper `getScriptSize(cborHex)`

- Export public từ `@hydra-sdk/transaction` (và cân nhắc thêm vào `PlutusUtils` của core).
- Xử lý được CBOR bọc 1 lớp và bọc 2 lớp (Aiken trả về 2 lớp sau khi apply params).
- **Cần kiểm chứng khi làm:** ledger đếm raw script bytes hay cả CBOR header. Đối chiếu bằng test với phí CSL tính ra. Nếu vẫn chưa chắc thì chọn cách đếm hơi dư (khai thừa là hướng an toàn).

## 2. Tra UTxO theo `txHash#index` (core, provider, bridge)

### 2.1. `IFetcher` (`packages/core/src/types/wallet/fetcher.ts`)

Thêm method **tuỳ chọn** để không phá các fetcher tự viết của người dùng:

```ts
fetchUTxOsByRef?(refs: { txHash: string; outputIndex: number }[]): Promise<UTxO[]>
```

UTxO trả về phải có `output.scriptRef` khi output chứa reference script.

### 2.2. Provider

| Provider | Cách làm |
|---|---|
| `BlockfrostProvider` | `GET /txs/{hash}/utxos`, lọc output theo index. Nếu output có `reference_script_hash` thì gọi `GET /scripts/{hash}/cbor` và `GET /scripts/{hash}` (lấy loại Plutus) để dựng `scriptRef`. |
| `DemeterProvider` | API tương thích Blockfrost, dùng lại logic trên. Lỗi HTTP bọc bằng `ProviderHttpError` như các method hiện có. |
| `OgmiosProvider` | `queryLedgerState/utxo` với `outputReferences`, đọc `script` trong kết quả. |

Gom các ref trùng `txHash` để giảm số request. Ref không tồn tại thì không trả về (để `TxBuilder` báo lỗi), lỗi mạng thì throw.

### 2.3. Hydra (`packages/hydra-bridge`)

Trong head không có provider L1, nhưng snapshot UTxO của Hydra đã có `referenceScript.cborHex`. Thêm cách lấy một `IFetcher` từ bridge, ví dụ `bridge.asFetcher()`:

- `fetchUTxOsByRef` đọc từ cache snapshot (gọi `querySnapshotUtxo()` nếu cache trống), chuyển `UTxOObject` sang `UTxO` bằng converter có sẵn ở core.
- `fetchAddressUTxOs` lọc snapshot theo địa chỉ.

Như vậy chỉ cần `new TxBuilder({ isHydra: true, fetcher: bridge.asFetcher() })` là SDK tự xác định được size khi build withdraw-zero trong head.

## 3. Sửa withdrawal key-based

1. Mở rộng `Withdrawal`:

```ts
export interface Withdrawal {
	rewardAddress: string
	amount: string
	script?: { scriptCbor: string; version: LanguageVersion }
	scriptRef?: { txHash: string; outputIndex: number; info?: RefScriptInfo; version?: LanguageVersion }
	redeemer?: Redeemer
}
```

2. Viết lại `_addWithdrawalToBuilder` thành `_addWithdrawalsToBuilder()`: gom mọi withdrawal vào một `WithdrawalsBuilder`, gọi `set_withdrawals_builder` một lần, bỏ `set_withdrawals`.
3. Bỏ `try/catch` nuốt lỗi. Throw khi:
   - `RewardAddress.from_address` trả `undefined` (không phải stake address);
   - amount không hợp lệ;
   - cùng một reward address bị thêm hai lần (validate ngay trong `withdrawal()`).
4. ⚠️ Thay đổi hành vi: địa chỉ sai giờ throw thay vì bị bỏ qua. Ghi rõ trong changeset và changelog.

## 4. Withdrawal từ script

1. Method mới: `withdrawalScript(cbor, version = 'V3')`, `withdrawalTxInReference(txHash, idx, info?, version?)`, `withdrawalRedeemerValue(redeemer)`. Tất cả gắn vào withdrawal gần nhất và throw nếu chưa gọi `withdrawal()`. Gọi cả `withdrawalScript` lẫn `withdrawalTxInReference` cho cùng một withdrawal thì throw.
2. Khi build:
   - credential là key mà gắn script thì throw; credential là script mà không có script hay reference thì throw;
   - hash script nhúng (hoặc script tra được từ ref) khác credential thì throw, giống kiểm tra của mint ở `tx-builder/index.ts:1488`;
   - script nhúng: `PlutusScriptSource.new(script)`; reference: `PlutusScriptSource.new_ref_input(hash, input, lang, size)`;
   - witness: `PlutusWitness.new_without_datum(source, redeemer)`, rồi `add_with_plutus_witness`;
   - thiếu redeemer thì dùng `emptyRedeemer({ type: 'constr', tag: 'REWARD' })`.
3. Điều kiện tính lại `script_data_hash` (`tx-builder/index.ts:1361`) xét thêm withdrawal có script. Việc tính lại `script_data_hash` nên chuyển ra sau khi đã thêm cả input, mint và withdrawal, thay vì nằm trong `_addInputsToBuilder`.
4. Collateral: không tự thêm, nhưng nếu tx có redeemer mà thiếu collateral ở chế độ L1 thì giữ hành vi hiện tại (CSL báo lỗi). Ghi chú trong docs rằng withdraw-zero cần collateral như mọi tx có script.
5. Hydra v2.3.0 chấp nhận credential chưa đăng ký nên không cần certificate; trên L1 credential phải được đăng ký trước, ghi chú trong docs.

## 5. Spend và mint bằng reference script

1. **Sửa bug index**: mỗi script input tự giữ nguồn script của nó (`scriptRef` nhúng hoặc `refScript`), bỏ cách lấy `_plutusScripts.get(index)`. `_plutusScripts` có thể bỏ hẳn nếu không còn chỗ dùng. Thêm test lẫn script nhúng và reference để bắt lỗi lệch index.
2. `spendingTxInReference(txHash, idx, info?, version?)`: gắn vào input gần nhất, hash lấy từ payment credential của `address`. Witness dùng `PlutusWitness.new_with_ref` / `new_with_ref_without_datum` (kiểm tra tên chính xác trong CSL 14.1.2) với `PlutusScriptSource.new_ref_input`.
3. `spendingPlutusScript(version)` hiện bắt buộc đã gọi `txInScript()`; sửa để chấp nhận cả input dùng reference script.
4. `mintTxInReference(txHash, idx, info?, version?)`: gắn vào mint gần nhất, hash là `policyId`, dùng thay cho `mintingScript()`. `MintWitness.new_plutus_script(PlutusScriptSource.new_ref_input(...), redeemer)`.
5. Bỏ trùng reference input: khi một UTxO vừa được `txInReference()` vừa dùng làm reference script, hoặc một script dùng cho nhiều mục đích (ví dụ spend và withdraw cùng một script), chỉ để xuất hiện một lần trong `reference_inputs`. Kiểm tra CSL đã tự dedupe hay chưa trước khi tự xử lý.
6. Bổ sung type `MintAsset` và `TxIn` tương ứng.

## 6. Evaluator

1. `_hasRedeemers()` xét thêm withdrawal có redeemer (script withdrawal luôn có redeemer, kể cả `emptyRedeemer`).
2. `_applyEvaluatedExUnits` xử lý `REWARD`: dựng thứ tự từ `body.withdrawals().keys()` của tx đã build, map index → reward address → withdrawal đang staged, thay redeemer bằng `_redeemerWithExUnits`. Viết test xác nhận thứ tự keys khớp với index redeemer mà CSL gán.
3. Thêm `'REWARD'` vào `MAPPED_TAGS` (`packages/evaluator/src/evaluator.ts:29`) và cập nhật comment ở `evaluator.ts:139`, `tx-builder/index.ts:948`, `:993`.
4. Kiểm tra evaluator resolve được UTxO reference (script nằm trong reference input) khi tính ExUnits.

## 7. Test

| File | Case |
|---|---|
| `__tests__/unit/tx-builder/withdrawal.test.ts` (mới) | key-based: nhiều withdrawal đều có trong tx; địa chỉ sai throw; trùng địa chỉ throw. Script nhúng V1/V2/V3: script có trong witness set, có redeemer `REWARD`, có `script_data_hash`. Hash lệch throw; credential sai loại throw; gọi cả nhúng và ref throw. Reference: đủ 3 dạng `refInfo`, tự resolve qua fetcher mock, thiếu fetcher thì throw đúng thông điệp. Build ở chế độ Hydra. Remap ExUnits `REWARD` với evaluator mock và multiplier. Kết hợp withdraw-zero + spend script + mint trong một tx. |
| `script-spend.test.ts` | spend bằng reference script; nhiều script input lẫn nhúng và reference (bug index); `spendingPlutusScript` với ref. |
| `reference-input.test.ts` | dedupe reference input; `txInReference` + reference script cùng UTxO. |
| test mint (thêm vào file phù hợp) | mint bằng reference script; hash ≠ policyId throw. |
| `__tests__/unit/utils/script-size.test.ts` (mới) | `getScriptSize` với CBOR 1 lớp và 2 lớp; đối chiếu với phí CSL. |
| `packages/core/__tests__` | `fetchUTxOsByRef` của Blockfrost/Demeter/Ogmios với HTTP mock: có và không có reference script, ref không tồn tại, lỗi HTTP. |
| `packages/hydra-bridge/__tests__` | `asFetcher()` đọc snapshot, chuyển `referenceScript` sang `scriptRef`. |
| `golden/` | fixture withdraw-zero với script always-true (nhúng và reference). |
| `packages/evaluator` (integration) | ExUnits cho `REWARD`, không còn `unmapped`. |

Chạy `pnpm test`, `pnpm lint`, `pnpm build:packages` trước khi mở PR.

## 8. Tài liệu

1. `packages/hydra-transaction/README.md`: mục withdraw-zero (nhúng CBOR, reference script, tự resolve qua fetcher, dùng trong Hydra với `bridge.asFetcher()`), mục spend/mint bằng reference script, giải thích `scriptSize`.
2. docs-v2, viết đủ **EN, VI và JA** (`apps/docs-v2/content/{en,vi,ja}`):
   - `4.api/4.transaction.md`: các method mới, `RefScriptInfo`, `getScriptSize`, thay đổi hành vi của `withdrawal()`;
   - `4.api/2.core.md`: `IFetcher.fetchUTxOsByRef`;
   - `4.api/3.bridge.md`: `asFetcher()`;
   - `2.guides/3.transactions.md`: hướng dẫn withdraw-zero và reference script từ đầu đến cuối;
   - `5.resources/1.changelog.md`: entry mới ở đầu, chuyển nhãn `(Latest)` sang.
3. Cập nhật `sdk-ai-agent/sdk-api-metadata.json` cho các API mới.
4. Sửa `CLAUDE.md`: docs-v2 không còn "English only" mà có EN/VI/JA, phải cập nhật cả ba.
5. Changeset: minor cho `transaction`, `core`, `bridge`; patch cho `evaluator`.

## 9. Thứ tự thực hiện (commit)

1. `feat(core): add optional IFetcher.fetchUTxOsByRef and implement it in providers`
2. `feat(bridge): expose snapshot UTxOs as an IFetcher`
3. `fix(transaction): keep every withdrawal and surface invalid reward addresses`
4. `feat(transaction): support Plutus script withdrawals with embedded or reference scripts`
5. `feat(transaction): spend and mint with reference scripts, fix script witness indexing`
6. `feat(evaluator): remap REWARD exUnits`
7. `test: cover script withdrawals, reference scripts and fetchUTxOsByRef`
8. `docs: document script withdrawals and reference scripts in EN, VI and JA`
9. `chore: add changesets`

## 10. Rủi ro và điểm cần kiểm chứng

- Cách ledger đếm `scriptSize` (mục 1.2).
- Tên chính xác của hàm `PlutusWitness` dùng reference trong CSL 14.1.2.
- Thứ tự key của `Withdrawals` so với index redeemer `REWARD`.
- CSL có tự dedupe reference input khi dùng `new_ref_input` hay không.
- Thay đổi hành vi throw khi reward address sai có thể làm vỡ code người dùng đang vô tình truyền sai, cần nêu rõ trong changelog.

## 11. Trạng thái (2026-12-13)

Đã làm xong trên branch `feat/script-withdrawal-and-ref-scripts`. Khác với kế hoạch ban đầu:

- Phần transaction gộp thành một commit vì thay đổi nằm chung file; test spend/mint bằng reference script nằm trong file mới `reference-script.test.ts`.
- Sửa thêm hai lỗi phát hiện trong lúc làm: reference input của `txInReference()` không được tính vào phí (thêm trước coin selection), và evaluator offline lỗi "Invalid script ref bytes" với mọi reference script.
- Ledger đếm `scriptSize` theo script bọc một lớp (`PlutusScript.bytes()`); xác nhận bằng test chênh lệch phí trên CSL.
- `sdk-api-metadata.json` chưa cập nhật: file được sinh bằng script, đã cũ, sinh lại sẽ viết lại toàn bộ kèm đường dẫn local.
- Test thật trên hydra-node 2.3.0 (offline head, cổng 4002): `packages/hydra-transaction/e2e/script-withdrawal.e2e.test.ts`, 9/9 tx được ledger chấp nhận. Node dùng `minFeeRefScriptCostPerByte=0` nên phí reference script chưa được ledger kiểm chứng; chưa test trên L1.
