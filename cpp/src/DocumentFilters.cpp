#include <document_scanner/DocumentFilters.hpp>
#include "internal/Kernels.hpp"
#include "internal/PixelTargets.hpp"
#include <opencv2/imgproc.hpp>
#include <algorithm>
#include <array>
#include <cmath>
#include <stdexcept>

namespace document_scanner {
namespace {
using internal::OwnedTarget;
using internal::target;
int roundPositive(double value) { return int(std::floor(value + .5)); }
int odd(double value) { return std::max(3, roundPositive(value)) | 1; }
cv::Mat sourceMat(const PixelLease &source) {
  const auto &view = source.view();
  const auto &l = view.layout();
  if (l.format != PixelFormat::rgba8 || l.pixelStride != 4 || l.orientation != Orientation::upright || l.crop.left ||
      l.crop.top || l.crop.width != l.size.width || l.crop.height != l.size.height || l.size.width > 4096 ||
      l.size.height > 4096)
    throw std::invalid_argument("Document filters require full upright RGBA8 pixels up to 4096 per side.");
  return cv::Mat(int(l.size.height), int(l.size.width), CV_8UC4, const_cast<std::byte *>(view.bytes().data()),
                 l.rowStride);
}
void shadows(cv::Mat &rgba) {
  if (std::min(rgba.cols, rgba.rows) < 8)
    return;
  const double scale = std::min(1., 512. / std::max(rgba.cols, rgba.rows));
  cv::Mat small;
  cv::resize(rgba, small, {}, scale, scale, cv::INTER_AREA);
  cv::Mat paper(small.size(), CV_8U);
  for (int y = 0; y < small.rows; ++y) {
    const uchar *src = small.ptr<uchar>(y);
    uchar *dst = paper.ptr<uchar>(y);
    for (int x = 0; x < small.cols; ++x)
      dst[x] = std::max({src[4 * x], src[4 * x + 1], src[4 * x + 2]});
  }
  const int side = odd(std::min(small.cols, small.rows) * .025);
  cv::morphologyEx(paper, paper, cv::MORPH_CLOSE, cv::getStructuringElement(cv::MORPH_RECT, {side, side}));
  paper.convertTo(paper, CV_32F);
  cv::GaussianBlur(paper, paper, {}, 1.5);
  const int left = int(paper.cols * .05), top = int(paper.rows * .05);
  const int yEnd = std::max(top + 1, paper.rows - top), xEnd = std::max(left + 1, paper.cols - left);
  std::vector<float> values;
  values.reserve(size_t(yEnd - top) * size_t(xEnd - left));
  for (int y = top; y < yEnd; ++y) {
    const float *row = paper.ptr<float>(y);
    values.insert(values.end(), row + left, row + xEnd);
  }
  const size_t idx = size_t(roundPositive((values.size() - 1) * .9));
  std::nth_element(values.begin(), values.begin() + idx, values.end());
  const double reference = values[idx];
  const float minPaper = float(reference * .05);
  const float refF = float(reference);
  cv::Mat gain(paper.size(), CV_32F);
  float maximum = 0.f;
  for (int y = 0; y < paper.rows; ++y) {
    const float *pRow = paper.ptr<float>(y);
    float *gRow = gain.ptr<float>(y);
    for (int x = 0; x < paper.cols; ++x) {
      const float denom = std::max(pRow[x], minPaper);
      const float g = denom != 0.f ? std::clamp(refF / denom, 1.f, 2.f) : 1.f;
      gRow[x] = g;
      if (g > maximum)
        maximum = g;
    }
  }
  if (double(maximum) > 1. + 1. / 255)
    internal::gain(rgba, gain);
}
struct Paper {
  cv::Mat level;
  std::array<double, 3> gains;
};
Paper evenLighting(const cv::Mat &source) {
  const double scale = std::min(1., 400. / std::min(source.cols, source.rows));
  cv::Mat small, luma, bright;
  cv::resize(source, small, {}, scale, scale, cv::INTER_AREA);
  if (small.channels() == 4)
    cv::cvtColor(small, small, cv::COLOR_RGBA2BGR);
  small.convertTo(small, CV_32FC3);
  cv::cvtColor(small, luma, cv::COLOR_BGR2GRAY);
  double maximum;
  cv::minMaxLoc(luma, nullptr, &maximum);
  cv::threshold(luma, bright, maximum * .8, 255., cv::THRESH_BINARY);
  bright.convertTo(bright, CV_8U);
  const auto means = cv::mean(small, bright);
  const double neutral = (means[0] + means[1] + means[2]) / 3.;
  const std::array<double, 3> gains{neutral / std::max(means[0], 1.), neutral / std::max(means[1], 1.),
                                    neutral / std::max(means[2], 1.)};
  const float g0 = float(gains[0]), g1 = float(gains[1]), g2 = float(gains[2]);
  cv::Mat neutralMask(small.size(), CV_8U);
  for (int y = 0; y < small.rows; ++y) {
    const float *sRow = small.ptr<float>(y);
    float *lRow = luma.ptr<float>(y);
    uchar *nRow = neutralMask.ptr<uchar>(y);
    for (int x = 0; x < small.cols; ++x) {
      const float b = sRow[3 * x] * g0;
      const float g = sRow[3 * x + 1] * g1;
      const float r = sRow[3 * x + 2] * g2;
      lRow[x] = 0.114f * b + 0.587f * g + 0.299f * r;
      const float hi = std::max({b, g, r});
      const float lo = std::min({b, g, r});
      nRow[x] = (hi - lo) <= hi * 0.12f ? 255 : 0;
    }
  }
  const int shortSide = std::min(small.cols, small.rows);
  const int wideSide = odd(shortSide * .25), strokeSide = odd(shortSide * .05);
  cv::Mat nearby, brightMask, paperMask;
  cv::resize(luma, nearby, {}, .25, .25, cv::INTER_AREA);
  const int nearbySide = odd(std::min(nearby.cols, nearby.rows));
  cv::dilate(nearby, nearby, cv::Mat::ones(nearbySide, nearbySide, CV_8U));
  cv::resize(nearby, nearby, luma.size(), 0, 0, cv::INTER_LINEAR);
  cv::multiply(nearby, .6, nearby);
  cv::compare(luma, nearby, brightMask, cv::CMP_GE);
  cv::bitwise_and(neutralMask, brightMask, paperMask);
  cv::Mat weight, weighted;
  paperMask.convertTo(weight, CV_32F, 1. / 255);
  cv::multiply(luma, weight, weighted);
  double global = cv::mean(luma, paperMask)[0];
  if (!(global > 0))
    cv::minMaxLoc(luma, nullptr, &global);
  cv::Mat level(luma.size(), CV_32F, cv::Scalar(global)), sum, coverage;
  // Coarse to fine: the nearest scale with enough neutral, bright paper wins.
  for (int side : {shortSide | 1, wideSide, strokeSide}) {
    cv::blur(weighted, sum, {side, side});
    cv::blur(weight, coverage, {side, side});
    for (int y = 0; y < level.rows; ++y) {
      const float *sRow = sum.ptr<float>(y);
      const float *cRow = coverage.ptr<float>(y);
      float *lRow = level.ptr<float>(y);
      for (int x = 0; x < level.cols; ++x)
        if (cRow[x] > .05f)
          lRow[x] = sRow[x] / cRow[x];
    }
  }
  cv::blur(level, level, {strokeSide, strokeSide});
  cv::minMaxLoc(level, nullptr, &maximum);
  cv::max(level, maximum * .5, level);
  return {level, gains};
}
float quantile(const cv::Mat &region) {
  uint32_t hist[256]{};
  const int rows = region.rows, cols = region.cols;
  for (int y = 0; y < rows; ++y) {
    const uchar *row = region.ptr<uchar>(y);
    for (int x = 0; x < cols; ++x)
      ++hist[row[x]];
  }
  const double limit = double(region.total()) * .99;
  uint64_t total = 0;
  for (int i = 0; i < 256; ++i) {
    total += hist[i];
    if (double(total) >= limit)
      return float(i);
  }
  return 255;
}
float percentile(std::vector<float> values) {
  const size_t idx = size_t(roundPositive((values.size() - 1) * .9));
  std::nth_element(values.begin(), values.begin() + idx, values.end());
  return values[idx];
}
struct InkDetail {
  cv::Mat ink, deepen, amount;
};
InkDetail measure(const cv::Mat &gray) {
  const auto uniform = [] {
    return InkDetail{{}, cv::Mat(1, 1, CV_32F, cv::Scalar(0)), cv::Mat(1, 1, CV_32F, cv::Scalar(.6f))};
  };
  if (std::min(gray.cols, gray.rows) < 64)
    return uniform();
  cv::Mat ink, half, smooth, signedEdges, edges;
  const int side = odd(std::min(gray.cols, gray.rows) * .01);
  cv::morphologyEx(gray, ink, cv::MORPH_BLACKHAT, cv::getStructuringElement(cv::MORPH_RECT, {side, side}));
  cv::resize(gray, half, {}, .5, .5, cv::INTER_AREA);
  // Keep depth-changing sharpness intermediates independently owned. Reusing
  // one Mat across 8U/16S/8U produced allocation-dependent host sharpness maps.
  cv::GaussianBlur(half, smooth, {}, 1.);
  cv::Laplacian(smooth, signedEdges, CV_16S);
  cv::convertScaleAbs(signedEdges, edges);
  const double tileSide = std::min(gray.cols, gray.rows) / 8.;
  const int rows = std::max(1, roundPositive(gray.rows / tileSide));
  const int cols = std::max(1, roundPositive(gray.cols / tileSide));
  std::vector<float> depth(rows * cols), sharpness(rows * cols), validDepth, validRelative;
  for (int r = 0; r < rows; ++r)
    for (int c = 0; c < cols; ++c) {
      const int y0 = r * gray.rows / rows, y1 = (r + 1) * gray.rows / rows;
      const int x0 = c * gray.cols / cols, x1 = (c + 1) * gray.cols / cols;
      const int i = r * cols + c;
      depth[i] = quantile(ink(cv::Range(y0, y1), cv::Range(x0, x1)));
      sharpness[i] = quantile(
          edges(cv::Range(y0 / 2, std::max(y0 / 2 + 1, y1 / 2)), cv::Range(x0 / 2, std::max(x0 / 2 + 1, x1 / 2))));
      if (depth[i] >= 24) {
        validDepth.push_back(depth[i]);
        validRelative.push_back(sharpness[i] / std::max(depth[i], 1.f));
      }
    }
  if (validDepth.empty())
    return uniform();
  const float target = percentile(validDepth), best = percentile(validRelative);
  // Keep these calculations float32, including neighbour sums, as in Kotlin's FloatArray maps.
  std::vector<float> stretch(depth.size(), 1.f), extra(depth.size(), 0.f);
  for (size_t i = 0; i < depth.size(); ++i)
    if (depth[i] >= 24) {
      stretch[i] = std::clamp(target / depth[i], 1.f, 2.5f);
      if (best > 0)
        extra[i] = std::clamp(1.f - (sharpness[i] / std::max(depth[i], 1.f)) / best, 0.f, .6f) / .6f * 1.2f;
    }
  cv::Mat deepen(rows, cols, CV_32F), amount(rows, cols, CV_32F);
  for (int r = 0; r < rows; ++r)
    for (int c = 0; c < cols; ++c) {
      const int i = r * cols + c;
      float s = stretch[i], e = extra[i];
      if (depth[i] < 24) {
        int count = 0;
        float sumS = 0, sumExtra = 0;
        for (int nr = std::max(0, r - 1); nr <= std::min(rows - 1, r + 1); ++nr)
          for (int nc = std::max(0, c - 1); nc <= std::min(cols - 1, c + 1); ++nc) {
            const int n = nr * cols + nc;
            if (depth[n] >= 24) {
              ++count;
              sumS += stretch[n];
              sumExtra += extra[n];
            }
          }
        if (count > 0) {
          s = sumS / count;
          e = sumExtra / count;
        }
      }
      deepen.at<float>(r, c) = s - 1.f;
      amount.at<float>(r, c) = .6f + e;
    }
  return {ink, deepen, amount};
}
const std::array<uint8_t, 256> &toneCurve(bool document) {
  static const auto make = [](bool doc) {
    const double black = doc ? .12 : .08, white = doc ? .96 : .88, gamma = doc ? 1.6 : 1.3;
    std::array<uint8_t, 256> curve{};
    for (int i = 0; i < 256; ++i)
      curve[i] =
          uint8_t(roundPositive(std::pow(std::clamp((i / 255. - black) / (white - black), 0., 1.), gamma) * 255.));
    return curve;
  };
  static const std::array<uint8_t, 256> documentCurve = make(true);
  static const std::array<uint8_t, 256> enhanceCurve = make(false);
  return document ? documentCurve : enhanceCurve;
}
void finish(std::vector<cv::Mat> &channels, const InkDetail &detail, bool document) {
  std::vector<cv::Mat> blurred(channels.size());
  std::vector<cv::Mat *> channelPointers, blurredPointers;
  for (size_t i = 0; i < channels.size(); ++i) {
    cv::GaussianBlur(channels[i], blurred[i], {}, 1.);
    channelPointers.push_back(&channels[i]);
    blurredPointers.push_back(&blurred[i]);
  }
  internal::ink(channelPointers, blurredPointers, detail.ink.empty() ? nullptr : &detail.ink, detail.deepen,
                detail.amount, toneCurve(document).data());
}
} // namespace
void removeDocumentShadows(const PixelLease &source, const PixelAllocator &allocate) {
  const cv::Mat rgba = sourceMat(source);
  const auto out = target(allocate, PixelFormat::rgba8, rgba.size());
  cv::Mat corrected = out.mat;
  if (corrected.data != rgba.data)
    rgba.copyTo(corrected);
  shadows(corrected);
  out.kept(corrected);
}
OwnedPixels removeDocumentShadows(const PixelLease &source) {
  OwnedTarget out;
  removeDocumentShadows(source, out.allocator());
  return std::move(out).publish();
}
void filterDocument(const PixelLease &source, DocumentFilter filter, bool removeShadows, PixelFormat color,
                    const PixelAllocator &allocate) {
  if (filter != DocumentFilter::none && filter != DocumentFilter::enhance && filter != DocumentFilter::grayscale &&
      filter != DocumentFilter::blackWhite)
    throw std::invalid_argument("Unknown document filter.");
  if (color != PixelFormat::rgb8 && color != PixelFormat::bgr8)
    throw std::invalid_argument("Document color output must be RGB8 or BGR8.");
  cv::Mat rgba = sourceMat(source);
  if (removeShadows) {
    rgba = rgba.clone();
    shadows(rgba);
  }
  if (filter == DocumentFilter::none) {
    const auto out = target(allocate, color, rgba.size());
    cv::Mat converted = out.mat;
    cv::cvtColor(rgba, converted, color == PixelFormat::rgb8 ? cv::COLOR_RGBA2RGB : cv::COLOR_RGBA2BGR);
    out.kept(converted);
    return;
  }
  const auto paper = evenLighting(rgba);
  // The JNI kernel boundary previously narrowed gains and scales separately.
  const std::array<float, 3> gains{float(paper.gains[0]), float(paper.gains[1]), float(paper.gains[2])};
  if (filter == DocumentFilter::enhance) {
    std::vector<cv::Mat> channels(3);
    std::vector<cv::Mat *> into;
    for (auto &channel : channels) {
      channel.create(rgba.size(), CV_8U);
      into.push_back(&channel);
    }
    const float scales[]{float(255. * paper.gains[0]), float(255. * paper.gains[1]), float(255. * paper.gains[2])};
    cv::Mat gray(rgba.size(), CV_8U);
    internal::divide(rgba, into, paper.level, scales, &gray);
    finish(channels, measure(gray), false);
    // Merging in the requested channel order replaces a separate color conversion pass.
    if (color == PixelFormat::rgb8)
      std::swap(channels[0], channels[2]);
    const auto out = target(allocate, color, rgba.size());
    cv::Mat merged = out.mat;
    cv::merge(channels, merged);
    out.kept(merged);
    return;
  }
  const float weights[]{.114f, .587f, .299f};
  const auto out = target(allocate, PixelFormat::gray8, rgba.size());
  cv::Mat gray = out.mat;
  internal::grayDivide(rgba, gray, paper.level, weights, gains.data(), 255.f);
  std::vector<cv::Mat> channels{gray};
  finish(channels, measure(gray), filter == DocumentFilter::blackWhite);
  out.kept(channels[0]);
}
OwnedPixels filterDocument(const PixelLease &source, DocumentFilter filter, bool removeShadows) {
  OwnedTarget out;
  filterDocument(source, filter, removeShadows, PixelFormat::rgb8, out.allocator());
  return std::move(out).publish();
}
} // namespace document_scanner
