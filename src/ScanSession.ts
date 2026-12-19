import type { DocumentFilter, DocumentCorners } from './DocumentScannerProcessor.nitro'
import type {
  ImportImageOptions,
  PageTextScanHandle,
  PageTextScanOptions,
  PageTextScanProgress,
  SessionPdfOptions,
  ScanSessionChange,
  ScanPageMetadata as NativePageMetadata,
  ScanSession as NativeScanSession,
  ScanSessionSnapshot as NativeSnapshot,
} from './ScanSession.nitro'
import type { TextWord } from './TextCamera.nitro'
import { ScannerError, scannerOperation, scannerValue, unwrapScannerResult } from './ScannerError'
import type { ScannerFailure } from './ScannerFailure'
import { validateTextRecognition } from './TextRecognition'

type Immutable<T> = T extends object ? { readonly [Key in keyof T]: Immutable<T[Key]> } : T
export type ScanPageMetadata = Immutable<NativePageMetadata>

export interface ScanSessionSnapshot {
  readonly version: number
  readonly closed: boolean
  readonly pageIds: readonly string[]
  readonly pages: Readonly<Record<string, ScanPageMetadata>>
}

/** One picked image's import: its admitted page, or why it was not admitted. */
export type ImportImageOutcome =
  | { readonly uri: string; readonly pageId: string; readonly error?: undefined }
  | { readonly uri: string; readonly pageId?: undefined; readonly error: Error }

export interface LibraryImportOptions extends ImportImageOptions {
  maxCount?: number
}

/** Options for `ScanSession.findText`: the page read's own options, and a signal that stops the search. */
export interface PageTextFindOptions extends PageTextScanOptions {
  /** Aborting cancels the read in progress and rejects with the signal's reason. */
  signal?: AbortSignal
}

/** The first match `findText` found: the page and page revision it was read from, and what the matcher returned. */
export interface PageTextFound<T> {
  readonly pageId: string
  readonly revision: number
  readonly match: T
}

/**
 * Looks for a match in words read from one page. Each call gets whole lines, in reading order, with their
 * coordinates as fractions of the full page; a line is never split between calls. Returns undefined for no match.
 */
export type PageTextMatcher<T> = (words: readonly TextWord[], pageId: string) => T | undefined

// Pending state can reuse the frozen order from the last publication.
type PendingSnapshot = Omit<NativeSnapshot, 'pageIds'> & { readonly pageIds: readonly string[] }

/**
 * useSyncExternalStore(session.subscribe, session.getSession) reads immutable publications. Awaited mutations publish accepted settings before resolving.
 * Plain stores read getSession(), then subscribe and read again to reconcile a publication between
 * their first read and registration. Subscribe never delivers synchronously.
 */
export interface ScanSession {
  getSession(): ScanSessionSnapshot
  subscribe(listener: () => void): () => void
  setDocumentCrop(pageId: string, corners: DocumentCorners): Promise<void>
  setFilter(pageId: string, filter: DocumentFilter): Promise<void>
  setShadowRemoval(pageId: string, enabled: boolean): Promise<void>
  removePage(pageId: string): Promise<void>
  setPageOrder(pageIds: readonly string[]): Promise<void>
  createPdf(options: SessionPdfOptions): Promise<string>
  createPdf(pageIds: readonly string[], options: SessionPdfOptions): Promise<string>
  exportImages(outputDirectory: string): Promise<string[]>
  exportImages(pageIds: readonly string[], outputDirectory: string): Promise<string[]>
  saveCaptureSample(pageId: string): Promise<string>
  /**
   * Appends a picked image as a page that is analyzed, cropped and filtered like a capture; resolves with its page ID
   * once admitted. Analysis and rendering continue in the background; while the corner model loads the page shows its
   * full image, and an automatic crop follows once the model is ready.
   */
  importImage(uri: string, options?: ImportImageOptions): Promise<string>
  /** Imports images one at a time in order; each succeeds or fails on its own. */
  importImages(uris: readonly string[], options?: ImportImageOptions): Promise<ImportImageOutcome[]>
  /**
   * Presents the system photo picker and imports the picked images in order, like `importImage`; resolves with the
   * admitted page IDs in picked order. Unreadable picks are skipped; cancelling, or admitting none, resolves `[]`.
   * `maxCount` limits the selection; omitted, the system maximum applies.
   */
  importFromLibrary(options?: LibraryImportOptions): Promise<string[]>
  /**
   * The text last selected from a read page in an `ImagePager` or `ImageViewer` showing this session; empty before any.
   * It stays readable after `close()`, so a host can insert it once the scanner is gone. A new selection, an emptied
   * one included, replaces it.
   */
  getSelectedText(): string
  /** Replaces the selected text, as a host clearing it once used. */
  setSelectedText(text: string): void
  /**
   * Scans `pageId` in horizontal bands, emitting `onProgress` as each band starts and finishes (with `band.y` and
   * `band.height` for animating the read position) and caching completed words per page revision and options. A
   * failed scan ends with `done` and `failure` and is not cached.
   */
  readPageText(
    pageId: string,
    options: PageTextScanOptions | undefined,
    onProgress: (progress: PageTextScanProgress) => void,
  ): PageTextScanHandle
  /**
   * Reads `pageIds` in order with `readPageText`, passing each band's words to `match`, and resolves with the first
   * match, cancelling the rest of the read; undefined when no page matched. Completed page reads are cached as by
   * `readPageText`, so searching again reuses them. Rejects with a failed read's error or one `match` throws.
   */
  findText<T>(pageIds: readonly string[], match: PageTextMatcher<T>, options?: PageTextFindOptions): Promise<PageTextFound<T> | undefined>
  close(): Promise<void>
}

/** Internal scheduler boundary for deterministic tests; production uses the platform frame owner. */
interface Frames {
  request(callback: () => void): number
  cancel(id: number): void
}

const platformFrames: Frames = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (id) => cancelAnimationFrame(id),
}

/** React Native's AbortSignal can abort without a reason. */
function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function report(error: unknown): void {
  // Diagnostics must not interrupt other listeners or turn a handled cleanup rejection unhandled.
  try { console.warn('Document scanner session failed.', error) } catch { /* Logging is best effort. */ }
}

function equalStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function equalValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((value: unknown, index: number) => equalValue(value, b[index]))
  }
  // Transport objects are plain value records, with absent optional fields equivalent to undefined.
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  let leftCount = 0
  for (const key in left) {
    if (!Object.prototype.hasOwnProperty.call(left, key) || left[key] === undefined) continue
    if (!Object.prototype.hasOwnProperty.call(right, key) || !equalValue(left[key], right[key])) return false
    leftCount++
  }
  let rightCount = 0
  for (const key in right) {
    if (Object.prototype.hasOwnProperty.call(right, key) && right[key] !== undefined) rightCount++
  }
  return leftCount === rightCount
}

function freezeInDev<T extends object>(value: T): Readonly<T> {
  return __DEV__ ? Object.freeze(value) : value
}

function cloneCorners(corners: TextWord['corners']): TextWord['corners'] {
  return {
    topLeft: { x: corners.topLeft.x, y: corners.topLeft.y },
    topRight: { x: corners.topRight.x, y: corners.topRight.y },
    bottomRight: { x: corners.bottomRight.x, y: corners.bottomRight.y },
    bottomLeft: { x: corners.bottomLeft.x, y: corners.bottomLeft.y },
  }
}

function cloneRegion(region: TextWord['bounds']): TextWord['bounds'] {
  return { x: region.x, y: region.y, width: region.width, height: region.height }
}

function cloneTextWord(word: TextWord): TextWord {
  return {
    text: word.text,
    bounds: cloneRegion(word.bounds),
    corners: cloneCorners(word.corners),
    line: word.line,
    confidence: word.confidence,
    ...(word.characters !== undefined
      ? {
          characters: word.characters.map((ch) => ({
            text: ch.text,
            bounds: cloneRegion(ch.bounds),
            corners: cloneCorners(ch.corners),
            confidence: ch.confidence,
          })),
        }
      : {}),
  }
}

function cloneTextWords(words: readonly TextWord[]): TextWord[] {
  const copy = new Array<TextWord>(words.length)
  for (let i = 0; i < words.length; i++) copy[i] = cloneTextWord(words[i]!)
  return copy
}

function freezeTextWordsInDev(words: TextWord[]): readonly TextWord[] {
  if (!__DEV__) return words
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    Object.freeze(word.bounds)
    Object.freeze(word.corners.topLeft)
    Object.freeze(word.corners.topRight)
    Object.freeze(word.corners.bottomRight)
    Object.freeze(word.corners.bottomLeft)
    Object.freeze(word.corners)
    if (word.characters !== undefined) {
      for (let j = 0; j < word.characters.length; j++) {
        const ch = word.characters[j]!
        Object.freeze(ch.bounds)
        Object.freeze(ch.corners.topLeft)
        Object.freeze(ch.corners.topRight)
        Object.freeze(ch.corners.bottomRight)
        Object.freeze(ch.corners.bottomLeft)
        Object.freeze(ch.corners)
        Object.freeze(ch)
      }
      Object.freeze(word.characters)
    }
    Object.freeze(word)
  }
  return Object.freeze(words)
}

function pageTextCacheKey(options: PageTextScanOptions | undefined): string {
  return JSON.stringify([options?.includeCharacters === true, options?.recognition ?? null])
}

function immutableCopy<T>(value: T): Immutable<T> {
  // These casts retain the relationship between a plain transport value and its recursively copied type.
  if (Array.isArray(value)) return freezeInDev(value.map((item: unknown) => immutableCopy(item))) as Immutable<T>
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const copy: Record<string, unknown> = {}
    for (const key in source) {
      if (!Object.prototype.hasOwnProperty.call(source, key) || source[key] === undefined) continue
      const item = immutableCopy(source[key])
      if (key === '__proto__') {
        Object.defineProperty(copy, key, { value: item, enumerable: true, writable: true, configurable: true })
      } else copy[key] = item
    }
    return freezeInDev(copy) as Immutable<T>
  }
  return value as Immutable<T>
}

class SessionStore implements ScanSession {
  private published: ScanSessionSnapshot
  private publishedPageCount = 0
  private pending: PendingSnapshot | undefined
  private pendingOwnsPages = false
  private pendingOwnsPageIds = false
  private sourceVersion: number
  private readonly incoming: ScanSessionChange[] = []
  private initializing = true
  private receiving = false
  private released = false
  private frame: number | undefined
  private closePromise: Promise<void> | undefined
  private selectedText = ''
  private pageTextCache = new Map<string, { revision: number; key: string; words: readonly TextWord[] }>()
  private readonly activeFinds = new Set<() => void>()
  private readonly unsubscribeNative: () => void
  private readonly listeners = new Set<{ listener: () => void; version: number }>()

  constructor(readonly native: NativeScanSession, private readonly frames: Frames) {
    const registration = scannerValue(
      () => unwrapScannerResult(native.observeResult(this.receive)),
      'processor/unavailable',
    )
    this.unsubscribeNative = registration.unsubscribe
    this.sourceVersion = registration.snapshot.sourceVersion
    this.published = this.snapshot(registration.snapshot, 0)
    this.initializing = false
    if (this.published.closed) this.release()
    else this.drainIncoming()
  }

  getSession = (): ScanSessionSnapshot => this.published

  subscribe = (listener: () => void): (() => void) => {
    const version = this.published.version
    const entry = { listener, version }
    if (!this.released) this.listeners.add(entry)
    return () => { this.listeners.delete(entry) }
  }

  private receive = (snapshot: ScanSessionChange): void => {
    if (this.released) return
    this.incoming.push(snapshot)
    if (!this.initializing) this.drainIncoming()
  }

  private drainIncoming(): void {
    if (this.receiving) return
    this.receiving = true
    try {
      for (let i = 0; i < this.incoming.length; i++) {
        const next = this.incoming[i]!
        if (this.pending?.closed || next.sourceVersion <= this.sourceVersion) continue
        if (next.closed) {
          this.pending = { sourceVersion: next.sourceVersion, closed: true, pageIds: [], pages: Object.create(null) }
          this.pendingOwnsPages = false
          this.pendingOwnsPageIds = false
        } else if (next.sourceVersion !== this.sourceVersion + 1) {
          try {
            const full = scannerValue(() => this.native.getSession(), 'processor/unavailable')
            if (full.sourceVersion < next.sourceVersion) continue
            this.pending = full
            this.pendingOwnsPages = false
            this.pendingOwnsPageIds = false
            this.sourceVersion = full.sourceVersion
            this.schedule()
            continue
          } catch (error) { report(error); continue }
        } else {
          const base = this.pending ?? this.published
          const updatedPages = next.updatedPages
          if (next.pageIds !== undefined) {
            const pageIds = next.pageIds
            const pages: Record<string, NativePageMetadata> = Object.create(null)
            for (let j = 0; j < pageIds.length; j++) {
              const id = pageIds[j]!
              pages[id] = Object.prototype.hasOwnProperty.call(updatedPages, id)
                ? updatedPages[id]! : base.pages[id]!
            }
            this.pending = { sourceVersion: next.sourceVersion, closed: false, pages, pageIds }
            this.pendingOwnsPages = true
            this.pendingOwnsPageIds = false
          } else {
            let pages: Record<string, NativePageMetadata>
            if (this.pending !== undefined && this.pendingOwnsPages) {
              pages = this.pending.pages
            } else {
              pages = Object.create(null)
              for (const id in base.pages) {
                if (Object.prototype.hasOwnProperty.call(base.pages, id)) pages[id] = base.pages[id]!
              }
              this.pendingOwnsPages = true
            }
            let pageIds: readonly string[] = base.pageIds
            let mutablePageIds: string[] | undefined =
              this.pending !== undefined && this.pendingOwnsPageIds ? (base.pageIds as string[]) : undefined
            if (next.removedPageIds.length !== 0) {
              const removedSingle = next.removedPageIds.length === 1 ? next.removedPageIds[0] : undefined
              const removedSet = removedSingle === undefined ? new Set(next.removedPageIds) : undefined
              for (let r = 0; r < next.removedPageIds.length; r++) {
                const rid = next.removedPageIds[r]!
                if (!Object.prototype.hasOwnProperty.call(updatedPages, rid)) delete pages[rid]
              }
              let write = 0
              const srcIds = pageIds
              let removedAny = false
              for (let j = 0; j < srcIds.length; j++) {
                const id = srcIds[j]!
                const isRemoved = removedSingle !== undefined ? id === removedSingle : removedSet!.has(id)
                if (isRemoved && !Object.prototype.hasOwnProperty.call(updatedPages, id)) {
                  if (!removedAny) {
                    removedAny = true
                    if (mutablePageIds === undefined) {
                      mutablePageIds = srcIds.slice(0, j)
                      this.pendingOwnsPageIds = true
                    }
                  }
                  continue
                }
                if (removedAny) mutablePageIds![write] = id
                write++
              }
              if (removedAny) {
                mutablePageIds!.length = write
                pageIds = mutablePageIds!
              }
            }
            for (const id in updatedPages) {
              if (!Object.prototype.hasOwnProperty.call(updatedPages, id)) continue
              if (!Object.prototype.hasOwnProperty.call(pages, id)) {
                if (mutablePageIds === undefined) {
                  mutablePageIds = [...pageIds]
                  this.pendingOwnsPageIds = true
                  pageIds = mutablePageIds
                }
                mutablePageIds.push(id)
              }
              pages[id] = updatedPages[id]!
            }
            this.pending = { sourceVersion: next.sourceVersion, closed: false, pages, pageIds }
          }
        }
        this.sourceVersion = next.sourceVersion
        this.schedule()
      }
    } finally {
      this.incoming.length = 0
      this.receiving = false
    }
  }

  private schedule(): void {
    if (!this.released && this.frame === undefined) this.frame = this.frames.request(this.flush)
  }

  private snapshot(source: PendingSnapshot, version: number): ScanSessionSnapshot {
    const previous = this.initializing ? undefined : this.published
    let pages: Record<string, ScanPageMetadata> | undefined
    let sourceCount = 0
    let changed = previous === undefined
    for (const id in source.pages) {
      if (!Object.prototype.hasOwnProperty.call(source.pages, id)) continue
      sourceCount++
      const value = source.pages[id]!
      const old = previous?.pages[id]
      if (old !== undefined && (old === value || equalValue(old, value))) {
        if (pages !== undefined) pages[id] = old
      } else {
        if (pages === undefined) {
          pages = Object.create(null) as Record<string, ScanPageMetadata>
          if (previous !== undefined) {
            for (const prevId in source.pages) {
              if (prevId === id) break
              if (!Object.prototype.hasOwnProperty.call(source.pages, prevId)) continue
              pages[prevId] = previous.pages[prevId]!
            }
          }
        }
        pages[id] = immutableCopy(value)
        changed = true
      }
    }
    if (!changed && previous !== undefined && sourceCount !== this.publishedPageCount) {
      pages = Object.create(null) as Record<string, ScanPageMetadata>
      for (const id in source.pages) {
        if (!Object.prototype.hasOwnProperty.call(source.pages, id)) continue
        pages[id] = previous.pages[id]!
      }
      changed = true
    }
    const pageIds = previous !== undefined && equalStringArray(previous.pageIds, source.pageIds)
      ? previous.pageIds : immutableCopy(source.pageIds)
    if (previous !== undefined && !changed && previous.closed === source.closed && pageIds === previous.pageIds) return previous
    this.publishedPageCount = sourceCount
    return freezeInDev({
      version,
      closed: source.closed,
      pageIds,
      pages: !changed && previous !== undefined ? previous.pages : freezeInDev(pages ?? (Object.create(null) as Record<string, ScanPageMetadata>)),
    })
  }

  private flush = (): void => {
    this.frame = undefined
    if (this.released) return
    const next = this.pending
    this.pending = undefined
    this.pendingOwnsPages = false
    this.pendingOwnsPageIds = false
    if (next !== undefined) {
      this.published = this.snapshot(next, this.published.version + 1)
      this.prunePageTextCache(this.published)
    }
    // Install first. New listeners during notification already read this version and are not replayed.
    for (const entry of this.listeners) {
      if (!this.listeners.has(entry) || entry.version >= this.published.version) continue
      entry.version = this.published.version
      try { entry.listener() } catch (error) { report(error) }
    }
    if (this.published.closed) this.release()
  }

  private prunePageTextCache(snapshot: ScanSessionSnapshot): void {
    if (snapshot.closed) {
      this.pageTextCache.clear()
      return
    }
    for (const [pageId, entry] of this.pageTextCache) {
      const page = snapshot.pages[pageId]
      if (page === undefined || (page.readyRevision !== undefined && page.readyRevision !== entry.revision)) {
        this.pageTextCache.delete(pageId)
      }
    }
  }

  private disposeFinds(): void {
    for (const dispose of this.activeFinds) dispose()
    this.activeFinds.clear()
  }

  private release(): void {
    if (this.released) return
    this.released = true
    this.pageTextCache.clear()
    this.disposeFinds()
    if (this.frame !== undefined) this.frames.cancel(this.frame)
    this.frame = undefined
    this.pending = undefined
    this.pendingOwnsPages = false
    this.pendingOwnsPageIds = false
    this.incoming.length = 0
    this.listeners.clear()
    try { this.unsubscribeNative() } catch (error) { report(error) }
  }

  /** Command boundary: publish accepted native state before returning control to its caller. */
  synchronize(snapshot?: NativeSnapshot): void {
    if (this.released) return
    const full = snapshot ?? scannerValue(() => this.native.getSession(), 'processor/unavailable')
    if (full.sourceVersion > this.sourceVersion) {
      this.sourceVersion = full.sourceVersion
      this.pending = full
      this.pendingOwnsPages = false
      this.pendingOwnsPageIds = false
    }
    if (this.frame !== undefined) this.frames.cancel(this.frame)
    this.frame = undefined
    this.flush()
  }

  private runCommand(operation: () => Promise<boolean | ScannerFailure>): Promise<void> {
    return scannerOperation(operation, 'processor/unavailable').then(() => { this.synchronize() })
  }

  setDocumentCrop = (pageId: string, corners: DocumentCorners): Promise<void> =>
    this.runCommand(() => this.native.setDocumentCropResult(pageId, corners))

  setFilter = (pageId: string, filter: DocumentFilter): Promise<void> =>
    this.runCommand(() => this.native.setFilterResult(pageId, filter))

  setShadowRemoval = (pageId: string, enabled: boolean): Promise<void> =>
    this.runCommand(() => this.native.setShadowRemovalResult(pageId, enabled))

  removePage = (pageId: string): Promise<void> =>
    this.runCommand(() => this.native.removePageResult(pageId))

  setPageOrder = (pageIds: readonly string[]): Promise<void> =>
    this.runCommand(() => this.native.setPageOrderResult([...pageIds]))

  createPdf = (pagesOrOptions: readonly string[] | SessionPdfOptions, options?: SessionPdfOptions): Promise<string> =>
    scannerOperation(() => this.native.createPdfResult(options === undefined ? undefined : [...pagesOrOptions as readonly string[]], options ?? pagesOrOptions as SessionPdfOptions), 'pdf/write-failed')

  exportImages = (pagesOrDirectory: readonly string[] | string, outputDirectory?: string): Promise<string[]> =>
    scannerOperation(() => this.native.exportImagesResult(typeof pagesOrDirectory === 'string' ? undefined : [...pagesOrDirectory], typeof pagesOrDirectory === 'string' ? pagesOrDirectory : outputDirectory!), 'storage/write-failed')

  saveCaptureSample = (pageId: string): Promise<string> =>
    scannerOperation(() => this.native.saveCaptureSampleResult(pageId), 'storage/write-failed')

  importImage = (uri: string, options: ImportImageOptions = {}): Promise<string> =>
    scannerOperation(() => this.native.importImageResult(uri, options), 'image/load-failed')
      .then((pageId) => { this.synchronize(); return pageId })

  importImages = async (uris: readonly string[], options?: ImportImageOptions): Promise<ImportImageOutcome[]> => {
    const outcomes: ImportImageOutcome[] = []
    for (const uri of uris) {
      try { outcomes.push({ uri, pageId: await this.importImage(uri, options) }) }
      catch (error) { outcomes.push({ uri, error: error instanceof Error ? error : new Error(String(error)) }) }
    }
    return outcomes
  }

  importFromLibrary = ({ maxCount = 0, ...options }: LibraryImportOptions = {}): Promise<string[]> =>
    scannerOperation(() => this.native.importFromLibraryResult(options, maxCount), 'image/load-failed')
      .then((pageIds) => { this.synchronize(); return pageIds })

  getSelectedText = (): string => this.selectedText

  setSelectedText = (text: string): void => { this.selectedText = text }

  private getCachedPageText(pageId: string, key: string): { revision: number; key: string; words: readonly TextWord[] } | undefined {
    if (this.released || this.closePromise !== undefined) return undefined
    const cached = this.pageTextCache.get(pageId)
    if (cached === undefined || cached.key !== key) return undefined
    const current = this.pending ?? this.published
    const currentRevision = !current.closed ? current.pages[pageId]?.readyRevision : undefined
    return currentRevision !== undefined && cached.revision === currentRevision ? cached : undefined
  }

  private startNativePageTextScan(
    pageId: string,
    options: PageTextScanOptions | undefined,
    key: string,
    onProgress: (progress: PageTextScanProgress) => void,
  ): PageTextScanHandle {
    let cancelled = false
    const accumulated: TextWord[] = []
    const handle = scannerValue(
      () => unwrapScannerResult(this.native.readPageTextResult(pageId, options, (event) => {
        if (cancelled) return
        for (let i = 0; i < event.words.length; i++) accumulated.push(cloneTextWord(event.words[i]!))
        if (event.done && event.failure === undefined && event.revision >= 0 && !this.released && this.closePromise === undefined) {
          const current = this.pending ?? this.published
          const currentPage = !current.closed ? current.pages[pageId] : undefined
          if (currentPage !== undefined && currentPage.readyRevision === event.revision) {
            this.pageTextCache.set(pageId, { revision: event.revision, key, words: freezeTextWordsInDev(accumulated) })
          }
        }
        onProgress(event)
      })),
      'processor/unavailable',
    )
    return {
      cancel: () => {
        if (cancelled) return
        cancelled = true
        handle.cancel()
      },
    }
  }

  readPageText = (
    pageId: string,
    options: PageTextScanOptions | undefined,
    onProgress: (progress: PageTextScanProgress) => void,
  ): PageTextScanHandle => {
    validateTextRecognition(options?.recognition)
    const key = pageTextCacheKey(options)
    const cached = this.getCachedPageText(pageId, key)
    if (cached !== undefined) {
      let cancelled = false
      queueMicrotask(() => {
        if (!cancelled && !this.released) {
          onProgress({
            pageId,
            revision: cached.revision,
            band: { y: 0, height: 1 },
            progress: 1,
            words: cloneTextWords(cached.words),
            done: true,
          })
        }
      })
      return { cancel: () => { cancelled = true } }
    }
    return this.startNativePageTextScan(pageId, options, key, onProgress)
  }

  findText = <T,>(
    pageIds: readonly string[],
    match: PageTextMatcher<T>,
    { signal, ...options }: PageTextFindOptions = {},
  ): Promise<PageTextFound<T> | undefined> => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }
    validateTextRecognition(options.recognition)
    if (this.released || this.closePromise !== undefined) {
      reject(new ScannerError('processor/disposed'))
      return
    }
    const key = pageTextCacheKey(options)
    const ids = [...pageIds]
    let index = 0
    let handle: PageTextScanHandle | undefined
    let settled = false
    let reads = 0
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      this.activeFinds.delete(dispose)
      signal?.removeEventListener('abort', abort)
      handle?.cancel()
      handle = undefined
      finish()
    }
    function abort() { settle(() => reject(abortReason(signal!))) }
    const dispose = () => { settle(() => reject(new ScannerError('processor/disposed'))) }
    const readNext = () => {
      while (!settled) {
        const pageId = ids[index++]
        if (pageId === undefined) {
          settle(() => resolve(undefined))
          return
        }
        const cached = this.getCachedPageText(pageId, key)
        if (cached !== undefined) {
          let found: T | undefined
          try {
            found = cached.words.length > 0 ? match(cached.words, pageId) : undefined
          } catch (error) {
            settle(() => reject(error))
            return
          }
          if (settled) return
          if (found !== undefined) {
            const result = { pageId, revision: cached.revision, match: found }
            settle(() => resolve(result))
            return
          }
          continue
        }
        const read = ++reads
        let reading: PageTextScanHandle
        try {
          reading = this.startNativePageTextScan(pageId, options, key, (event) => {
            if (settled || read !== reads) return
            let found: T | undefined
            try {
              found = event.words.length > 0 ? match(event.words, pageId) : undefined
            } catch (error) {
              settle(() => reject(error))
              return
            }
            if (settled) return
            if (found !== undefined) {
              const result = { pageId, revision: event.revision, match: found }
              settle(() => resolve(result))
            } else if (event.done) {
              handle = undefined
              const failure = event.failure
              if (failure) {
                settle(() => {
                  try { unwrapScannerResult(failure) }
                  catch (error) { reject(error) }
                })
              } else {
                readNext()
              }
            }
          })
        } catch (error) {
          settle(() => reject(error))
          return
        }
        // A read that reported its end before returning has already settled or moved on to the next page.
        if (settled) reading.cancel()
        else if (read === reads) handle = reading
        return
      }
    }
    this.activeFinds.add(dispose)
    signal?.addEventListener('abort', abort)
    readNext()
  })

  close = (): Promise<void> => {
    this.pageTextCache.clear()
    this.disposeFinds()
    if (this.closePromise !== undefined) return this.closePromise
    // Invoke native immediately, before yielding. Its close marks ownership closed at admission.
    this.closePromise = this.runCommand(() => this.native.closeResult()).then(
      () => { this.reconcileClose() },
      (error: unknown) => { this.reconcileClose(); throw error },
    )
    // Keep the original rejected promise for awaiting callers while handling fire-and-forget cleanup.
    void this.closePromise.catch(report)
    return this.closePromise
  }

  private reconcileClose(): void {
    if (this.released) return
    try {
      const full = scannerValue(() => this.native.getSession(), 'processor/unavailable')
      if (full.sourceVersion > this.sourceVersion) {
        this.pending = full
        this.pendingOwnsPages = false
        this.pendingOwnsPageIds = false
        this.sourceVersion = full.sourceVersion
        this.schedule()
      }
    }
    catch (error) { report(error) }
  }
}

/** Internal construction boundary: registration failure must not orphan a newly created native owner. */
export function createScanSession(native: NativeScanSession, frames: Frames = platformFrames): ScanSession {
  try { return new SessionStore(native, frames) }
  catch (error) {
    void scannerOperation(() => native.closeResult(), 'cache/delete-failed').catch(report)
    throw error
  }
}

/** Internal native-view binding. An arbitrary external-store implementation is not a native session. */
export function getNativeScanSession(session: ScanSession): NativeScanSession {
  if (!(session instanceof SessionStore)) throw new ScannerError('input/invalid')
  return session.native
}

/** Internal: capture uses the same publication boundary as session mutations. */
export function synchronizeSession(session: ScanSession, snapshot?: NativeSnapshot): void {
  if (!(session instanceof SessionStore)) throw new ScannerError('input/invalid')
  session.synchronize(snapshot)
}
