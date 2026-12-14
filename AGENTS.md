# pactmd — Agent Entrypoint

Local-first AI documentation semantic governance & execution CLI. Keep this file concise (<= 100 lines) and route detailed rules to the authoritative docs below.

## Global Invariants

- **INV-01**: `@pactmd/core` MUST NEVER depend on CLI or terminal UI libraries (`commander`, `@clack/prompts`, `chalk`, etc.). Core remains a pure, embeddable engine.
- **INV-02**: NEVER introduce heavy native-compilation dependencies (such as `tree-sitter`); keep cross-language repo analysis pure JS/TS and zero-config.
- **INV-03**: Every semantic `Finding` MUST pass the 4-step deterministic hallucination guard (`docQuote` exact match, real code evidence path, clean patchability, confidence & ignore filter) before emission.
- **INV-04**: All ignore fingerprints MUST be drift-resistant content hashes (`sha256` over `ruleId|docPath|headingPath|anchorOrQuote`), NEVER dependent on line numbers.
- **INV-05**: Default operations are strictly read-only; NEVER silently rewrite user documentation without explicit opt-in.
- **INV-06**: Keep all workspace documentation clean and non-duplicated; temporary notes or scratch drafts belong in `.pactmd/scratch/` (gitignored).

## Verification Commands

- Install dependencies: `pnpm install`
- Build all packages: `pnpm build`
- Typecheck: `pnpm typecheck`
- Run full test suite: `pnpm test`
- Run benchmark suite: `pnpm pactmd bench`
- Self-check workspace docs: `pnpm pactmd scan`

## Documentation Routing

| Topic | Authoritative Document |
| :--- | :--- |
| Installation, everyday use and licensing | [README.md](./README.md) |
| Product positioning, principles, commands & milestones (What & Why) | [docs/SPEC.md](./docs/SPEC.md) |
| Architecture, 3-stage gate, semantic judges, schemas & benchmark (How) | [docs/DESIGN.md](./docs/DESIGN.md) |

## Workspace Layout

- `packages/core/` — Pure governance engine (`@pactmd/core`)
- `packages/cli/` — Thin CLI entrypoint (`@pactmd/cli`)
- `fixtures/` — Cross-language benchmark repository and ground truth
