#import "ScannerLiveTracking.h"
#include <document_scanner/LiveGuide.hpp>
#include <document_scanner/Motion.hpp>
#include <memory>
#include <optional>
#include <stdexcept>

namespace {
using namespace document_scanner;

std::optional<Corners> fromScannerCorners(const ScannerCorners *_Nullable values) {
  if (!values)
    return std::nullopt;
  using P = document_scanner::Point;
  return Corners{P{values->x0, values->y0}, P{values->x1, values->y1}, P{values->x2, values->y2},
                 P{values->x3, values->y3}};
}

ScannerCorners toScannerCorners(const Corners &q) {
  return {q[0].x, q[0].y, q[1].x, q[1].y, q[2].x, q[2].y, q[3].x, q[3].y};
}

void failure(NSError **error, const std::exception &cause) {
  if (error)
    *error = [NSError errorWithDomain:@"DocumentScanner.LiveTracking"
                                 code:1
                             userInfo:@{NSLocalizedDescriptionKey : @(cause.what())}];
}
} // namespace

@implementation ScannerGuideOutput
- (instancetype)initWithOutput:(const guide::Output &)output {
  if ((self = [super init])) {
    _status = NSInteger(output.status);
    _decision = NSInteger(output.decision);
    _hasAccepted = output.accepted.has_value();
    if (output.accepted)
      _acceptedCorners = toScannerCorners(*output.accepted);
    _acceptanceId = output.acceptanceId;
    _deadlineNs = output.deadlineNs;
    _chainLength = output.chainLength;
    _expired = output.expired;
  }
  return self;
}
@end

const NSInteger ScannerGuideDecisionChallenging = NSInteger(guide::Decision::challenging);

@implementation ScannerLiveGuide {
  guide::Stabilizer _stabilizer;
}
- (instancetype)initWithMinArea:(double)minArea holdNs:(int64_t)holdNs {
  if ((self = [super init]))
    _stabilizer.configure({minArea, holdNs});
  return self;
}
- (void)reset {
  _stabilizer.reset();
}
- (ScannerGuideOutput *)updateCorners:(nullable const ScannerCorners *)values
                                width:(NSInteger)width
                               height:(NSInteger)height
                             sensorNs:(int64_t)sensorNs
                            arrivalNs:(int64_t)arrivalNs
                               moving:(BOOL)moving {
  const auto output =
      _stabilizer.update({fromScannerCorners(values), int(width), int(height), sensorNs, arrivalNs, bool(moving)});
  return [[ScannerGuideOutput alloc] initWithOutput:output];
}
- (ScannerGuideOutput *)retainCorners:(nullable const ScannerCorners *)values
                                width:(NSInteger)width
                               height:(NSInteger)height
                             sensorNs:(int64_t)sensorNs
                            arrivalNs:(int64_t)arrivalNs {
  const auto output = _stabilizer.retain({fromScannerCorners(values), int(width), int(height), sensorNs, arrivalNs});
  return output ? [[ScannerGuideOutput alloc] initWithOutput:*output] : nil;
}
+ (BOOL)scoreRejected:(double)score hasScore:(BOOL)hasScore minimum:(double)minimum {
  return guide::scoreRejected(hasScore ? std::optional<double>(score) : std::nullopt, minimum);
}
+ (BOOL)keepScorePause:(BOOL)current speed:(double)speed hasSpeed:(BOOL)hasSpeed sourceWidth:(NSInteger)sourceWidth {
  return guide::keepScorePause(current, hasSpeed ? std::optional<double>(speed) : std::nullopt, int(sourceWidth));
}
+ (BOOL)jumpMotion:(double)speed
          hasSpeed:(BOOL)hasSpeed
       lostRegions:(NSInteger)lostRegions
       sourceWidth:(NSInteger)sourceWidth {
  return guide::jumpMotion(hasSpeed ? std::optional<double>(speed) : std::nullopt, int(lostRegions), int(sourceWidth));
}
@end

@implementation ScannerFlowEstimate
- (instancetype)initWithEstimate:(const motion::Estimate &)estimate {
  if ((self = [super init])) {
    _status = NSInteger(estimate.status);
    _hasSpeed = estimate.speed.has_value();
    _speedValue = estimate.speed.value_or(0.0);
    _sourceWidth = estimate.sourceWidth;
    _validTracks = estimate.validTracks;
    _lostRegions = estimate.lostRegions;
    _hasTransform = estimate.transform.has_value();
    _fromNs = estimate.fromNs;
    _toNs = estimate.toNs;
  }
  return self;
}
@end

@implementation ScannerFlowTracker {
  std::unique_ptr<motion::FlowEstimator> _estimator;
  motion::FlowHistory _history;
}
- (instancetype)init {
  if ((self = [super init]))
    _estimator = std::make_unique<motion::FlowEstimator>();
  return self;
}
- (ScannerFlowEstimate *)updatePixelBuffer:(CVPixelBufferRef)buffer
                               orientation:(uint8_t)orientation
                                      crop:(CGRect)crop
                                  sensorNs:(int64_t)sensorNs
                                    region:(nullable const ScannerCorners *)region
                              fitTransform:(BOOL)fitTransform
                                     error:(NSError **)error {
  try {
    const auto format = CVPixelBufferGetPixelFormatType(buffer);
    const size_t width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer);
    if (CVPixelBufferIsPlanar(buffer) || (format != kCVPixelFormatType_32BGRA && format != kCVPixelFormatType_32RGBA) ||
        width > UINT32_MAX || height > UINT32_MAX || CGRectIsEmpty(crop) || CGRectIsInfinite(crop) ||
        !CGRectEqualToRect(crop, CGRectIntegral(crop)) || crop.origin.x < 0 || crop.origin.y < 0 ||
        CGRectGetMaxX(crop) > width || CGRectGetMaxY(crop) > height)
      throw std::invalid_argument("Expected an integral in-frame packed RGBA/BGRA crop.");
    if (CVPixelBufferLockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess)
      throw std::runtime_error("Cannot lock live flow pixels.");
    CVPixelBufferRetain(buffer);
    // The lease ends inside this call, so the buffer unlocks before the caller reuses it.
    std::shared_ptr<const void> owner(buffer, [](const void *value) {
      auto buffer = const_cast<CVPixelBufferRef>(static_cast<const __CVBuffer *>(value));
      CVPixelBufferUnlockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly);
      CVPixelBufferRelease(buffer);
    });
    const PixelLease lease(
        std::move(owner),
        {static_cast<const std::byte *>(CVPixelBufferGetBaseAddress(buffer)), CVPixelBufferGetDataSize(buffer)},
        {format == kCVPixelFormatType_32BGRA ? PixelFormat::bgra8 : PixelFormat::rgba8,
         {uint32_t(width), uint32_t(height)},
         CVPixelBufferGetBytesPerRow(buffer),
         4,
         {uint32_t(crop.origin.x), uint32_t(crop.origin.y), uint32_t(crop.size.width), uint32_t(crop.size.height)},
         static_cast<Orientation>(orientation)});
    const auto estimate = _estimator->update(lease, sensorNs, fromScannerCorners(region), fitTransform);
    _history.add(estimate);
    return [[ScannerFlowEstimate alloc] initWithEstimate:estimate];
  } catch (const std::exception &cause) {
    _history.clear();
    failure(error, cause);
    return nil;
  }
}
- (BOOL)warpCorners:(ScannerCorners)values
             fromNs:(int64_t)fromNs
               toNs:(int64_t)toNs
                out:(ScannerCorners *)outCorners {
  using P = document_scanner::Point;
  const Corners q{P{values.x0, values.y0}, P{values.x1, values.y1}, P{values.x2, values.y2}, P{values.x3, values.y3}};
  const auto warped = _history.warp(q, fromNs, toNs);
  if (!warped)
    return NO;
  *outCorners = toScannerCorners(*warped);
  return YES;
}
- (void)reset {
  _estimator->reset();
  _history.clear();
}
@end
