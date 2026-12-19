Keep the scanner usable after a confirmed deletion, even when React still refers to the removed page. Cancel can undo other edits while the deletion remains permanent.

# In scope

- Keep the existing confirmation and permanent deletion behavior.

- Remove `ImagePager.pageIds` from the public API and both native platforms. The pager follows session order. Callers that relied on the prop must use `session.setPageOrder()` and rebuild with the new native bindings.

- Handle a missing or unknown `selectedPageId` silently on both platforms. Keep the displayed page if it still exists. Otherwise show the page at the same index, or the last remaining page if the index is past the end.

# Implementation steps

1. Update the existing tests in `ImagePagerTests.swift` and `ImagePagerViewTest.kt`. Drive reordering through the session. Replace assertions that expect a blank pager with the selection checks below. Simulate deletion before React updates its selection.

2. In both `HybridImagePagerView` implementations, remove the order write and previous input tracking. Read the current order from the session. Ignore missing selections while preserving genuine load errors and session cleanup. In Android’s `ImagePagerView.kt`, keep the index in bounds as iOS already does. Avoid emitting a swipe event for this fallback.

3. Remove the prop and its forwarding code in `src/ImagePager.tsx` and `src/ImagePager.nitro.ts`. Run `npm run nitrogen` and review the generated changes. Land the native and TypeScript edits together. Keep snapshot IDs, export arguments and thumbnail lists intact.

4. Document the breaking change in the integration guide. Neither the example pager nor the current agent pager passes the prop. Consumers that used it for reordering should call the session command.

# Validation

- Run `npm run check` for library and example types and JS contracts. Verify the pager no longer exposes the prop.

- On Android, select a target with `adb devices` and run `npm run test:device -- -Device <serial> -Class com.margelo.nitro.documentscanner.ImagePagerViewTest` with the matching architecture.

- On iOS, run `ImagePagerTests` from the ScaffoldTests suite on the supported Intel simulator through the docscanner Mac environment or iOS validation workflow.

- In a rebuilt host, reopen a saved scan, delete a selected page, swipe, then cancel and reopen. Verify the deletion persists without alerts. Report builds, automated tests and manual checks separately.

# How to verify selection

- Delete B from A, B, C while viewing B. Show C immediately, even while React still requests B. Deleting C next shows A. Deleting A clears the pager.

- Repeated stale IDs cause no alert, `onError`, or blank frame while pages remain. A later valid selection takes effect. Keep `onPageChange` for swipes.

- Reorder through the session and keep the selected page by ID. Closing or replacing the session clears old bindings so no old page remains visible.

# Out of scope

- Restoring deleted pages on Cancel.
