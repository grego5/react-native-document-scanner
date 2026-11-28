#include <document_scanner/RenderGeometry.hpp>
#include <document_scanner/Geometry.hpp>
#include "internal/PageEdges.hpp"
#include "internal/PixelTargets.hpp"
#include <opencv2/imgproc.hpp>
#include <algorithm>
#include <cmath>
#include <limits>
#include <stdexcept>

namespace document_scanner {
GeometricRenderInfo renderGeometry(const PixelLease &lease, const Corners &normalized, double scale,
                                   std::optional<double> paper, bool follow, const PixelAllocator &allocate,
                                   std::optional<RenderSourceRegion> region) {
  namespace g = geometry;
  const auto &layout = lease.view().layout();
  const auto size = layout.size;
  if (layout.format != PixelFormat::rgba8 || layout.pixelStride != 4 || layout.orientation != Orientation::upright ||
      layout.crop.left != 0 || layout.crop.top != 0 || layout.crop.width != size.width ||
      layout.crop.height != size.height || size.width > 4096 || size.height > 4096)
    throw std::invalid_argument(
        "Geometric rendering requires a full upright RGBA8 source no larger than 4096 pixels per side.");
  g::validateRenderCorners(normalized);
  const auto q = [&]() -> Corners {
    if (!region)
      return g::toImage(normalized, size);
    const auto r = *region;
    if (!(std::isfinite(r.photoWidth) && std::isfinite(r.photoHeight) && std::isfinite(r.left) &&
          std::isfinite(r.top) && std::isfinite(r.sample) && r.photoWidth > 0 && r.photoHeight > 0 && r.sample > 0))
      throw std::invalid_argument("Invalid decoded source region.");
    const auto point = [&](Point p) -> Point {
      return {(p.x * r.photoWidth - r.left) / r.sample, (p.y * r.photoHeight - r.top) / r.sample};
    };
    return {point(normalized[0]), point(normalized[1]), point(normalized[2]), point(normalized[3])};
  }();
  const auto target = g::targetCanvas(q, scale, paper);
  std::vector<cv::Point2f> from, to;
  for (Point p : q)
    from.emplace_back(float(p.x), float(p.y));
  for (Point p : target.destination)
    to.emplace_back(float(p.x), float(p.y));
  const cv::Mat homography = cv::getPerspectiveTransform(from, to);
  cv::Mat inverse;
  if (!(cv::invert(homography, inverse) > 0) || !std::isfinite(cv::determinant(homography)))
    throw std::runtime_error("Document geometry produced an unstable perspective transform.");
  // PixelView validates layout; obtain the leased first pixel without exposing OpenCV in the public API.
  // Source storage remains read-only throughout every OpenCV call below.
  const auto sourceBytes = lease.view().bytes();
  cv::Mat source(int(size.height), int(size.width), CV_8UC4, const_cast<std::byte *>(sourceBytes.data()),
                 layout.rowStride);
  const auto output = target.size;
  const cv::Size outputSize(int(output.width), int(output.height));
  const bool inside = std::all_of(
      q.begin(), q.end(), [&](Point p) { return p.x >= 0 && p.x <= size.width && p.y >= 0 && p.y <= size.height; });
  g::Matrix h;
  std::copy_n(homography.ptr<double>(), 9, h.begin());
  auto polygon = g::normalizedOutputPolygon(g::clipImageToCorners(q, size), h, output);
  if (polygon.size() < 3)
    throw std::runtime_error("The selected document does not overlap the captured image.");
  {
    const double *inv = inverse.ptr<double>();
    const auto mapsInside = [&](int x, int y) {
      const double d = inv[6] * x + inv[7] * y + inv[8];
      if (!std::isfinite(d) || d == 0.0)
        return false;
      const double sx = (inv[0] * x + inv[1] * y + inv[2]) / d;
      const double sy = (inv[3] * x + inv[4] * y + inv[5]) / d;
      if (!std::isfinite(sx) || !std::isfinite(sy))
        return false;
      const int ix = cvRound(sx), iy = cvRound(sy);
      return ix >= 0 && ix < int(size.width) && iy >= 0 && iy < int(size.height);
    };
    double sumX = 0, sumY = 0;
    for (const Point &p : polygon) {
      sumX += p.x;
      sumY += p.y;
    }
    const int maxOutX = int(output.width) - 1, maxOutY = int(output.height) - 1;
    const int cx = std::clamp(int(std::floor((sumX / polygon.size()) * output.width)), 0, maxOutX);
    const int cy = std::clamp(int(std::floor((sumY / polygon.size()) * output.height)), 0, maxOutY);
    bool hasPixel = mapsInside(cx, cy);
    if (!hasPixel) {
      // Clip q against the full INTER_NEAREST sampling region [-0.5, W - 0.5] x [-0.5, H - 0.5]
      // so enlarged warps covering only the [-0.5, 0) rounding margin are not missed.
      std::vector<Point> samplePoly(q.begin(), q.end());
      const auto clipAxis = [&](bool isX, double bound, bool keepGreater) {
        if (samplePoly.empty())
          return;
        std::vector<Point> next;
        next.reserve(samplePoly.size() + 1);
        const Point *prev = &samplePoly.back();
        auto insidePlane = [&](const Point &p) {
          const double v = isX ? p.x : p.y;
          return keepGreater ? (v >= bound) : (v <= bound);
        };
        bool prevIn = insidePlane(*prev);
        for (const Point &cur : samplePoly) {
          const bool curIn = insidePlane(cur);
          if (curIn != prevIn) {
            const double a = isX ? prev->x : prev->y;
            const double b = isX ? cur.x : cur.y;
            const double t = (bound - a) / (b - a);
            next.push_back(isX ? Point{bound, prev->y + t * (cur.y - prev->y)}
                               : Point{prev->x + t * (cur.x - prev->x), bound});
          }
          if (curIn)
            next.push_back(cur);
          prev = &cur;
          prevIn = curIn;
        }
        samplePoly = std::move(next);
      };
      clipAxis(true, -0.5, true);
      clipAxis(true, double(size.width) - 0.5, false);
      clipAxis(false, -0.5, true);
      clipAxis(false, double(size.height) - 0.5, false);
      if (!samplePoly.empty()) {
        int x0 = 0, x1 = maxOutX, y0 = 0, y1 = maxOutY;
        double sMinX = std::numeric_limits<double>::infinity(), sMaxX = -std::numeric_limits<double>::infinity();
        double sMinY = std::numeric_limits<double>::infinity(), sMaxY = -std::numeric_limits<double>::infinity();
        bool validBounds = true;
        for (const Point &p : samplePoly) {
          const double d = h[6] * p.x + h[7] * p.y + h[8];
          if (!std::isfinite(d) || d <= 0.0) {
            validBounds = false;
            break;
          }
          const double ox = (h[0] * p.x + h[1] * p.y + h[2]) / d;
          const double oy = (h[3] * p.x + h[4] * p.y + h[5]) / d;
          if (!std::isfinite(ox) || !std::isfinite(oy)) {
            validBounds = false;
            break;
          }
          sMinX = std::min(sMinX, ox);
          sMaxX = std::max(sMaxX, ox);
          sMinY = std::min(sMinY, oy);
          sMaxY = std::max(sMaxY, oy);
        }
        if (validBounds) {
          x0 = std::clamp(int(std::floor(sMinX)) - 1, 0, maxOutX);
          x1 = std::clamp(int(std::ceil(sMaxX)) + 1, 0, maxOutX);
          y0 = std::clamp(int(std::floor(sMinY)) - 1, 0, maxOutY);
          y1 = std::clamp(int(std::ceil(sMaxY)) + 1, 0, maxOutY);
        }
        for (int y = y0; y <= y1 && !hasPixel; ++y) {
          const double row0 = inv[1] * y + inv[2];
          const double row3 = inv[4] * y + inv[5];
          const double row6 = inv[7] * y + inv[8];
          for (int x = x0; x <= x1; ++x) {
            const double d = inv[6] * x + row6;
            if (!std::isfinite(d) || d == 0.0)
              continue;
            const double sx = (inv[0] * x + row0) / d;
            const double sy = (inv[3] * x + row3) / d;
            if (!std::isfinite(sx) || !std::isfinite(sy))
              continue;
            const int ix = cvRound(sx), iy = cvRound(sy);
            if (ix >= 0 && ix < int(size.width) && iy >= 0 && iy < int(size.height)) {
              hasPixel = true;
              break;
            }
          }
        }
      }
    }
    if (!hasPixel)
      throw std::runtime_error("The selected document contains no captured image pixels.");
  }
  internal::PageEdges edges;
  if (follow && inside)
    edges = internal::findPageEdges(source, homography, inverse, int(output.width), int(output.height));
  const bool curved = std::any_of(edges.begin(), edges.end(), [](const auto &edge) { return edge.has_value(); });
  const auto out = internal::target(allocate, PixelFormat::rgba8, outputSize);
  cv::Mat warped = out.mat;
  if (curved)
    internal::remapPageEdges(source, warped, inverse, edges);
  else
    cv::warpPerspective(source, warped, homography, outputSize, cv::INTER_LINEAR, cv::BORDER_CONSTANT,
                        cv::Scalar(248, 248, 248, 255));
  out.kept(warped);
  return {std::move(polygon), curved};
}
GeometricRenderResult renderGeometry(const PixelLease &lease, const Corners &normalized, double scale,
                                     std::optional<double> paper, bool follow,
                                     std::optional<RenderSourceRegion> region) {
  internal::OwnedTarget out;
  auto info = renderGeometry(lease, normalized, scale, paper, follow, out.allocator(), region);
  return {std::move(out).publish(), info.validContentPolygon, info.curved};
}
} // namespace document_scanner
