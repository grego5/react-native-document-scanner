# 11 — Optimize JS ScanSession synchronization, delta coalescing, and view wrappers

[Back to task index](../TASKS.md)

Status: Completed (`npm run check` verified)
Complexity: Medium
Dependencies: None

## Objective

Preserve structural reference sharing across `ScanSession.synchronize()` when deltas are already received, eliminate O(M·N) full-table rebuilds and O(K²) `shift()` in `drainIncoming()`, eliminate redundant `Object.keys`/`Object.entries`/eager-map allocations in `snapshot()`, and eliminate per-render throwaway handler-map allocations in the 4 Nitro view wrappers.

## Non-goals

Do not change the public TypeScript API (`src/index.ts`, `*.nitro.ts`), do not alter `ScanSession` subscription/versioning/reconciliation semantics or `freezeInDev` immutability guarantees, and do not modify `example/` files (Task 12).

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/architecture.md` — JS snapshot reconciliation and animation-frame batching
- `src/ScanSession.ts` — `equalValue` (`L86-L107`), `drainIncoming` (`L172-L218`), `snapshot` (`L224-L242`), `flush` (`L244-L257`), `synchronize` (`L271-L285`)
- `src/DocumentScanner.tsx` (`L139-L158`), `src/DocumentCropEditor.tsx` (`L46-L49`), `src/ImagePager.tsx` (`L27-L30`), `src/ImageViewer.tsx` (`L36-L39`)
- `src/scanner-contracts.test.cjs` — session delta, version gap, synchronization, and immutability contracts (`L713-L777`, `L879-L896`)

## Current behavior and invariants

- `sourceVersion` strictly increases on every native state change (`drainIncoming` already ignores `next.sourceVersion <= this.sourceVersion`).
- `this.published` (`pages`, `pageIds`, and each `ScanPageMetadata`) is strictly immutable after publication (frozen in dev via `freezeInDev`). Never mutate `this.published` or its nested maps/arrays in place.
- Awaited mutations (`setFilter`, `setShadowRemoval`, `setDocumentCrop`, `removePage`, `setPageOrder`, `importImage`, `importFromLibrary`, `close`) must publish accepted native state synchronously before resolving.
- `Object.create(null)` prototype safety must be preserved for `pages` records.
- View wrapper handler refs must still update inside `useLayoutEffect` (not during render) for React Concurrent Mode / StrictMode safety.

## Implementation steps

1. **Fix `ScanSession.synchronize()` version guard (`src/ScanSession.ts`):**
   - On `L274`, change `if (full.sourceVersion >= this.sourceVersion)` to `if (full.sourceVersion > this.sourceVersion)`.
   - When `full.sourceVersion === this.sourceVersion`, keep any existing `this.pending` (which already shares references for unchanged pages with `this.published.pages`), cancel any queued animation frame, and call `this.flush()`. When `this.pending` is already `undefined` at the same `sourceVersion`, `flush()` publishes nothing and skips all $O(N)$ deep equality work.
2. **Make `drainIncoming()` copy-on-write per frame batch (`src/ScanSession.ts`):**
   - Replace `while ((next = this.incoming.shift()) !== undefined)` (`L177`) with an index loop (`for (let i = 0; i < this.incoming.length; i++)`) and reset `this.incoming.length = 0` inside `finally` (ensuring any events pushed re-entrantly during the loop are still processed by checking `i < this.incoming.length`).
   - Track `private pendingOwnsPages = false` and `private pendingOwnsPageIds = false` (both reset to `false` whenever `this.pending` is cleared in `flush()`/`release()` or replaced by a full snapshot/closed snapshot).
   - On the first incremental delta in a frame batch, clone `base.pages` once into a mutable `Object.create(null)` map (`pendingOwnsPages = true`); on subsequent deltas in the same frame batch, mutate `this.pending.pages` in place (`delete pages[removedId]`, `pages[id] = updatedPages[id]`) in $O(\text{updated} + \text{removed})$ instead of copying all $N$ pages per delta. Use `for (const id in updatedPages)` with `hasOwnProperty` instead of `Object.keys(updatedPages)`.
   - Similarly, copy `pageIds` once on first ID mutation (`pendingOwnsPageIds = true`) and update in place when subsequent deltas in the same batch append/remove IDs (note: handle `next.pageIds !== undefined` by adopting `next.pageIds` with `pendingOwnsPageIds = false`, and ensure `removedPageIds` + `updatedPages` overlap semantics match existing `L198-L204` exactly).
3. **Eliminate eager allocations and double `Object.keys` in `snapshot()` (`src/ScanSession.ts`):**
   - Track `private publishedPageCount = 0` (initialized when `this.published` is created and updated on publish).
   - Add a flat `equalStringArray(a: readonly string[], b: readonly string[]): boolean` `for` loop replacing `equalValue(previous.pageIds, source.pageIds)` (no closure allocation or recursive `equalValue`).
   - In `snapshot()`, iterate `for (const id in source.pages)` (with `hasOwnProperty` guard if `source` came from a native full snapshot), counting keys in `sourceCount`. Keep `let pages: Record<string, ScanPageMetadata> | undefined` unallocated until the first page differs from `previous.pages[id]` (or `previous === undefined`), lazily copying previously verified unchanged entries when the first change occurs (or allocating once if `sourceCount !== this.publishedPageCount` after the loop, indicating a pure removal).
   - Fast-path `if (old === value)` before calling `equalValue(old, value)` so reference-shared entries from incremental deltas cost a single pointer check.
4. **Eliminate per-render throwaway handler objects in the 4 Nitro view wrappers (`DocumentScanner.tsx`, `DocumentCropEditor.tsx`, `ImagePager.tsx`, `ImageViewer.tsx`):**
   - Replace `const handlers = useRef({ ... }); useLayoutEffect(() => { handlers.current = { ... } })` with a single lazily initialized persistent `handlers.current` object whose properties are updated in place inside `useLayoutEffect`.

## Ownership and boundary rules

- `this.published` and its `pages`/`pageIds` must remain strictly immutable after `flush()` hands them to React subscribers; always clear `pendingOwnsPages`/`pendingOwnsPageIds` in `flush()` before returning.
- Do not change Nitro bridge signatures or `ScanSession.nitro.ts`.

## Tests and expected results

- `npm run check` (library typecheck, example typecheck, and all existing tests in `src/scanner-contracts.test.cjs`) must pass unchanged.
- Add contract tests in `src/scanner-contracts.test.cjs` verifying:
  - After a delta at `sourceVersion = V` is delivered and `synchronize()` runs for the same `V`, unchanged page objects in `getSession().pages` preserve strict `===` identity and `equalValue`/re-copying does not replace them, and an already-flushed `V` does not bump `snapshot.version` or re-notify subscribers.
  - A multi-delta frame burst covering explicit `pageIds` order, add/remove/re-add in the same frame, version gaps falling back to `getSession()`, and `closed` arriving during publication produces the exact expected `pageIds` and `pages` without mutating the previously published snapshot.
  - A pure page removal (where remaining pages are unchanged) still updates `snapshot.pages` and `snapshot.pageIds` accurately without leaking the removed key.

## Validation commands

- `npm run check` (runs `typecheck`, `typecheck:example`, and `test:contracts`).
- `git diff --check`.

## Completion criteria

- `synchronize()` uses `>` so already-received deltas retain structural sharing and already-flushed versions do no redundant diffing.
- `drainIncoming()` uses an index loop and per-frame COW mutations; `snapshot()` uses `publishedPageCount`, `for..in`, lazy map allocation, and `equalStringArray`.
- All 4 Nitro view wrappers mutate a persistent `handlers.current` object inside `useLayoutEffect`.
- `npm run check` and `git diff --check` pass with zero failures.

## Proposed commit title

perf(js): preserve structural sharing in ScanSession sync and COW delta batches
