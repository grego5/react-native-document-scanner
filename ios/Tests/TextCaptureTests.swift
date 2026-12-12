import CoreGraphics
import Vision
import XCTest
@testable import ReactNativeDocumentScanner

/// Hardware-free text capture: the kept frames, crop geometry, word order, the capture workflow and the session's
/// captures.
final class TextCaptureTests: XCTestCase {
  private let region = TextRegion(x: 0.1, y: 0.4, width: 0.8, height: 0.2)

  /// What captures settled with, collected from `@Sendable` callbacks.
  private final class Results: @unchecked Sendable {
    private let lock = NSLock()
    private var captures: [TextCapture] = []
    private var failures: [ScannerErrorCode] = []

    func add(_ capture: TextCapture?, _ code: ScannerErrorCode?) {
      lock.lock()
      defer { lock.unlock() }
      if let capture { captures.append(capture) }
      if let code { failures.append(code) }
    }

    var taken: [TextCapture] { lock.lock(); defer { lock.unlock() }; return captures }
    var codes: [ScannerErrorCode] { lock.lock(); defer { lock.unlock() }; return failures }
  }

  private func frame(_ id: Int, time: Double, sharpness: Double) -> KeptTextFrame {
    KeptTextFrame(id: id, time: time, sharpness: sharpness, region: region,
                  crop: LumaCrop(width: 4, height: 2, bytes: [UInt8](repeating: UInt8(id), count: 8)))
  }

  private static func word(_ text: String, characters: [TextCharacter]? = nil) -> TextWord {
    let p = DocumentPoint(x: 0, y: 0)
    return TextWord(text: text, bounds: TextRegion(x: 0, y: 0, width: 0, height: 0),
                    corners: DocumentCorners(topLeft: p, topRight: p, bottomRight: p, bottomLeft: p),
                    line: 0, confidence: 1, characters: characters)
  }

  private func target(_ revision: Int = 0) -> TextFrameTarget {
    TextFrameTarget(region: region, crop: CGRect(x: 0.4, y: 0.1, width: 0.2, height: 0.8), turn: 90,
                    revision: revision)
  }

  private func pending(deadline: Double, _ results: Results) -> PendingTextCapture {
    PendingTextCapture(deadline: deadline, done: { results.add($0, $1) }, settled: {})
  }

  func testRingKeepsTheSharpestOfTheLastSecond() {
    var ring = TextFrameRing()
    for (id, sharpness) in [(1, 5.0), (2, 1.0), (3, 9.0), (4, 3.0), (5, 7.0)] {
      if ring.wants(time: Double(id) * 0.1, sharpness: sharpness) { ring.add(frame(id, time: Double(id) * 0.1, sharpness: sharpness)) }
    }
    XCTAssertEqual(ring.frames.map(\.id).sorted(), [1, 3, 4, 5])
    XCTAssertEqual(ring.sharpest()?.id, 3)
    // A frame over a second newer ages out the rest.
    ring.add(frame(6, time: 2, sharpness: 0.5))
    XCTAssertEqual(ring.frames.map(\.id), [6])
  }

  func testRegionPixelsStayInsideThePlane() {
    // The bottom edge rounds past the last row when origin and size round apart: 337.5 + 382.5.
    let rect = textRegionPixels(CGRect(x: 0, y: 0.46875, width: 1, height: 0.53125), width: 1_280, height: 720)
    XCTAssertEqual(rect?.minY, 338)
    XCTAssertEqual(rect?.maxY, 720)
    XCTAssertNil(textRegionPixels(CGRect(x: 0, y: 0, width: 0.01, height: 1), width: 1_280, height: 720))
  }

  func testCropsTurnClockwiseAsThePreviewDoes() {
    // 3 by 2: a b c / d e f.
    let crop = LumaCrop(width: 3, height: 2, bytes: [1, 2, 3, 4, 5, 6])
    let right = turnedLuma(crop, clockwise: 90)
    XCTAssertEqual([right.width, right.height], [2, 3])
    XCTAssertEqual(right.bytes, [4, 1, 5, 2, 6, 3])
    XCTAssertEqual(turnedLuma(crop, clockwise: 180).bytes, [6, 5, 4, 3, 2, 1])
    XCTAssertEqual(turnedLuma(crop, clockwise: 270).bytes, [3, 6, 2, 5, 1, 4])
    XCTAssertEqual(turnedLuma(crop, clockwise: 0).bytes, crop.bytes)
  }

  func testWordsRunInReadingOrderByLine() {
    func box(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> [CGPoint] {
      [CGPoint(x: x, y: y), CGPoint(x: x + w, y: y), CGPoint(x: x + w, y: y + h), CGPoint(x: x, y: y + h)]
    }
    // Lines and words arrive out of order, as Vision may give them.
    let lines = [
      ReadTextLine(corners: box(10, 60, 80, 20), confidence: 0.5,
                   words: [("world", box(50, 60, 40, 20), []), ("hello", box(10, 60, 30, 20), [])]),
      ReadTextLine(corners: box(10, 10, 80, 20), confidence: 0.9, words: [("TITLE", box(10, 10, 50, 20), [])]),
    ]
    let words = textWords(lines, width: 100, height: 100)
    XCTAssertEqual(words.map(\.text), ["TITLE", "hello", "world"])
    XCTAssertEqual(words.map(\.line), [0, 1, 1])
    XCTAssertEqual(words[1].bounds.x, 0.1, accuracy: 1e-9)
    XCTAssertEqual(words[1].bounds.width, 0.3, accuracy: 1e-9)
    XCTAssertEqual(words[2].corners.bottomRight.y, 0.8, accuracy: 1e-9)
    XCTAssertEqual(words[0].confidence, 0.9, accuracy: 1e-6)
  }

  /// Records which frames were read, by id.
  private final class Reads: @unchecked Sendable {
    var ids: [Int] = []
  }

  /// A capture workflow reading frames by `texts`, keyed by frame id; a missing id fails the read.
  private func work(_ texts: [Int: [String]]) -> (TextCaptureWork, Reads) {
    let work = TextCaptureWork()
    let reads = Reads()
    work.recognizeCapture = { crop, _, _ in
      let id = Int(crop.bytes[0])
      reads.ids.append(id)
      guard let words = texts[id] else { throw NSError(domain: "test", code: 1) }
      return words.map { Self.word($0) }
    }
    work.encode = { crop in "data:\(crop.bytes[0])" }
    return (work, reads)
  }

  func testPressTakesTheSharpestFrameWithText() {
    let (work, reads) = work([1: ["dim"], 2: []])
    let results = Results()
    work.keep(frame(1, time: 0, sharpness: 3), target: target())
    work.keep(frame(2, time: 0.1, sharpness: 9), target: target())
    work.enqueue(pending(deadline: 10, results), target: target(), now: 0)
    // The sharpest found nothing; the next served it.
    XCTAssertTrue(results.taken.isEmpty)
    XCTAssertEqual(reads.ids, [2])
    work.serve(target: target(), now: 1)
    XCTAssertEqual(results.taken.first?.uri, "data:1")
    XCTAssertEqual(results.taken.first?.words.map(\.text), ["dim"])
    XCTAssertEqual(reads.ids, [2, 1])
  }

  func testDeadlineTakesTheSharpestFrameEvenWithoutText() {
    let (work, reads) = work([1: []])
    let results = Results()
    work.keep(frame(1, time: 0, sharpness: 3), target: target())
    work.enqueue(pending(deadline: 2, results), target: target(), now: 0)
    XCTAssertTrue(results.taken.isEmpty)
    work.serve(target: target(), now: 2)
    XCTAssertEqual(results.taken.first?.uri, "data:1")
    XCTAssertEqual(results.taken.first?.words.count, 0)
    // The frame was read once.
    XCTAssertEqual(reads.ids, [1])
  }

  func testAnExpiredPressLeavesALongerOneWaiting() {
    let (work, _) = work([1: [], 2: ["late"]])
    let short = Results()
    let long = Results()
    work.keep(frame(1, time: 0, sharpness: 3), target: target())
    let shortPress = pending(deadline: 1, short)
    work.enqueue(shortPress, target: target(), now: 0)
    work.enqueue(pending(deadline: 5, long), target: target(), now: 0)
    work.deadlineReached(for: shortPress, target: target(), now: 1)
    XCTAssertEqual(short.taken.first?.uri, "data:1")
    XCTAssertTrue(long.taken.isEmpty)
    // A frame with text serves the one still waiting.
    work.keep(frame(2, time: 0.1, sharpness: 1), target: target())
    work.serve(target: target(), now: 2)
    XCTAssertEqual(long.taken.first?.words.map(\.text), ["late"])
  }

  func testSettledPressDeadlineDoesNotReadForTheNextPress() {
    let (work, reads) = work([1: ["first"], 2: [], 3: ["second"]])
    let first = Results()
    let firstPress = pending(deadline: 1, first)
    work.keep(frame(1, time: 0, sharpness: 3), target: target())
    work.enqueue(firstPress, target: target(), now: 0)
    XCTAssertEqual(first.taken.first?.words.map(\.text), ["first"])

    let second = Results()
    let secondPress = pending(deadline: 5, second)
    let nextCrop = target(1)
    work.keep(frame(2, time: 0.1, sharpness: 3), target: nextCrop)
    work.keep(frame(3, time: 0.2, sharpness: 1), target: nextCrop)
    work.enqueue(secondPress, target: nextCrop, now: 0.2)
    XCTAssertEqual(reads.ids, [1, 2])

    work.deadlineReached(for: firstPress, target: nextCrop, now: 1)
    XCTAssertEqual(reads.ids, [1, 2])
    XCTAssertTrue(second.taken.isEmpty)

    work.deadlineReached(for: secondPress, target: nextCrop, now: 5)
    XCTAssertEqual(second.taken.first?.words.map(\.text), ["second"])
  }

  func testDeadlineWithoutAFrameIsNotReady() {
    let (work, _) = work([:])
    let results = Results()
    work.enqueue(pending(deadline: 1, results), target: target(), now: 0)
    XCTAssertTrue(results.codes.isEmpty)
    work.serve(target: target(), now: 1)
    XCTAssertEqual(results.codes, [.captureNotReady])
  }

  func testANewCropDropsTheKeptFrames() {
    let (work, _) = work([1: ["old"]])
    let results = Results()
    work.keep(frame(1, time: 0, sharpness: 3), target: target(0))
    work.enqueue(pending(deadline: 0, results), target: target(1), now: 0)
    XCTAssertEqual(results.codes, [.captureNotReady])
  }

  func testSettleTakesWhatIsKeptOrFails() {
    let (work, _) = work([1: []])
    let results = Results()
    work.enqueue(pending(deadline: 10, results), target: target(), now: 0)
    work.settle(target: target())
    XCTAssertEqual(results.codes, [.cameraUnavailable])
    work.keep(frame(1, time: 0, sharpness: 3), target: target())
    work.enqueue(pending(deadline: 10, results), target: target(), now: 0)
    XCTAssertTrue(results.taken.isEmpty)
    work.settle(target: target())
    XCTAssertEqual(results.taken.first?.uri, "data:1")
    work.keep(frame(2, time: 0.1, sharpness: 9), target: target())
    work.enqueue(pending(deadline: 10, results), target: target(), now: 0)
    work.settle(target: target())
    XCTAssertEqual(results.codes, [.cameraUnavailable, .captureFailed])
    // Frames kept for another crop are not the settlement's to take, and stay for their own.
    work.enqueue(pending(deadline: 10, results), target: target(), now: 0)
    work.settle(target: target(1))
    XCTAssertEqual(results.codes, [.cameraUnavailable, .captureFailed, .cameraUnavailable])
    // Still kept: the next press finds them, and frame 2 fails to read, rather than finding nothing.
    let later = Results()
    work.enqueue(pending(deadline: 0, later), target: target(), now: 0)
    XCTAssertEqual(later.codes, [.captureFailed])
  }

  private final class FakeCamera: TextSessionCamera {
    var done: (@Sendable (TextCapture?, ScannerErrorCode?) -> Void)?
    var timeout: Int?
    var includeCharacters: Bool?
    var session: HybridTextSession?

    func capture(for session: HybridTextSession, timeout: Int, includeCharacters: Bool,
                 done: @escaping @Sendable (TextCapture?, ScannerErrorCode?) -> Void) {
      self.session = session
      self.timeout = timeout
      self.includeCharacters = includeCharacters
      self.done = done
    }
  }

  func testTextWordsIncludeCharactersWhenRequested() {
    let lineCorners = [CGPoint(x: 10, y: 10), CGPoint(x: 100, y: 10), CGPoint(x: 100, y: 30), CGPoint(x: 10, y: 30)]
    let abCorners = [CGPoint(x: 10, y: 10), CGPoint(x: 50, y: 10), CGPoint(x: 50, y: 30), CGPoint(x: 10, y: 30)]
    let cdCorners = [CGPoint(x: 60, y: 10), CGPoint(x: 100, y: 10), CGPoint(x: 100, y: 30), CGPoint(x: 60, y: 30)]
    let charA = ReadTextCharacter(text: "A", corners: [CGPoint(x: 10, y: 10), CGPoint(x: 30, y: 10), CGPoint(x: 30, y: 30), CGPoint(x: 10, y: 30)], confidence: 0.9)
    let charB = ReadTextCharacter(text: "B", corners: [CGPoint(x: 30, y: 10), CGPoint(x: 50, y: 10), CGPoint(x: 50, y: 30), CGPoint(x: 30, y: 30)], confidence: 0.8)
    let line = ReadTextLine(corners: lineCorners, confidence: 0.75, words: [
      ("AB", abCorners, [charB, charA]),
      ("CD", cdCorners, []),
    ])
    let withoutChars = textWords([line], width: 100, height: 100, includeCharacters: false)
    XCTAssertNil(withoutChars[0].characters)
    XCTAssertNil(withoutChars[1].characters)

    let withChars = textWords([line], width: 100, height: 100, includeCharacters: true)
    XCTAssertEqual(withChars[0].characters?.map(\.text), ["A", "B"])
    XCTAssertEqual(withChars[0].characters?[0].bounds.x ?? -1, 0.1, accuracy: 1e-6)
    XCTAssertEqual(withChars[0].characters?[0].confidence ?? -1, 0.9, accuracy: 1e-6)
    XCTAssertEqual(withChars[1].characters?.map(\.text), ["C", "D"])
    XCTAssertEqual(withChars[1].characters?[0].bounds.x ?? -1, 0.6, accuracy: 1e-6)
    XCTAssertEqual(withChars[1].characters?[1].bounds.x ?? -1, 0.8, accuracy: 1e-6)
  }

  func testSessionPublishesTheCaptureAndClosesWaiting() throws {
    let session = HybridTextSession()
    let camera = FakeCamera()
    var unattached: Variant_ScannerFailure_TextSessionSnapshot?
    _ = try session.captureResult(timeout: nil, includeCharacters: nil).then { unattached = $0 }
    waitUntil("unattached") { unattached != nil }
    guard case .first(let failure) = unattached else { return XCTFail() }
    XCTAssertEqual(failure.code, .cameraUnavailable)

    XCTAssertTrue(session.attach(camera))
    XCTAssertFalse(session.attach(FakeCamera()))
    var published: [TextSessionSnapshot] = []
    _ = try session.observeResult { published.append($0) }
    var result: Variant_ScannerFailure_TextSessionSnapshot?
    _ = try session.captureResult(timeout: 500, includeCharacters: true).then { result = $0 }
    XCTAssertEqual(camera.timeout, 500)
    XCTAssertEqual(camera.includeCharacters, true)
    XCTAssertTrue(camera.session === session)
    camera.done?(TextCapture(uri: "data:x", width: 4, height: 2, region: region, words: [Self.word("hi")]), nil)
    waitUntil("capture") { result != nil }
    guard case .second(let snapshot) = result else { return XCTFail() }
    XCTAssertEqual(snapshot.capture?.uri, "data:x")
    XCTAssertEqual(try session.getSnapshot().capture?.words.first?.text, "hi")
    XCTAssertEqual(published.last?.capture?.uri, "data:x")
    try session.clearCapture()
    XCTAssertNil(try session.getSnapshot().capture)

    var closedResult: Variant_ScannerFailure_TextSessionSnapshot?
    _ = try session.captureResult(timeout: nil, includeCharacters: nil).then { closedResult = $0 }
    _ = try session.closeResult()
    waitUntil("close") { closedResult != nil }
    guard case .first(let disposed) = closedResult else { return XCTFail() }
    XCTAssertEqual(disposed.code, .processorDisposed)
    // A result after close finds its capture gone.
    camera.done?(TextCapture(uri: "data:late", width: 4, height: 2, region: region, words: []), nil)
    XCTAssertNil(try session.getSnapshot().capture)
    XCTAssertTrue(try session.getSnapshot().closed)
  }

  func testRecognitionRequestDefaultsMatchExistingBehavior() {
    let baseline = VNRecognizeTextRequest()
    let request = makeTextRecognitionRequest(config: .default)
    XCTAssertEqual(request.recognitionLevel, .accurate)
    XCTAssertFalse(request.usesLanguageCorrection)
    XCTAssertEqual(request.recognitionLanguages, baseline.recognitionLanguages)
  }

  func testRecognitionRequestAppliesConfiguredOptions() {
    let config = TextRecognitionConfig(
      languages: ["he-IL", "en-US"],
      recognitionLevel: .fast,
      languageCorrection: true
    )
    let request = makeTextRecognitionRequest(config: config)
    XCTAssertEqual(request.recognitionLevel, .fast)
    XCTAssertTrue(request.usesLanguageCorrection)
    XCTAssertEqual(request.recognitionLanguages, ["he-IL", "en-US"])
  }

  func testResolveRecognitionConfigDefaultsAndEmptyLanguagesAndIgnoresAndroid() {
    for options in [
      nil,
      TextSessionOptions(recognition: nil),
      TextSessionOptions(recognition: TextRecognitionOptions(
        android: AndroidTextRecognitionOptions(script: .chinese),
        ios: IosTextRecognitionOptions(languages: [], recognitionLevel: nil, languageCorrection: nil)
      )),
    ] {
      switch resolveTextRecognitionConfig(options) {
      case .ready(let config):
        XCTAssertEqual(config, .default)
      case .failed(let failure):
        XCTFail("Unexpected failure: \(failure.code)")
      }
    }
  }

  func testResolveRecognitionConfigAcceptsSupportedLanguagesAndChecksChosenLevel() {
    var observedLevel: VNRequestTextRecognitionLevel?
    let options = TextSessionOptions(recognition: TextRecognitionOptions(
      android: nil,
      ios: IosTextRecognitionOptions(
        languages: ["fr-fr", "EN-us"],
        recognitionLevel: .fast,
        languageCorrection: true
      )
    ))
    let result = resolveTextRecognitionConfig(options) { request in
      observedLevel = request.recognitionLevel
      return ["en-US", "fr-FR", "de-DE"]
    }
    XCTAssertEqual(observedLevel, .fast)
    switch result {
    case .ready(let config):
      // Case-insensitive BCP 47 match emits Vision's canonical spelling in the caller's priority order.
      XCTAssertEqual(config.languages, ["fr-FR", "en-US"])
      XCTAssertEqual(config.recognitionLevel, .fast)
      XCTAssertTrue(config.languageCorrection)
    case .failed(let failure):
      XCTFail("Unexpected failure: \(failure.code)")
    }
  }

  func testResolveRecognitionConfigRejectsUnsupportedLanguagesWithMessage() {
    let options = TextSessionOptions(recognition: TextRecognitionOptions(
      android: nil,
      ios: IosTextRecognitionOptions(
        languages: ["en-US", "xx-ZZ", "yy-WW"],
        recognitionLevel: .accurate,
        languageCorrection: false
      )
    ))
    let result = resolveTextRecognitionConfig(options) { _ in ["en-US", "fr-FR"] }
    switch result {
    case .ready:
      XCTFail("Expected unsupported language tags to fail")
    case .failed(let failure):
      XCTAssertEqual(failure.code, .inputUnsupported)
      let message = failure.message ?? ""
      XCTAssertTrue(message.contains("xx-ZZ"), "Expected message to list xx-ZZ: \(message)")
      XCTAssertTrue(message.contains("yy-WW"), "Expected message to list yy-WW: \(message)")
      XCTAssertFalse(message.contains("en-US"), "Supported tag should not be listed as rejected: \(message)")
    }
  }

  func testSwitchingRecognitionConfigInvalidatesReadCacheWhileKeepingFrames() {
    let work = TextCaptureWork()
    var calls: [TextRecognitionConfig] = []
    work.recognizeCapture = { _, _, config in
      calls.append(config)
      return config.recognitionLevel == .fast ? [Self.word("fast")] : [Self.word("accurate")]
    }
    work.encode = { crop in "data:\(crop.bytes[0])" }
    work.keep(frame(1, time: 0, sharpness: 5), target: target())

    let accurate = Results()
    work.enqueue(pending(deadline: 10, accurate), target: target(), now: 0)
    XCTAssertEqual(accurate.taken.first?.words.map(\.text), ["accurate"])

    let fast = Results()
    let fastConfig = TextRecognitionConfig(languages: nil, recognitionLevel: .fast, languageCorrection: false)
    work.setRecognition(fastConfig)
    work.enqueue(pending(deadline: 10, fast), target: target(), now: 0)
    XCTAssertEqual(fast.taken.first?.words.map(\.text), ["fast"])
    XCTAssertEqual(calls, [.default, fastConfig])
  }

  func testProcessorCreateTextSessionValidatesLanguagesAndStoresConfig() throws {
    let processor = HybridDocumentScannerProcessor()
    // Default options succeed with default recognition config.
    let defaultResult = try processor.createTextSessionResult(options: nil)
    guard case .first(let defaultSpec) = defaultResult,
          let defaultSession = defaultSpec as? HybridTextSession else {
      return XCTFail("Expected default createTextSessionResult to succeed")
    }
    XCTAssertEqual(defaultSession.recognition, .default)

    // Unknown language tag fails with input/unsupported and lists the rejected tag.
    let badOptions = TextSessionOptions(recognition: TextRecognitionOptions(
      android: nil,
      ios: IosTextRecognitionOptions(languages: ["xx-INVALID"], recognitionLevel: .accurate, languageCorrection: false)
    ))
    let badResult = try processor.createTextSessionResult(options: badOptions)
    guard case .second(let failure) = badResult else {
      return XCTFail("Expected unsupported language tag to fail")
    }
    XCTAssertEqual(failure.code, .inputUnsupported)
    XCTAssertTrue((failure.message ?? "").contains("xx-INVALID"))
  }

  private func waitUntil(_ message: String, timeout: TimeInterval = 20, _ condition: () -> Bool) {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
      if Date() > deadline { return XCTFail("Timed out: \(message)") }
      RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
  }
}
