# 12 — Stabilize example scanner and review renders, modals, and lookups

[Back to task index](../TASKS.md)

Status: Completed (`npm run check` verified)
Complexity: Low
Dependencies: None

## Objective

Restore `memo(Tile)` effectiveness in `PageStrip`, stop live camera state updates from re-rendering the hidden `ReviewPanel` and up to 50 `PageThumbnail` tiles, eliminate per-render `BackHandler` teardown/re-registration, stop `SheetModal` from rebuilding `Animated.interpolate()` nodes while closed, stabilize `<Camera>` object props, skip redundant startup `settings.json` writes, and replace per-render linear scans (`pageIds.includes`, `FILTERS.find`, `pageIds.filter`) with O(1) or memoized lookups.

## Non-goals

Do not unmount `ReviewPanel` / `PreviewMode` / `ImagePager` while hidden or cropping (`ReviewPanel.tsx:40` and `scanner-contracts.test.cjs:451` require keeping `ImagePager` mounted), do not alter visual design or user flows, and do not modify library files in `src/`.

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/integration.md` — example app ownership and review/camera retention
- `example/hooks/useScanReview.ts` (`L1-L75`) and `example/lib/scanSession.ts` (`L19-L55`)
- `example/components/PageStrip.tsx` (`L1-L39`)
- `example/components/ReviewPanel.tsx` (`L40-L245`)
- `example/components/SheetModal.tsx` (`L1-L56`)
- `example/app/index.tsx` (`L50-L90`, `L135-L176`, `L230-L285`, `L400-L430`)
- `example/components/ActionButton.tsx`, `example/components/ShutterButton.tsx`, `example/styles.ts`
- `src/scanner-contracts.test.cjs` — `sessionReducer` / review retention contracts (`L247`, `L451`)

## Current behavior and invariants

- `ReviewPanel` stays mounted above `<Camera>` so hiding preview or entering crop mode never unmounts `ImagePager`.
- `useScanReview` reconciles `selectedId` / `review.pageId` synchronously during render when `metadata.pageIds` removes the active page so downstream views never render a deleted page ID for a frame.
- `SheetModal` animates open/close over 220 ms via `useNativeDriver: true`; `present` stays `true` until the close animation finishes.
- `deletePage(pageId)` selects the next page (or previous page when deleting the last page, or `null` when deleting the only page) using the pre-removal order.

## Implementation steps

1. **Stabilize `useScanReview` callbacks and fix O(N) membership/delete paths (`example/hooks/useScanReview.ts`, `example/lib/scanSession.ts`):**
   - Keep mutable latest references (`pageRef`, `stateRef`, `pageIdsRef`, `resetRef`) updated via refs, and wrap all returned action callbacks (`select`, `run`, `reviewCapture`, `importPages`, `navigate`, `startCrop`, `cancelCrop`, `submitCrop`, `setShadowRemoval`, `setFilter`, `dismissReview`, `deletePage`, `reset`) in `useCallback` with stable dependencies (`[native]` or `[]`) so `session.select` and sibling actions keep referential identity across renders.
   - Memoize `selectedIndex = useMemo(() => (state.selectedId ? metadata.pageIds.indexOf(state.selectedId) : -1), [metadata.pageIds, state.selectedId])` upstream in `useScanReview` and expose it alongside `page` so downstream components do not re-scan `pageIds`.
   - Reconcile membership only when `metadata.pageIds` changes (comparing against `lastPageIdsRef`), and check membership via O(1) `Object.prototype.hasOwnProperty.call(metadata.pages, id)` (updating `sessionReducer` to accept `pages` or a membership predicate/set—check `src/scanner-contracts.test.cjs` callers of `sessionReducer` first and preserve its exported test signature if tested directly!).
   - In `deletePage`, replace `metadata.pageIds.filter(...)` + `indexOf` (`L33-L35`) with a single `indexOf` only when `state.selectedId === pageId`: `nextId = idx >= 0 ? (pageIds[idx + 1] ?? pageIds[idx - 1] ?? null) : null` (zero array allocation).
2. **Restore `memo(Tile)` and eliminate redundant lookups/subtrees in `PageStrip` and `ReviewPanel` (`example/components/PageStrip.tsx`, `example/components/ReviewPanel.tsx`):**
   - Change `PageStrip` and `Tile` `onSelect` prop from `(index: number) => void` to `(pageId: string) => void`, pass stable `session.select` (or a ref-gated stable callback checking `canNavigateRef.current`) directly without depending on `pageIds`, and memoize `Tile`'s `onPress` via `useCallback(() => onSelect(pageId), [onSelect, pageId])`.
   - Wrap `PageStrip` and `ReviewPanel` in `React.memo`, memoize `useScanReview`'s returned `session` object via `useMemo` (otherwise `<ReviewPanel session={session} />` receives a fresh object on every `index.tsx` render and `memo(ReviewPanel)` is bypassed), and stabilize `onNewScan` in `example/app/index.tsx`.
   - Hoist `const FILTER_LABELS: Record<DocumentFilter, string>` at module scope in `ReviewPanel.tsx`, replacing `FILTERS.find((item) => item.value === filter)!.label` (`L176`) with `FILTER_LABELS[filter]`.
   - Compute `const failure = page?.renderFailure ?? page?.analysisFailure` once (`L157-L164`) and compute `failureMessage` via `useMemo` keyed on `failure?.code` instead of constructing `new ScannerError(...)` every render.
   - Pass already-computed `review` / `cropping` from `ReviewPanel` into `PreviewMode` instead of recomputing `session.screen.type === 'review'`, and extract `FilterSheetContent` as a small component (or pass render props) so `FILTERS.map(...)` and `<ExportSheet />` elements are not constructed while `SheetModal` is closed.
3. **Fix `SheetModal` Animated node churn (`example/components/SheetModal.tsx`):**
   - Memoize `translateY = useMemo(() => progress.interpolate({ inputRange: [0, 1], outputRange: [height, 0] }), [progress, height])`, `backdropStyle`, `sheetTransformStyle`, and `safeAreaStyle`.
   - Early-return `null` when `!present && !visible`, avoiding `<Modal>` and `<Animated.View>` reconciliation on all 3 mounted modals while closed (keeping the 220 ms close animation intact because `present` stays `true` until animation completion).
4. **Fix `BackHandler`, `<Camera>` prop objects, startup disk write, and camera-state render isolation (`example/app/index.tsx`, `example/styles.ts`, `example/components/ActionButton.tsx`):**
   - Store the `hardwareBackPress` callback in a ref (updated in `useLayoutEffect`) and register `BackHandler.addEventListener('hardwareBackPress', ...)` once in `useEffect(..., [])`.
   - Hoist `const OUTPUT_OPTIONS = { ...CAPTURE_PAPER, format: 'auto' } as const` and memoize `lowQualityControl` (`[shared.lowQualityControl]`) and `imageCorrection` (`[removeShadows]`) (or use static module constants for the 2 boolean variants); pass `highResolutionPhoto={mode === 'photo' ? highResolutionPhoto : undefined}` instead of spreading an inline object.
   - Guard `saveSettings` (`L81`) with a `didMount` ref so cold app startup does not synchronously write `settings.json` back to disk unchanged.
   - Memoize the `insets` padding container style on `[insets.top, insets.bottom, insets.left, insets.right]` and hoist static combined styles (such as `centeredTuningLabel` in `ActionButton.tsx` and `pageThumbnailSelected` combined style in `PageStrip.tsx`) into `StyleSheet.create`.
   - Isolate high-frequency live camera UI state (`documentState`, `captureState`, `waitReason`, `message`) into a dedicated child component or keep `ReviewPanel` memoized with stable props so live camera status transitions do not re-render hidden `ReviewPanel` / `PageStrip` / `Tile` trees.

## Ownership and boundary rules

- Preserve `sessionReducer`'s exported signature if `src/scanner-contracts.test.cjs` imports and invokes it directly; verify all callers before altering parameters.
- Never unmount `ImagePager` while hidden or cropping.
- Keep `useEffect` / `useLayoutEffect` ref synchronization compatible with React 19 StrictMode.

## Tests and expected results

- `npm run check` (library typecheck, example typecheck, and `src/scanner-contracts.test.cjs`) must pass with zero errors or contract regressions.
- Add or verify contract tests in `src/scanner-contracts.test.cjs` confirming `sessionReducer` membership reconciliation and `deletePage` next-selection behavior (first, middle, last, only, and non-selected page deletion).

## Validation commands

- `npm run check`.
- `git diff --check`.
- Optional manual/UI verification on device/emulator (when available): verify camera live tracking, multi-page capture, thumbnail strip tap/swipe, filter sheet, export sheet, crop enter/cancel/submit, and hardware back button behavior.

## Completion criteria

- `useScanReview` returns referentially stable action callbacks and memoized `selectedIndex`, and `deletePage` does zero array allocations.
- `memo(Tile)` skips re-rendering unaffected tiles on selection changes and live camera updates.
- `SheetModal` memoizes `progress.interpolate(...)` and returns `null` when closed (`!present && !visible`).
- `BackHandler` registers once on mount, `<Camera>` receives stable prop references, `settings.json` is not rewritten on initial mount, and `FILTERS.find` is replaced by `FILTER_LABELS`.
- `npm run check` and `git diff --check` pass cleanly.

## Proposed commit title

perf(example): stabilize review callbacks, memoized tiles, modals, and camera props
