import Foundation
import NitroModules

extension ScannerFailure {
  init(code: ScannerErrorCode) {
    self.init(code: code, message: nil)
  }
}

/// Scaffold boundary until the corresponding iOS feature task is implemented.
enum ScannerUnsupported {
  static var failure: ScannerFailure { ScannerFailure(code: .featureUnsupported) }
  static var error: NSError {
    NSError(domain: "ReactNativeDocumentScanner", code: 1,
            userInfo: [NSLocalizedDescriptionKey: "feature/unsupported"])
  }
}
