import CoreGraphics
import Foundation

/// Runs banded full-page OCR on a session page off the main thread, emitting each band's start
/// position and finalized words on the main thread so callers can animate the read position and
/// match incrementally.
enum PageTextScanner {
  private static let queue = DispatchQueue(label: "document-scanner.page-text-scan", qos: .userInitiated)

  static func start(
    state: ScanSessionState,
    pageId: String,
    options: PageTextScanOptions?,
    onProgress: @escaping (PageTextScanProgress) -> Void
  ) -> Variant_PageTextScanHandle_ScannerFailure {
    let resolution = resolveTextRecognitionConfig(TextSessionOptions(recognition: options?.recognition))
    let recognition: TextRecognitionConfig
    switch resolution {
    case .ready(let config): recognition = config
    case .failed(let failure): return .second(failure)
    }

    let includeCharacters = options?.includeCharacters == true

    let source: SessionPageSource
    let revision: Double
    do {
      let leased = try state.imageSourceWithRevision(pageId)
      source = leased.source
      revision = leased.revision
    } catch {
      return .second(ScannerCodeError.failure(error, fallback: .imageLoadFailed))
    }

    let flag = CancelFlag()
    let closeReg: CloseRegistration
    do {
      closeReg = try state.registerCloseCancellation {
        flag.cancel()
        let completion = NativeCompletion()
        completion.complete()
        return completion
      }
    } catch {
      source.close()
      return .second(ScannerCodeError.failure(error, fallback: .processorDisposed))
    }

    let job = ScanJob(source: source, pageId: pageId, revision: revision, recognition: recognition,
                      includeCharacters: includeCharacters, flag: flag, closeReg: closeReg, onProgress: onProgress)
    queue.async { job.run() }

    return .first(PageTextScanHandle(cancel: {
      flag.cancel()
      _ = closeReg.tryUnregister()
    }))
  }
}

private final class CancelFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var cancelled = false

  var isCancelled: Bool {
    lock.lock(); defer { lock.unlock() }
    return cancelled
  }

  func cancel() {
    lock.lock()
    cancelled = true
    lock.unlock()
  }
}

private final class ScanJob: @unchecked Sendable {
  let source: SessionPageSource
  let pageId: String
  let revision: Double
  let recognition: TextRecognitionConfig
  let includeCharacters: Bool
  let flag: CancelFlag
  let closeReg: CloseRegistration
  let onProgress: (PageTextScanProgress) -> Void

  init(source: SessionPageSource, pageId: String, revision: Double, recognition: TextRecognitionConfig,
       includeCharacters: Bool, flag: CancelFlag, closeReg: CloseRegistration,
       onProgress: @escaping (PageTextScanProgress) -> Void) {
    self.source = source
    self.pageId = pageId
    self.revision = revision
    self.recognition = recognition
    self.includeCharacters = includeCharacters
    self.flag = flag
    self.closeReg = closeReg
    self.onProgress = onProgress
  }

  func run() {
    defer { _ = closeReg.tryUnregister() }
    guard !flag.isCancelled else { source.close(); return }
    let decoded: CGImage
    do {
      defer { source.close() }
      decoded = try DisplayImageDecoder.decode(source.url, longSide: DisplayImageDecoder.fullLongSide)
      guard decoded.width > 0, decoded.height > 0 else { throw ScannerCodeError(code: .imageLoadFailed) }
    } catch {
      fail(band: PageTextBand(y: 0, height: 1), progress: 0, error: error, fallback: .imageLoadFailed)
      return
    }

    let pageWidth = decoded.width
    let pageHeight = decoded.height
    let planner = PageTextBandPlanner(pageHeight: pageHeight)
    var bandTop = 0
    var bandHeight = planner.initialBandHeight()
    var lineOffset = 0

    while bandTop < pageHeight && !flag.isCancelled {
      let bandBottom = min(pageHeight, bandTop + bandHeight)
      let actualHeight = bandBottom - bandTop
      let band = PageTextBand(y: Double(bandTop) / Double(pageHeight), height: Double(actualHeight) / Double(pageHeight))
      let started = Double(bandTop) / Double(pageHeight)
      post(PageTextScanProgress(pageId: pageId, revision: revision, band: band,
                                progress: started, words: [], done: false, failure: nil))

      let rect = CGRect(x: 0, y: bandTop, width: pageWidth, height: actualHeight)
      let lines: [ReadTextLine]
      do {
        guard let crop = decoded.cropping(to: rect) else { throw ScannerCodeError(code: .analysisFailed) }
        lines = try readTextLines(crop, includeCharacters: includeCharacters, recognition: recognition)
      } catch {
        fail(band: band, progress: started, error: error, fallback: .analysisFailed)
        return
      }
      if flag.isCancelled { return }

      let dy = CGFloat(bandTop)
      let shifted = lines.map { shiftLine($0, dy: dy) }
      let spans = shifted.map(lineSpan)
      let step = planner.step(bandTop: bandTop, bandBottom: bandBottom, spans: spans)
      let keptLines = step.keptIndices.map { shifted[$0] }
      let rawWords = textWords(keptLines, width: Double(pageWidth), height: Double(pageHeight),
                               includeCharacters: includeCharacters)
      let words = rawWords.map { word in
        TextWord(text: word.text, bounds: word.bounds, corners: word.corners,
                 line: word.line + Double(lineOffset), confidence: word.confidence, characters: word.characters)
      }
      lineOffset += keptLines.count

      let progress = Double(step.nextTop) / Double(pageHeight)
      post(PageTextScanProgress(pageId: pageId, revision: revision, band: band,
                                progress: progress, words: words, done: step.done, failure: nil))
      if step.done { return }
      bandTop = step.nextTop
      bandHeight = step.nextHeight
    }
  }

  private func shiftLine(_ line: ReadTextLine, dy: CGFloat) -> ReadTextLine {
    func shift(_ pts: [CGPoint]) -> [CGPoint] { pts.map { CGPoint(x: $0.x, y: $0.y + dy) } }
    return ReadTextLine(
      corners: shift(line.corners),
      confidence: line.confidence,
      words: line.words.map { w in
        (text: w.text, corners: shift(w.corners),
         characters: w.characters.map { ReadTextCharacter(text: $0.text, corners: shift($0.corners), confidence: $0.confidence) })
      }
    )
  }

  private func lineSpan(_ line: ReadTextLine) -> BandLineSpan {
    var minX = CGFloat.infinity
    var maxX = -CGFloat.infinity
    var minY = CGFloat.infinity
    var maxY = -CGFloat.infinity
    for p in line.corners {
      if p.x < minX { minX = p.x }
      if p.x > maxX { maxX = p.x }
      if p.y < minY { minY = p.y }
      if p.y > maxY { maxY = p.y }
    }
    return BandLineSpan(minX: minX, maxX: maxX, minY: minY, maxY: maxY)
  }

  /// Posts the final event of a failed scan, keeping the band and progress where it stopped.
  private func fail(band: PageTextBand, progress: Double, error: Error, fallback: ScannerErrorCode) {
    guard !flag.isCancelled else { return }
    post(PageTextScanProgress(pageId: pageId, revision: revision, band: band, progress: progress, words: [],
                              done: true, failure: ScannerCodeError.failure(error, fallback: fallback)))
  }

  private func post(_ event: PageTextScanProgress) {
    let flag = self.flag
    let callback = self.onProgress
    // Built once here and never mutated afterwards; the generated struct is not marked Sendable.
    nonisolated(unsafe) let event = event
    DispatchQueue.main.async {
      if !flag.isCancelled { callback(event) }
    }
  }
}
