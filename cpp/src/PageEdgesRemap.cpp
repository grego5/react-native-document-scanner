#include "internal/Kernels.hpp"
#include <opencv2/core/utility.hpp>
#include <opencv2/imgproc.hpp>
#include <algorithm>
namespace document_scanner::internal {
namespace { constexpr int kStripRows = 32; }
void remap(const cv::Mat& source, cv::Mat& into, const double* h, const float* leftOffsets, const float* rightOffsets, const float* topOffsets, const float* bottomOffsets) {
  const int width = into.cols;
  const int height = into.rows;
  const bool flatVertical = topOffsets == nullptr && bottomOffsets == nullptr;
  // Strips run in parallel, each building its own map and remapping into its own rows.
  const int strips = (height + kStripRows - 1) / kStripRows;
  cv::parallel_for_(cv::Range(0, strips), [&](const cv::Range& range) {
    cv::Mat map(kStripRows, width, CV_32FC2);
    for (int strip = range.start; strip < range.end; ++strip) {
      const int first = strip * kStripRows;
      const int rows = std::min(kStripRows, height - first);
      for (int r = 0; r < rows; ++r) {
        const int y = first + r;
        const double v = static_cast<double>(y) / height;
        const double oneMinusV = 1.0 - v;
        const double l = leftOffsets[y];
        // px = x - (1 - u) l + u r = -l + x (1 + (l + r) / width), linear along the row.
        const double slope = 1.0 + (l + rightOffsets[y]) / width;
        const double rx0 = -l * h[0] + h[2], dh0 = slope * h[0];
        const double rx3 = -l * h[3] + h[5], dh3 = slope * h[3];
        const double rx6 = -l * h[6] + h[8], dh6 = slope * h[6];
        auto* out = map.ptr<float>(r);
        if (flatVertical) {
          const double base0 = rx0 + h[1] * y;
          const double base3 = rx3 + h[4] * y;
          const double base6 = rx6 + h[7] * y;
          for (int x = 0; x < width; ++x) {
            const double d = base6 + x * dh6;
            out[2 * x] = static_cast<float>((base0 + x * dh0) / d);
            out[2 * x + 1] = static_cast<float>((base3 + x * dh3) / d);
          }
        } else {
          for (int x = 0; x < width; ++x) {
            const double py = y - oneMinusV * (topOffsets ? topOffsets[x] : 0.0) +
                              v * (bottomOffsets ? bottomOffsets[x] : 0.0);
            const double d = rx6 + x * dh6 + h[7] * py;
            out[2 * x] = static_cast<float>((rx0 + x * dh0 + h[1] * py) / d);
            out[2 * x + 1] = static_cast<float>((rx3 + x * dh3 + h[4] * py) / d);
          }
        }
      }
      cv::Mat rowsOut = into.rowRange(first, first + rows);
      cv::remap(source, rowsOut, map.rowRange(0, rows), cv::noArray(), cv::INTER_LINEAR, cv::BORDER_CONSTANT,
                cv::Scalar(248, 248, 248, 255));
    }
  });
}

}
