# PARADOX Independent Validation Harness (`validation/`)

Repository-local independent validation suite for `v0.7.0` (`DEC-038`). **Not** a workspace package (`pnpm-workspace.yaml` retains exactly `13` packages).

## Non-Circularity Rule

- Modules under `validation/oracles/` MUST have **zero** direct, relative, or transitive imports into `@paradox/*`, `packages/*`, `scripts/*`, or `examples/*`, and may only import sibling oracle files plus allowlisted Node stdlib primitives (`node:crypto`, `node:buffer`, `node:util`).
- Dynamic computed `import(...)`, `require(...)`, `eval(...)`, `new Function(...)`, and `createRequire` are rejected inside `validation/oracles/`.
- Enforced mechanically by `node validation/audit-deps.mjs` (self-tested by `node validation/audit-deps.test.mjs`).

## 5-State Outcome Taxonomy

Every oracle check emits one of `PASS`, `FAIL`, `INCONCLUSIVE`, `NOT_APPLICABLE`, or `ERROR`. Mandatory safety and integrity checks **fail closed** on anything other than `PASS`.

## Commands

```sh
pnpm validation:audit-deps   # Run dependency isolation audit + self-test
pnpm validation:p1           # Run dep audit, defective synthetic fixtures, and live P7.1 oracle checks
```
