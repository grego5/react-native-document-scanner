import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { Alert } from 'react-native'
import type { CropEditorRef, DocumentFilter, ScanSession as NativeScanSession } from 'react-native-document-scanner'
import { errorMessage } from '../lib/errorMessage'
import { INITIAL_SESSION, sessionReducer } from '../lib/scanSession'

/** UI state for one fixed native session. The parent owns creation and close. */
export function useScanReview(native: NativeScanSession, reset: () => void) {
  const metadata = useSyncExternalStore(native.subscribe, native.getSession)
  const [storedState, dispatch] = useReducer(
    (state: typeof INITIAL_SESSION, action: Parameters<typeof sessionReducer>[1]) =>
      sessionReducer(state, action, metadata.pageIds, metadata.pages),
    INITIAL_SESSION,
  )
  const membership = { type: 'membership' as const, pageIds: metadata.pageIds }
  const state = sessionReducer(storedState, membership, metadata.pageIds, metadata.pages)
  // Reconcile UI selection when native membership changes.
  if (state !== storedState) dispatch(membership)
  const [working, setWorking] = useState(false)
  const operationLock = useRef(false)
  const page = state.selectedId == null ? undefined : metadata.pages[state.selectedId]
  const selectedIndex = useMemo(
    () => (state.selectedId == null ? -1 : metadata.pageIds.indexOf(state.selectedId)),
    [metadata.pageIds, state.selectedId],
  )
  const latest = useRef({ metadata, state, page, reset })
  useLayoutEffect(() => {
    latest.current.metadata = metadata
    latest.current.state = state
    latest.current.page = page
    latest.current.reset = reset
  })

  const run = useCallback(async (operation: () => Promise<void>) => {
    if (operationLock.current) return
    operationLock.current = true
    setWorking(true)
    try { await operation() }
    finally { operationLock.current = false; setWorking(false) }
  }, [])

  const command = useCallback((operation: () => Promise<void>) => {
    void run(operation).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'AbortError') return
      Alert.alert('Page', errorMessage(error, 'Could not update the page.'))
    })
  }, [run])

  const removePageInternal = useCallback(async (pageId: string) => {
    const { metadata: beforeMeta, state: beforeState } = latest.current
    let nextId = beforeState.selectedId
    if (beforeState.selectedId === pageId) {
      const idx = beforeMeta.pageIds.indexOf(pageId)
      nextId = idx >= 0 ? (beforeMeta.pageIds[idx + 1] ?? beforeMeta.pageIds[idx - 1] ?? null) : null
    }
    await native.removePage(pageId)
    dispatch({ type: 'delete', pageId, nextId })
  }, [native])

  const resetSession = useCallback(() => { if (!operationLock.current) latest.current.reset() }, [])
  const reviewCapture = useCallback((pageId: string) => dispatch({ type: 'captured', pageId }), [])
  const importPages = useCallback((operation: () => Promise<readonly string[] | undefined>) =>
    run(async () => {
      const pageIds = await operation()
      const [first] = pageIds ?? []
      if (pageIds?.length === 1 && first != null) dispatch({ type: 'captured', pageId: first })
      else if (pageIds != null && pageIds.length > 1) dispatch({ type: 'navigate', screen: 'summary' })
    }), [run])
  const navigate = useCallback((screen: 'camera' | 'summary') => {
    if (!operationLock.current) dispatch({ type: 'navigate', screen })
  }, [])
  const startCrop = useCallback(() => { if (latest.current.page) dispatch({ type: 'start-crop' }) }, [])
  const cancelCrop = useCallback(() => { if (!operationLock.current) dispatch({ type: 'end-crop' }) }, [])
  const submitCrop = useCallback((editor: CropEditorRef) => {
    const screen = latest.current.state.screen
    if (screen.type !== 'review' || !screen.cropping) return
    command(async () => {
      await editor.submit()
      dispatch({ type: 'end-crop' })
    })
  }, [command])
  const setShadowRemoval = useCallback((value: boolean) => {
    const currentPage = latest.current.page
    if (currentPage) command(() => native.setShadowRemoval(currentPage.id, value))
  }, [command, native])
  const setFilter = useCallback((filter: DocumentFilter) => {
    const currentPage = latest.current.page
    if (currentPage) command(() => native.setFilter(currentPage.id, filter))
  }, [command, native])
  const dismissReview = useCallback(() => {
    if (operationLock.current) return
    const screen = latest.current.state.screen
    if (screen.type === 'review' && screen.origin === 'capture') command(() => removePageInternal(screen.pageId))
    else dispatch({ type: 'navigate', screen: 'summary' })
  }, [command, removePageInternal])
  const select = useCallback((pageId: string) => dispatch({ type: 'select', pageId }), [])
  const deletePage = useCallback((pageId: string) => command(() => removePageInternal(pageId)), [command, removePageInternal])

  return useMemo(() => ({
    selectedId: state.selectedId,
    screen: state.screen,
    native,
    page,
    selectedIndex,
    pageIds: metadata.pageIds,
    working,
    reset: resetSession,
    reviewCapture,
    run,
    /**
     * Runs an import as the current operation and routes its admitted page IDs while still owning it: one page opens
     * review, several open the summary, none stays put.
     */
    importPages,
    navigate,
    startCrop,
    cancelCrop,
    submitCrop,
    setShadowRemoval,
    setFilter,
    dismissReview,
    select,
    deletePage,
  }), [
    state.selectedId,
    state.screen,
    native,
    page,
    selectedIndex,
    metadata.pageIds,
    working,
    resetSession,
    reviewCapture,
    run,
    importPages,
    navigate,
    startCrop,
    cancelCrop,
    submitCrop,
    setShadowRemoval,
    setFilter,
    dismissReview,
    select,
    deletePage,
  ])
}
export type ScanReview = ReturnType<typeof useScanReview>
