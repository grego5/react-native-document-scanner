#include <document_scanner/DocumentFilters.hpp>
#include "internal/Kernels.hpp"
#include "internal/PixelTargets.hpp"
#include <opencv2/imgproc.hpp>
#include <algorithm>
#include <array>
#include <cmath>
#include <optional>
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
float quantileOf(std::vector<float> &values, double q) {
  const size_t idx = size_t(roundPositive((values.size() - 1) * q));
  std::nth_element(values.begin(), values.begin() + idx, values.end());
  return values[idx];
}
double smoothstep(double edge0, double edge1, double x) {
  const double t = std::clamp((x - edge0) / (edge1 - edge0), 0., 1.);
  return t * t * (3. - 2. * t);
}
// Normalised convolution from coarse to fine: the finest box with enough weighted samples sets the level, so
// excluded pixels take the level of the paper around them.
void fill(const cv::Mat &weighted, const cv::Mat &weight, std::initializer_list<int> sides, cv::Mat &level) {
  cv::Mat sum, coverage;
  for (int side : sides) {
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
}
// Smooth page illumination: a quadratic fitted to bright paper tiles, refitted without tiles well below it, so
// broad dark content and shadows do not pull it down. The fit starts from the brightest tiles and grows only where
// its own extrapolation reaches, so a gradual fall-off is followed while a step down to a broad panel is not.
// Empty when too few tiles hold paper.
struct Illumination {
  cv::Mat level;
  double confidence;
};
Illumination smoothIllumination(const cv::Mat &level, const cv::Mat &paperWeight) {
  const int across = 16;
  const int tile = std::max(1, (std::max(level.cols, level.rows) + across - 1) / across);
  struct Sample {
    double u, v, value;
  };
  std::vector<Sample> samples;
  samples.reserve(across * across);
  int tiles = 0;
  std::vector<float> values;
  values.reserve(tile * tile);
  for (int y0 = 0; y0 < level.rows; y0 += tile)
    for (int x0 = 0; x0 < level.cols; x0 += tile) {
      const int y1 = std::min(level.rows, y0 + tile), x1 = std::min(level.cols, x0 + tile);
      ++tiles;
      values.clear();
      for (int y = y0; y < y1; ++y) {
        const float *lRow = level.ptr<float>(y);
        const float *wRow = paperWeight.ptr<float>(y);
        for (int x = x0; x < x1; ++x)
          if (wRow[x] >= .5f)
            values.push_back(lRow[x]);
      }
      if (values.size() * 4 >= size_t(y1 - y0) * size_t(x1 - x0) && !values.empty())
        samples.push_back({(x0 + x1) * .5 / level.cols - .5, (y0 + y1) * .5 / level.rows - .5, quantileOf(values, .75)});
    }
  if (samples.size() < 3)
    return {};
  const auto basis = [](double u, double v, int terms, double *out) {
    const double all[6]{1, u, v, u * u, u * v, v * v};
    std::copy(all, all + terms, out);
  };
  std::vector<float> tileValues;
  tileValues.reserve(samples.size());
  for (const auto &sample : samples)
    tileValues.push_back(float(sample.value));
  const double bright = quantileOf(tileValues, .75);
  std::vector<char> inlier(samples.size());
  for (size_t i = 0; i < samples.size(); ++i)
    inlier[i] = samples[i].value >= .9 * bright;
  cv::Mat coefficients;
  int terms = 1;
  for (int round = 0; round < 8; ++round) {
    const int count = int(std::count(inlier.begin(), inlier.end(), 1));
    terms = count >= 12 ? 6 : count >= 6 ? 3 : 1;
    cv::Mat a(count, terms, CV_64F), b(count, 1, CV_64F);
    for (size_t i = 0, row = 0; i < samples.size(); ++i)
      if (inlier[i]) {
        basis(samples[i].u, samples[i].v, terms, a.ptr<double>(int(row)));
        b.at<double>(int(row++)) = samples[i].value;
      }
    cv::solve(a, b, coefficients, cv::DECOMP_SVD);
    bool changed = false;
    for (size_t i = 0; i < samples.size(); ++i) {
      double t[6];
      basis(samples[i].u, samples[i].v, terms, t);
      double fit = 0;
      for (int k = 0; k < terms; ++k)
        fit += t[k] * coefficients.at<double>(k);
      const char keep = samples[i].value >= .9 * fit;
      changed = changed || keep != inlier[i];
      inlier[i] = keep;
    }
    if (!changed || std::count(inlier.begin(), inlier.end(), 1) < 3)
      break;
  }
  double low = 255, high = 0;
  int inliers = 0;
  for (size_t i = 0; i < samples.size(); ++i)
    if (inlier[i]) {
      low = std::min(low, samples[i].value);
      high = std::max(high, samples[i].value);
      ++inliers;
    }
  if (inliers < 3)
    return {};
  double k[6]{};
  for (int i = 0; i < terms; ++i)
    k[i] = coefficients.at<double>(i);
  cv::Mat smooth(level.size(), CV_32F);
  for (int y = 0; y < smooth.rows; ++y) {
    float *row = smooth.ptr<float>(y);
    const double v = (y + .5) / smooth.rows - .5;
    // Along a row the quadratic is a + b u + c u^2.
    const double a = k[0] + k[2] * v + k[5] * v * v, b = k[1] + k[4] * v, c = k[3];
    for (int x = 0; x < smooth.cols; ++x) {
      const double u = (x + .5) / smooth.cols - .5;
      row[x] = float(std::clamp(a + (b + c * u) * u, .9 * low, 1.05 * high));
    }
  }
  return {smooth, smoothstep(.15, .35, double(inliers) / tiles)};
}
// The paper's own level across a reduced page, with printed content and colour filled from the paper around them.
struct PaperLight {
  cv::Mat paper; // max channel of the paper, reduced size
  float reference; // bright paper level that shaded paper is lifted to
  float confidence; // share of the page with paper evidence, 0..1
  std::array<float, 3> chroma; // paper colour as RGB fractions of its brightest channel
  float agreement; // how consistently regions of the page show that colour, 0..1
};
// Accepts isolated dark regions whose level continues that of an accepted shadow nearby, as when a wide printed rule
// cuts a shadow in two. Print and background sit at a level of their own.
void joinShadows(const cv::Mat &level, const cv::Mat &labels, const std::vector<int> &facing, std::vector<char> &printed,
                 int reach) {
  const int regions = int(printed.size());
  cv::Mat weight(level.size(), CV_32F), weighted, sum, coverage;
  for (bool changed = true; changed;) {
    changed = false;
    bool isolated = false, accepted = false;
    for (int i = 1; i < regions; ++i) {
      isolated = isolated || (printed[i] && facing[i] == 0);
      accepted = accepted || !printed[i];
    }
    if (!isolated || !accepted)
      return;
    for (int y = 0; y < level.rows; ++y) {
      const int *lRow = labels.ptr<int>(y);
      float *wRow = weight.ptr<float>(y);
      for (int x = 0; x < level.cols; ++x)
        wRow[x] = lRow[x] > 0 && !printed[lRow[x]] ? 1.f : 0.f;
    }
    cv::multiply(level, weight, weighted);
    cv::blur(weighted, sum, {reach, reach});
    cv::blur(weight, coverage, {reach, reach});
    std::vector<double> own(regions, 0), nearby(regions, 0);
    std::vector<int> count(regions, 0);
    for (int y = 0; y < level.rows; ++y) {
      const int *lRow = labels.ptr<int>(y);
      const float *vRow = level.ptr<float>(y), *sRow = sum.ptr<float>(y), *cRow = coverage.ptr<float>(y);
      for (int x = 0; x < level.cols; ++x) {
        const int label = lRow[x];
        if (label == 0 || !printed[label] || facing[label] != 0 || cRow[x] <= .05f)
          continue;
        own[label] += vRow[x];
        nearby[label] += sRow[x] / cRow[x];
        ++count[label];
      }
    }
    for (int i = 1; i < regions; ++i)
      if (count[i] >= 8 && std::abs(own[i] - nearby[i]) <= .08 * nearby[i]) {
        printed[i] = 0;
        changed = true;
      }
  }
}
std::optional<PaperLight> paperLight(const cv::Mat &rgba, bool balance) {
  if (std::min(rgba.cols, rgba.rows) < 8)
    return std::nullopt;
  // A whole-number reduction keeps area resampling on its fast path; the few uncovered edge pixels do not matter.
  const int factor = std::max(1, int(std::ceil(std::max(rgba.cols, rgba.rows) / 384.)));
  cv::Mat small;
  if (factor == 1)
    rgba.copyTo(small);
  else
    cv::resize(rgba(cv::Rect(0, 0, rgba.cols / factor * factor, rgba.rows / factor * factor)), small,
               {rgba.cols / factor, rgba.rows / factor}, 0, 0, cv::INTER_AREA);
  const int shortSide = std::min(small.cols, small.rows);
  // Closing each channel removes text strokes and keeps the paper colour beneath them.
  const int side = odd(shortSide * .025);
  cv::morphologyEx(small, small, cv::MORPH_CLOSE, cv::getStructuringElement(cv::MORPH_RECT, {side, side}));
  cv::Mat raw(small.size(), CV_32F);
  std::array<uint32_t, 256> histogram{};
  for (int y = 0; y < small.rows; ++y) {
    const uchar *src = small.ptr<uchar>(y);
    float *dst = raw.ptr<float>(y);
    for (int x = 0; x < small.cols; ++x) {
      const uchar peak = std::max({src[4 * x], src[4 * x + 1], src[4 * x + 2]});
      dst[x] = peak;
      ++histogram[peak];
    }
  }
  float bright = 255;
  const uint64_t rank = uint64_t(roundPositive((raw.total() - 1) * .75));
  for (uint64_t seen = 0, i = 0; i < 256; ++i)
    if ((seen += histogram[i]) > rank) {
      bright = float(i);
      break;
    }
  // Paper colour is the most common colour among bright pixels: paper covers more of a page than any one print colour,
  // even one brighter than it. Shadows keep that colour; printed colour does not.
  constexpr int bins = 32;
  const auto bin = [](float fraction) { return std::min(bins - 1, int(fraction * bins)); };
  std::vector<uint32_t> colours(bins * bins * bins, 0);
  for (int y = 0; y < small.rows; ++y) {
    const uchar *src = small.ptr<uchar>(y);
    const float *lRow = raw.ptr<float>(y);
    for (int x = 0; x < small.cols; ++x)
      if (lRow[x] >= .6f * bright && lRow[x] > 0)
        ++colours[(bin(src[4 * x] / lRow[x]) * bins + bin(src[4 * x + 1] / lRow[x])) * bins + bin(src[4 * x + 2] / lRow[x])];
  }
  const int common = int(std::max_element(colours.begin(), colours.end()) - colours.begin());
  if (colours[common] == 0)
    return std::nullopt;
  const int commonBin[3]{common / (bins * bins), common / bins % bins, common % bins};
  std::array<std::vector<float>, 3> chroma;
  for (auto &channel : chroma)
    channel.reserve(small.total());
  for (int y = 0; y < small.rows; ++y) {
    const uchar *src = small.ptr<uchar>(y);
    const float *lRow = raw.ptr<float>(y);
    for (int x = 0; x < small.cols; ++x) {
      if (!(lRow[x] >= .6f * bright && lRow[x] > 0))
        continue;
      float fractions[3];
      bool similar = true;
      for (int c = 0; c < 3; ++c) {
        fractions[c] = src[4 * x + c] / lRow[x];
        if (std::abs(bin(fractions[c]) - commonBin[c]) > 1) {
          similar = false;
          break;
        }
      }
      if (similar)
        for (int c = 0; c < 3; ++c)
          chroma[c].push_back(fractions[c]);
    }
  }
  const std::array<float, 3> paperChroma{quantileOf(chroma[0], .5), quantileOf(chroma[1], .5), quantileOf(chroma[2], .5)};
  cv::Mat paperWeight(small.size(), CV_32F);
  const auto ratioToBlue = [&](float channel) {
    if (paperChroma[2] > 0.f)
      return channel / paperChroma[2];
    // Normalized fractions are in [0, 1]. An undefined 0/0 ratio admits no sample.
    return channel > 0.f ? 1.f : -1.f;
  };
  const float redToBlue = ratioToBlue(paperChroma[0]), greenToBlue = ratioToBlue(paperChroma[1]);
  const float brightLevel = std::max(bright, 1.f);
  for (int y = 0; y < small.rows; ++y) {
    const uchar *src = small.ptr<uchar>(y);
    const float *lRow = raw.ptr<float>(y);
    float *wRow = paperWeight.ptr<float>(y);
    for (int x = 0; x < small.cols; ++x) {
      float distance = 1.f;
      bool bluer = false;
      if (lRow[x] > 0) {
        distance = 0.f;
        for (int c = 0; c < 3; ++c)
          distance = std::max(distance, std::abs(src[4 * x + c] / lRow[x] - paperChroma[c]));
        bluer = src[4 * x + 2] == lRow[x] && src[4 * x] / lRow[x] <= redToBlue &&
                src[4 * x + 1] / lRow[x] <= greenToBlue;
      }
      // Shade lit by the sky turns bluer as it darkens, so darker pixels may stray further from the paper colour,
      // furthest toward blue. Bright pale colour gets no such allowance.
      const float darkness = std::clamp(1.f - lRow[x] / brightLevel, 0.f, .6f);
      const float tolerance = .10f + (bluer ? 1.5f * std::min(darkness, .4f) : .4f * darkness);
      wRow[x] = std::clamp((tolerance - distance) / .05f, 0.f, 1.f);
    }
  }
  cv::Mat level;
  cv::GaussianBlur(raw, level, {}, 1.5);
  const auto smooth = smoothIllumination(level, paperWeight);
  if (smooth.level.empty() || smooth.confidence <= 0)
    return std::nullopt;
  // Crisp steps are printed edges: most of a 7 px window's range falls within one pixel. A shadow's penumbra
  // spreads it over several.
  cv::Mat gx, gy, gradient, high, low, crisp;
  cv::Sobel(raw, gx, CV_32F, 1, 0, 3, 1. / 8);
  cv::Sobel(raw, gy, CV_32F, 0, 1, 3, 1. / 8);
  cv::magnitude(gx, gy, gradient);
  const cv::Mat window = cv::getStructuringElement(cv::MORPH_RECT, {7, 7});
  cv::dilate(raw, high, window);
  cv::erode(raw, low, window);
  crisp.create(raw.size(), CV_8U);
  for (int y = 0; y < raw.rows; ++y) {
    const float *gRow = gradient.ptr<float>(y), *hRow = high.ptr<float>(y), *lRow = low.ptr<float>(y);
    uchar *cRow = crisp.ptr<uchar>(y);
    for (int x = 0; x < raw.cols; ++x) {
      const float range = hRow[x] - lRow[x];
      cRow[x] = range >= std::max(8.f, .04f * hRow[x]) && gRow[x] >= .35f * range ? 255 : 0;
    }
  }
  cv::Mat edges, near;
  cv::dilate(crisp, edges, cv::Mat::ones(3, 3, CV_8U));
  cv::dilate(crisp, near, cv::Mat::ones(5, 5, CV_8U));
  // Crisp edges separate dark regions, so a shadow reaching the sheet's edge stays apart from a dim background.
  cv::Mat dark(raw.size(), CV_8U), lit(raw.size(), CV_8U), litNear;
  for (int y = 0; y < raw.rows; ++y) {
    const float *lRow = level.ptr<float>(y), *sRow = smooth.level.ptr<float>(y), *wRow = paperWeight.ptr<float>(y);
    const uchar *eRow = edges.ptr<uchar>(y);
    uchar *dRow = dark.ptr<uchar>(y), *tRow = lit.ptr<uchar>(y);
    for (int x = 0; x < raw.cols; ++x) {
      const bool paper = wRow[x] >= .5f && !eRow[x], shaded = lRow[x] < .95f * sRow[x];
      dRow[x] = paper && shaded ? 255 : 0;
      tRow[x] = paper && !shaded ? 255 : 0;
    }
  }
  // The blur in [level] darkens a sliver beside every crisp edge, which is not a region of its own.
  cv::morphologyEx(dark, dark, cv::MORPH_OPEN, cv::Mat::ones(5, 5, CV_8U));
  // Reaches across the band of a crisp edge and its sliver.
  cv::dilate(lit, litNear, cv::Mat::ones(13, 13, CV_8U));
  // A dark region is shadow only when it fades into lit paper through a penumbra. One that meets lit paper mostly at
  // crisp edges is print, and one that never meets it is print inside a shadow or background around the sheet.
  cv::Mat labels;
  const int regions = cv::connectedComponents(dark, labels, 8, CV_32S);
  std::vector<int> facing(regions, 0), facingCrisp(regions, 0);
  for (int y = 0; y < raw.rows; ++y) {
    const int *lRow = labels.ptr<int>(y);
    const uchar *nRow = near.ptr<uchar>(y), *tRow = litNear.ptr<uchar>(y);
    for (int x = 0; x < raw.cols; ++x) {
      const int label = lRow[x];
      if (label == 0 || !tRow[x])
        continue;
      bool edge = false;
      for (const auto [dx, dy] : {std::pair{-1, 0}, {1, 0}, {0, -1}, {0, 1}}) {
        const int nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= raw.cols || ny >= raw.rows || labels.at<int>(ny, nx) != 0)
          continue;
        edge = true;
      }
      facing[label] += edge;
      facingCrisp[label] += edge && nRow[x];
    }
  }
  std::vector<char> printed(regions, 0);
  for (int i = 1; i < regions; ++i)
    printed[i] = 2 * facingCrisp[i] >= facing[i];
  joinShadows(level, labels, facing, printed, odd(shortSide * .4));
  cv::Mat weight(raw.size(), CV_32F), weighted;
  for (int y = 0; y < raw.rows; ++y) {
    const int *lRow = labels.ptr<int>(y);
    const uchar *eRow = edges.ptr<uchar>(y);
    const float *wRow0 = paperWeight.ptr<float>(y), *vRow = level.ptr<float>(y), *sRow = smooth.level.ptr<float>(y);
    float *wRow = weight.ptr<float>(y);
    for (int x = 0; x < raw.cols; ++x) {
      // Shade counts as paper only inside a region accepted as shadow.
      const bool stray = lRow[x] == 0 && vRow[x] < .95f * sRow[x];
      const bool excluded = eRow[x] || stray || printed[lRow[x]];
      wRow[x] = excluded ? 0.f : wRow0[x];
    }
  }
  cv::multiply(level, weight, weighted);
  cv::Mat paper = smooth.level.clone();
  fill(weighted, weight, {odd(shortSide * .25), odd(shortSide * .05), odd(shortSide * .012)}, paper);
  const int left = int(paper.cols * .05), top = int(paper.rows * .05);
  const int yEnd = std::max(top + 1, paper.rows - top), xEnd = std::max(left + 1, paper.cols - left);
  std::vector<float> values;
  values.reserve(size_t(yEnd - top) * size_t(xEnd - left));
  for (int y = top; y < yEnd; ++y) {
    const float *row = paper.ptr<float>(y);
    values.insert(values.end(), row + left, row + xEnd);
  }
  const float reference = quantileOf(values, .9);
  if (!balance)
    return PaperLight{paper, reference, float(smooth.confidence), paperChroma, 0.f};
  // Regions of clean paper should agree on its colour before white balance trusts it.
  const int tile = std::max(1, (std::max(raw.cols, raw.rows) + 15) / 16);
  int tiles = 0;
  std::vector<float> deviations;
  deviations.reserve(16 * 16);
  std::array<std::vector<float>, 3> tileChroma;
  for (auto &channel : tileChroma)
    channel.reserve(tile * tile);
  for (int y0 = 0; y0 < raw.rows; y0 += tile)
    for (int x0 = 0; x0 < raw.cols; x0 += tile) {
      const int y1 = std::min(raw.rows, y0 + tile), x1 = std::min(raw.cols, x0 + tile);
      ++tiles;
      for (auto &c : tileChroma)
        c.clear();
      for (int y = y0; y < y1; ++y) {
        const uchar *src = small.ptr<uchar>(y);
        const float *wRow = weight.ptr<float>(y), *lRow = raw.ptr<float>(y), *pRow = paper.ptr<float>(y);
        for (int x = x0; x < x1; ++x)
          if (wRow[x] >= .5f && lRow[x] >= .9f * pRow[x])
            for (int c = 0; c < 3; ++c)
              tileChroma[c].push_back(src[4 * x + c] / lRow[x]);
      }
      if (tileChroma[0].size() * 4 < size_t(y1 - y0) * size_t(x1 - x0) || tileChroma[0].empty())
        continue;
      float deviation = 0;
      for (int c = 0; c < 3; ++c)
        deviation = std::max(deviation, std::abs(quantileOf(tileChroma[c], .5) - paperChroma[c]));
      deviations.push_back(deviation);
    }
  const float agreement =
      deviations.empty() ? 0.f
                         : float(smoothstep(.15, .35, double(deviations.size()) / tiles) *
                                 (1. - smoothstep(.02, .05, quantileOf(deviations, .5))));
  return PaperLight{paper, reference, float(smooth.confidence), paperChroma, agreement};
}
void shadows(cv::Mat &rgba) {
  const auto light = paperLight(rgba, false);
  if (!light)
    return;
  const cv::Mat &paper = light->paper;
  const float reference = light->reference, confidence = light->confidence;
  cv::Mat gain(paper.size(), CV_32F);
  float maximum = 0.f;
  for (int y = 0; y < paper.rows; ++y) {
    const float *pRow = paper.ptr<float>(y);
    float *gRow = gain.ptr<float>(y);
    for (int x = 0; x < paper.cols; ++x) {
      const float denom = std::max(pRow[x], reference * .05f);
      const float g = 1.f + (std::clamp(reference / denom, 1.f, 2.f) - 1.f) * confidence;
      gRow[x] = g;
      maximum = std::max(maximum, g);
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
  cv::Mat level(luma.size(), CV_32F, cv::Scalar(global));
  fill(weighted, weight, {shortSide | 1, wideSide, strokeSide}, level);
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
  const float target = quantileOf(validDepth, .9), best = quantileOf(validRelative, .9);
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
enum class Tone { gray, document, color };
const std::array<uint8_t, 256> &toneCurve(Tone tone) {
  static const auto make = [](double black, double white, double gamma) {
    std::array<uint8_t, 256> curve{};
    for (int i = 0; i < 256; ++i)
      curve[i] =
          uint8_t(roundPositive(std::pow(std::clamp((i / 255. - black) / (white - black), 0., 1.), gamma) * 255.));
    return curve;
  };
  // Colour luminance eases into white instead of cutting at a white point, so pale colours keep some tone.
  static const auto makeColor = [] {
    std::array<uint8_t, 256> curve{};
    for (int i = 0; i < 256; ++i) {
      const double x = i / 255., base = std::pow(std::clamp((x - .08) / .92, 0., 1.), 1.15);
      curve[i] = uint8_t(roundPositive((base + (1. - base) * smoothstep(.86, .98, x)) * 255.));
    }
    return curve;
  };
  static const std::array<uint8_t, 256> documentCurve = make(.12, .96, 1.6);
  static const std::array<uint8_t, 256> grayCurve = make(.08, .88, 1.3);
  static const std::array<uint8_t, 256> colorCurve = makeColor();
  return tone == Tone::document ? documentCurve : tone == Tone::gray ? grayCurve : colorCurve;
}
void finish(const cv::Mat &source, cv::Mat &into, const InkDetail &detail, Tone tone) {
  cv::Mat blurred;
  cv::GaussianBlur(source, blurred, {}, 1.);
  internal::ink(source, into, blurred, detail.ink.empty() ? nullptr : &detail.ink, detail.deepen, detail.amount,
                toneCurve(tone).data());
}
// Enhance lighting: one level per pixel from the paper's brightest channel, and a white balance limited to paper
// whose colour the page agrees on. Cream paper and warm light look alike, so only mild warm casts are removed; blue
// paper is rare, so cool camera casts are removed up to a stronger tint.
struct ColorLighting {
  cv::Mat level;
  std::array<float, 3> gains; // BGR
};
ColorLighting colorLighting(const cv::Mat &rgba) {
  const auto light = paperLight(rgba, true);
  if (!light) {
    auto paper = evenLighting(rgba);
    return {paper.level, {1.f, 1.f, 1.f}};
  }
  const auto &chroma = light->chroma;
  const float top = std::max({chroma[0], chroma[1], chroma[2]});
  const float cast = top / std::max(std::min({chroma[0], chroma[1], chroma[2]}), 1e-3f);
  // Extend the correction range only as blue rises above both other channels.
  // Green and magenta paper can have nearly identical red and blue fractions.
  const double blue = smoothstep(0., .10, chroma[2] - std::max(chroma[0], chroma[1]));
  const double mild = 1. - smoothstep(1.12, 1.25, cast);
  const double cool = 1. - smoothstep(1.45, 1.7, cast);
  const float strength = light->agreement * float(mild + blue * (cool - mild));
  std::array<float, 3> rgb{};
  float brightest = 0;
  for (int c = 0; c < 3; ++c) {
    rgb[c] = std::clamp(1.f + (top / std::max(chroma[c], 1e-3f) - 1.f) * strength, .75f, 1.6f);
    brightest = std::max(brightest, chroma[c] * rgb[c]);
  }
  cv::Mat level = light->paper * (brightest / std::max(top, 1e-3f));
  double maximum;
  cv::minMaxLoc(level, nullptr, &maximum);
  cv::max(level, maximum * .5, level);
  return {level, {rgb[2], rgb[1], rgb[0]}};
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
  if (filter == DocumentFilter::enhance) {
    const auto lighting = colorLighting(rgba);
    std::vector<cv::Mat> channels(3);
    std::vector<cv::Mat *> into;
    for (auto &channel : channels) {
      channel.create(rgba.size(), CV_8U);
      into.push_back(&channel);
    }
    const float scales[]{255.f * lighting.gains[0], 255.f * lighting.gains[1], 255.f * lighting.gains[2]};
    cv::Mat gray(rgba.size(), CV_8U);
    internal::divide(rgba, into, lighting.level, scales, &gray);
    // Contrast, ink and sharpening act on luminance; colour is then rebuilt around it with its hue kept.
    cv::Mat toned(gray.size(), CV_8U);
    finish(gray, toned, measure(gray), Tone::color);
    const auto out = target(allocate, color, rgba.size());
    cv::Mat merged = out.mat;
    internal::recolor(channels, gray, toned, merged, color == PixelFormat::rgb8);
    out.kept(merged);
    return;
  }
  const auto paper = evenLighting(rgba);
  // The JNI kernel boundary previously narrowed gains and scales separately.
  const std::array<float, 3> gains{float(paper.gains[0]), float(paper.gains[1]), float(paper.gains[2])};
  const float weights[]{.114f, .587f, .299f};
  const auto out = target(allocate, PixelFormat::gray8, rgba.size());
  cv::Mat gray = out.mat;
  internal::grayDivide(rgba, gray, paper.level, weights, gains.data(), 255.f);
  finish(gray, gray, measure(gray), filter == DocumentFilter::blackWhite ? Tone::document : Tone::gray);
  out.kept(gray);
}
OwnedPixels filterDocument(const PixelLease &source, DocumentFilter filter, bool removeShadows) {
  OwnedTarget out;
  filterDocument(source, filter, removeShadows, PixelFormat::rgb8, out.allocator());
  return std::move(out).publish();
}
} // namespace document_scanner
