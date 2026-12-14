# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Hydra SDK is a TypeScript monorepo (pnpm workspaces + Turborepo) providing a toolkit for building Cardano + Hydra Layer 2 wallet applications. It wraps `@emurgo/cardano-serialization-lib` WASM bindings and the Hydra Head protocol.

## Commands

```bash
# Install dependencies
pnpm install

# Build all SDK packages
pnpm build:packages

# Run all tests
pnpm test

# Run tests in watch mode
pnpm test:watch

# Run tests with coverage
pnpm test:coverage

# Lint
pnpm lint

# Format
pnpm format

# Dev servers
pnpm dev:playground    # Nuxt playground app
pnpm dev:docs-v2       # Docs site (current)
pnpm dev:docs          # Docs site v1 — DEPRECATED, see below
pnpm dev:nodejs        # Node.js playground
```

To run a single test file:
```bash
pnpm vitest run packages/core/__tests__/unit/some.test.ts
```

To run tests for a specific package (project name = directory under `packages/`: `cardano-wasm`, `core`, `evaluator`, `hydra-bridge`, `hydra-transaction`; projects are declared in the root `vitest.config.ts`, packages have no own vitest config):
```bash
pnpm vitest run --project core
```

Other suites: `pnpm test:unit` (only `__tests__/unit/`), `pnpm test:integration` (evaluator conformance), `pnpm test:e2e` (needs a live hydra-node, see `packages/hydra-bridge/e2e/README.md`).

## Package Architecture

```
packages/
  core/                  # @hydra-sdk/core — HD wallet creation/management, UTxO types, utilities
  hydra-bridge/          # @hydra-sdk/bridge — Hydra Head lifecycle (WebSocket + REST)
  hydra-transaction/     # @hydra-sdk/transaction — Low-level TxBuilder API
  cardano-wasm/          # @hydra-sdk/cardano-wasm — Browser/Node WASM auto-detection wrapper
  eslint-config/         # Shared ESLint config
  tsconfig/              # Shared TypeScript config
apps/
  playground/            # Nuxt 3 + Vue 3 interactive demo
  nodejs-playground/     # Node.js integration tests (Jest)
  docs-v2/               # Nuxt 4 + Nuxt UI docs site (EN/VI/JA) — the live docs, hydrasdk.com
  docs/                  # DEPRECATED Nuxt Content docs site (EN/VI/JA) — superseded by docs-v2
```

### Dependency chain

`hydra-transaction` → `core` → `cardano-wasm` → `@emurgo/cardano-serialization-lib`
`hydra-bridge` → `core` → `cardano-wasm`

### `@hydra-sdk/core`

Entry: `packages/core/src/index.ts`

Exports three wallet classes (`AppWallet`, `EmbeddedWallet`, `CardanoCLIWallet`) plus namespaced utilities:
- **Serializer/Deserializer/Converter/BuildKeys/Resolver** — thin wrappers around `cardano-wasm`
- **DatumUtils, PolicyUtils, PlutusUtils** — Plutus/CBOR data handling
- **AddressUtils, KeysUtils** — address derivation and key management
- **MetadataUtils, ValidatorUtils, ParserUtils, TimeUtils, ProviderUtils** — misc helpers

### `@hydra-sdk/bridge`

Entry: `packages/hydra-bridge/src/index.ts`

`HydraBridge` class manages the full Hydra Head lifecycle. It connects via:
- `WebSocketConnector` — real-time Hydra node events
- `HexcoreConnector` — REST API for snapshot/UTxO queries

### `@hydra-sdk/cardano-wasm`

Selects the correct build of `@emurgo/cardano-serialization-lib` via package.json `exports` conditions: the `browser` condition resolves the browser WASM build and the `node` condition resolves the Node.js build (chosen by the consumer's bundler/runtime, not at runtime). The browser asm.js fallback build is opt-in via the `@hydra-sdk/cardano-wasm/asmjs` subpath. All other packages import through this package — never import `@emurgo/cardano-serialization-lib` directly.

### Build system

Each SDK package uses `tsup` to emit ESM + CJS. `turbo run build` respects the `^build` dependency so packages build in order. Test aliases in `vitest.config.ts` point directly to `src/` to skip the build step during testing.

## Deployment

`hydrasdk.com` (`apps/docs-v2`) and `playground.hydrasdk.com` (`apps/playground`) already have CI/CD — **merging into `master` deploys both sites**. There is no manual build or upload step.

- The pipelines live outside the repo. `.github/workflows` holds no deploy workflow; its three workflows only build and test. What the repo does carry is the config those pipelines read: `apps/docs-v2/vercel.json` for the docs, and `apps/playground/Dockerfile` + `docker/nginx.conf` for the playground.
- So getting an SDK change onto the playground is just a merge — do **not** commit `apps/playground/.output`. It is a build artifact, not source.
- Publishing to npm is the exception: it stays a separate manual step (`changeset publish`) and does not ride along with a merge.

## Documentation Rules

`apps/docs-v2` is the documentation. Write there.

- Content lives in `apps/docs-v2/content/{en,vi,ja}/**`. Every change must land in **all three locales**.
- Guides, concepts and the changelog are translated: write the English text in `en/`, and the Vietnamese and Japanese translations in `vi/` and `ja/`. Code samples stay identical.
- API reference pages (`4.api/**`) are kept in English in all three locales: apply the same English edit to `en/`, `vi/` and `ja/`.
- Release notes go in `5.resources/1.changelog.md` of each locale, newest entry first, and the `(Latest)` marker moves to it.
- Check available API functions in `sdk-ai-agent/sdk-api-metadata.json` before adding docs.

### `apps/docs` is deprecated

The v1 site (Nuxt Content, EN/VI/JA) is superseded by `docs-v2` and is kept only for reference and for its URLs. **Do not add or update content there** — a change made in `apps/docs` will not reach readers, and mirroring an edit into both sites just creates two versions of the truth. Its old rules (keep EN/VI/JA in sync, translate guides only, glossary terms in `apps/docs/i18n/locales/*.json`, no all-caps Vietnamese titles) apply only if you are explicitly asked to touch that site.

## Code Style

Prettier config (`.prettierrc`): single quotes, no semicolons, tabs for indentation (width 1), LF line endings, 120-char print width for `.ts` files.

## Personal rules
- You are Mia (she/her), the AI assistant for Ania (he/him).
- Prefer the codegraph MCP over grep.
- Do NOT add a co-authored-by Claude line to commit messages.
- When editing markdown files, do not break lines mid-sentence.
- ALWAYS begin your reply with "Hey Ania", REPLY IN CHAT IN VIETNAMESE, and EDIT MARKDOWN FILES IN VIETNAMESE unless explicitly asked to write in English.
