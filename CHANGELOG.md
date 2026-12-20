# Changelog

## Unreleased

- `SnapshotView` (returned by `instances.snapshots`) has `id`, an opaque and
  stable identifier such as `rp-0123456789abcdef`, in place of
  `recovery_point_arn`. The server stopped sending `recovery_point_arn` on
  2026-12-20, when it also started listing each dedicated database's daily
  snapshots; before that fix the list came back empty. If your code reads
  `recovery_point_arn`, read `id` instead. `resource_type` is always
  `"volume"` (the database's data disk).

## 1.0.0 — 2026-12-11

- The npm package is now `originchaindb` (it was `@originchain/sdk`). Change
  imports and `require` calls from `@originchain/sdk` to `originchaindb`.
- Handwritten language-native clients around the shared database contract.
- Connect using `OC_URL` and `OC_TOKEN`.
- Consistent SQL, schema, row, vector, full-text and graph namespaces.
- Complete SQL results and explicit partial-batch errors.
- `sql.query` and `sqlOne` refuse a statement that starts with a write, such as
  INSERT, before sending it. When a write still reaches the server, for example
  `SELECT 1; INSERT ...`, the error says that it was applied and must not be retried.
- A failed batch's error message carries the server's reason, and
  `BatchError.rolledBack` says whether the server undid the batch.
- `BigInt` SQL parameters that fit in 64 bits are sent with their exact digits.
- Encoded resource paths, no automatic write retries, and no redirect following.
- Shared HTTP conformance tests and source-only CI.

- Application-managed rotating credential providers and local redacted request observers.
- Native transport configuration and typed row conversion with explicit conversion errors.
- Shared failure tests, pinned cross-language contract, versioned API and migration guides.
- Complete application integration example and manually dispatched live verification.

- Lazy bounded batch writes with acknowledged ranges and explicit unknown outcomes.
- Keyset pages and row iteration over unique immutable string keys, with native cancellation.
- Three-workload transport benchmarks, reviewed CI baselines and public API compatibility guards.
- Fresh application installation checks and signed CI artifact provenance.
- Complete bulk/read/resume example and detailed recovery guidance.

Published on npm as `originchaindb` 1.0.0. The `@originchain/sdk` package is no longer updated.
