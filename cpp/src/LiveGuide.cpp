#include "document_scanner/LiveGuide.hpp"
#include <algorithm>
#include <cmath>
#include <limits>
#include <numbers>
#include <utility>
namespace document_scanner::guide {
namespace {
// Loose bounds that catch only clearly broken quads; steep tilt, receipts and curled pages stay inside.
constexpr double kMinAngle = 40, kMaxAngle = 140; // degrees
constexpr double kMaxSideRatio = 2;               // longer over shorter opposite side
constexpr double kMinAspect = .25, kMaxAspect = 4; // mean horizontal over mean vertical side

struct PixelShape {
  std::array<double, 4> sides; // top, right, bottom, left
  std::array<double, 4> angles; // degrees at TL, TR, BR, BL
};
// Angles and lengths need upright pixels; normalized space skews them on non-square frames.
PixelShape pixelShape(const Corners &q, int width, int height) {
  PixelShape s{};
  for (size_t i = 0; i < 4; ++i) {
    const auto &a = q[i], &b = q[(i + 1) % 4];
    s.sides[i] = std::hypot((b.x - a.x) * width, (b.y - a.y) * height);
    const auto &prev = q[(i + 3) % 4];
    const double ax = (prev.x - a.x) * width, ay = (prev.y - a.y) * height;
    const double bx = (b.x - a.x) * width, by = (b.y - a.y) * height;
    s.angles[i] = std::atan2(std::abs(ax * by - ay * bx), ax * bx + ay * by) * 180 / std::numbers::pi;
  }
  return s;
}
double sideRatio(double a, double b) { return std::max(a, b) / std::min(a, b); }
std::optional<Decision> bounds(const PixelShape &s) {
  for (double angle : s.angles)
    if (angle < kMinAngle || angle > kMaxAngle)
      return Decision::notRectangle;
  if (sideRatio(s.sides[0], s.sides[2]) > kMaxSideRatio || sideRatio(s.sides[1], s.sides[3]) > kMaxSideRatio)
    return Decision::tooTilted;
  const double aspect = (s.sides[0] + s.sides[2]) / (s.sides[1] + s.sides[3]);
  if (!(aspect >= kMinAspect && aspect <= kMaxAspect))
    return Decision::notRectangle;
  return std::nullopt;
}
double maxAngleDeviation(const PixelShape &s) {
  double deviation = 0;
  for (double angle : s.angles)
    deviation = std::max(deviation, std::abs(angle - 90));
  return deviation;
}
// One corner beyond kJumpCorner while the rest stay within kStillCorner (fractions of the mean diagonal).
constexpr double kJumpCorner = .08, kStillCorner = .02;
// A candidate this much more rectangular is a correction, not a jump to resist.
constexpr double kBetterDegrees = 5;
// Any measurable framing motion moves real corners; same threshold as keepScorePause.
constexpr double kJumpMotionFraction = .01; // source widths per second
} // namespace
bool scoreRejected(std::optional<double> score, double minimum) { return minimum > 0 && score && *score < minimum; }
bool keepScorePause(bool current, std::optional<double> speed, int width) {
  return current && !(speed && *speed / width > kJumpMotionFraction);
}
bool jumpMotion(std::optional<double> speed, int lostRegions, int width) {
  return !speed || lostRegions > 0 || *speed / width > kJumpMotionFraction;
}

void Stabilizer::reset() {
  accepted_.reset();
  challengedSensorNs_.reset();
  deadlineNs_ = 0;
  lastTimestamp_.reset();
}
std::optional<Decision> Stabilizer::shape(const Corners &q, const Input &f) const {
  double area = 0;
  for (size_t i = 0; i < 4; ++i)
    area += q[i].x * q[(i + 1) % 4].y - q[(i + 1) % 4].x * q[i].y;
  if (std::abs(area) / 2 * f.width * f.height < config_.minArea * f.width * f.height)
    return Decision::tooSmall;
  for (size_t i = 0; i < 4; ++i) {
    const auto &a = q[i], &b = q[(i + 1) % 4], &c = q[(i + 2) % 4];
    if (!std::isfinite(a.x) || !std::isfinite(a.y) || a.x < 0 || a.x > 1 || a.y < 0 || a.y > 1 ||
        !((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) > 1e-6))
      return Decision::invalid;
  }
  return bounds(pixelShape(q, f.width, f.height));
}
void Stabilizer::accept(const Corners &q, const Input &f) {
  accepted_.emplace(q);
  acceptedSensorNs_ = f.sensorNs;
  ++acceptanceId_;
  deadlineNs_ = f.arrivalNs + config_.holdNs;
}
Output Stabilizer::output(Decision d, bool tracking, bool expired) const {
  return {accepted_ ? (tracking ? Status::tracking : Status::held) : Status::searching,
          d,
          accepted_,
          acceptanceId_,
          deadlineNs_,
          tracking ? 1 : 0,
          expired};
}
bool Stabilizer::resists(const Corners &q, const Input &f) const {
  const auto &a = *accepted_;
  auto distance = [&](const Point &p, const Point &r) { return std::hypot((p.x - r.x) * f.width, (p.y - r.y) * f.height); };
  const double scale = (distance(a[0], a[2]) + distance(a[1], a[3])) / 2;
  int jumped = -1;
  for (size_t i = 0; i < 4; ++i) {
    const double d = distance(q[i], a[i]) / scale;
    if (d > kJumpCorner) {
      if (jumped >= 0)
        return false;
      jumped = static_cast<int>(i);
    } else if (!(d < kStillCorner)) {
      return false;
    }
  }
  return jumped >= 0 && maxAngleDeviation(pixelShape(q, f.width, f.height)) + kBetterDegrees >
                          maxAngleDeviation(pixelShape(a, f.width, f.height));
}
std::optional<Output> Stabilizer::retain(const Input &f) {
  if (!accepted_ || f.arrivalNs >= deadlineNs_ || !f.corners || shape(*f.corners, f))
    return std::nullopt;
  accept(*f.corners, f);
  return output(Decision::agreed, true, false);
}
Output Stabilizer::update(const Input &f) {
  if (lastTimestamp_ && f.sensorNs == *lastTimestamp_)
    return output(Decision::duplicateTimestamp, false, false);
  const bool backward = lastTimestamp_ && f.sensorNs < *lastTimestamp_;
  if (backward)
    reset();
  lastTimestamp_ = f.sensorNs;
  // A challenge expires after one update, and does not carry across a long flow-carried pause.
  const auto challenged = std::exchange(challengedSensorNs_, std::nullopt);
  const bool challengedLast = challenged && f.sensorNs - *challenged <= config_.holdNs;
  const bool expired = accepted_ && f.arrivalNs >= deadlineNs_;
  if (expired)
    accepted_.reset();
  auto invalid = f.corners ? shape(*f.corners, f) : std::optional{Decision::missing};
  Decision d;
  bool tracking = false;
  if (invalid) {
    if (acceptedSensorNs_ != f.sensorNs)
      accepted_.reset();
    d = *invalid;
  } else if (accepted_ && !f.moving && !challengedLast && resists(*f.corners, f)) {
    // Keep the accepted quad for this inference frame without extending its deadline.
    challengedSensorNs_ = f.sensorNs;
    d = Decision::challenging;
  } else {
    d = accepted_ ? Decision::replaced : Decision::acquired;
    accept(*f.corners, f);
    tracking = true;
  }
  return output(backward ? Decision::timestampBackward : d, tracking, expired);
}
} // namespace document_scanner::guide
