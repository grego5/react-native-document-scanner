#include <document_scanner/Tensor.hpp>
#include <algorithm>
#include <cmath>
#include <limits>
#include <stdexcept>

namespace document_scanner {
namespace {
constexpr uint32_t kPrecision = 1u << 22;
constexpr uint32_t kRounding = 1u << 21;
uint32_t rounded(uint32_t value) { return std::min(value >> 22, 255u); }
} // namespace
size_t cornerInputBytes(Size target) {
  if (!target.width || !target.height ||
      static_cast<uint64_t>(target.width) * target.height > std::numeric_limits<int32_t>::max() / (3 * sizeof(float)))
    throw std::invalid_argument("Invalid corner model input dimensions.");
  return static_cast<size_t>(target.width) * target.height * 3 * sizeof(float);
}
Size validateCornerTensors(int inputs, int outputs, bool inputFloat, bool outputFloat, std::span<const int> in,
                           std::span<const int> out) {
  if (inputs != 1 || outputs != 1)
    throw std::invalid_argument("Unexpected DocCornerNet tensor count.");
  if (!inputFloat || in.size() != 4 || in[0] != 1 || in[3] != 3 || in[1] <= 0 || in[2] <= 0)
    throw std::invalid_argument("Expected a float32 [1, height, width, 3] corners-model input.");
  if (!outputFloat || out.size() != 2 || out[0] != 1 || out[1] != 9)
    throw std::invalid_argument("Unexpected DocCornerNet output.");
  const Size result{static_cast<uint32_t>(in[2]), static_cast<uint32_t>(in[1])};
  cornerInputBytes(result);
  return result;
}
bool validPredictionCorners(const Corners &q) {
  for (Point p : q)
    if (!std::isfinite(p.x) || !std::isfinite(p.y) || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1)
      return false;
  for (size_t i = 0; i < 4; ++i) {
    const auto a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    if (!((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) > 1e-6))
      return false;
  }
  return true;
}
std::optional<CornerPrediction> decodeCornerOutput(std::span<const float> values) {
  if (values.size() != 9)
    throw std::invalid_argument("Unexpected DocCornerNet output size.");
  for (float v : values)
    if (!std::isfinite(v))
      throw std::invalid_argument("DocCornerNet returned non-finite output.");
  const Corners q{Point{values[0], values[1]}, Point{values[2], values[3]}, Point{values[4], values[5]},
               Point{values[6], values[7]}};
  if (!validPredictionCorners(q))
    return std::nullopt;
  return CornerPrediction{q, values[8]};
}
TensorPreprocessor::TensorPreprocessor(Size target)
    : _targetWidth(target.width), _targetHeight(target.height), inputBytes_(cornerInputBytes(target)),
      _rowSums(static_cast<size_t>(target.width) * 3) {
  constexpr std::array<float, 3> means{0.485f, 0.456f, 0.406f};
  constexpr std::array<float, 3> deviations{0.229f, 0.224f, 0.225f};
  for (size_t channel = 0; channel < 3; ++channel) {
    for (size_t value = 0; value < 256; ++value) {
      _normalization[channel][value] = (static_cast<float>(value) / 255.f - means[channel]) / deviations[channel];
    }
  }
}

TensorPreprocessor::FlatWeights TensorPreprocessor::buildWeights(uint32_t source, uint32_t target) {
  const double scale = static_cast<double>(source) / target;
  const double filterScale = std::max(1.0, scale);
  FlatWeights result;
  result.starts.reserve(target);
  result.offsets.reserve(target);
  result.counts.reserve(target);
  result.coefficients.reserve(static_cast<size_t>(target) * (static_cast<size_t>(std::ceil(filterScale)) * 2 + 2));
  std::vector<double> raw;
  for (uint32_t index = 0; index < target; ++index) {
    const double center = (index + 0.5) * scale;
    const uint32_t start = static_cast<uint32_t>(std::max(0, static_cast<int>(center - filterScale + 0.5)));
    const uint32_t end = std::min(source, static_cast<uint32_t>(center + filterScale + 0.5));
    const uint32_t count = end - start;
    raw.resize(count);
    double sum = 0;
    for (uint32_t offset = 0; offset < count; ++offset) {
      raw[offset] = std::max(0.0, 1.0 - std::abs((start + offset - center + 0.5) / filterScale));
      sum += raw[offset];
    }
    const uint32_t coeffOffset = static_cast<uint32_t>(result.coefficients.size());
    for (uint32_t offset = 0; offset < count; ++offset) {
      result.coefficients.push_back(static_cast<uint32_t>((raw[offset] / sum) * kPrecision + 0.5));
    }
    result.starts.push_back(start);
    result.offsets.push_back(coeffOffset);
    result.counts.push_back(count);
  }
  return result;
}

namespace {
template <PixelFormat Format>
inline void loadRgbCheckAlpha(const uint8_t *p, uint32_t &r, uint32_t &g, uint32_t &b) {
  if constexpr (Format == PixelFormat::gray8) {
    r = g = b = p[0];
  } else if constexpr (Format == PixelFormat::rgb8) {
    r = p[0];
    g = p[1];
    b = p[2];
  } else if constexpr (Format == PixelFormat::bgr8) {
    r = p[2];
    g = p[1];
    b = p[0];
  } else if constexpr (Format == PixelFormat::rgba8) {
    if (p[3] != 255)
      throw std::invalid_argument("DocCornerNet preprocessing requires opaque source pixels.");
    r = p[0];
    g = p[1];
    b = p[2];
  } else if constexpr (Format == PixelFormat::bgra8) {
    if (p[3] != 255)
      throw std::invalid_argument("DocCornerNet preprocessing requires opaque source pixels.");
    r = p[2];
    g = p[1];
    b = p[0];
  }
}

template <PixelFormat Format, bool Transposed>
void horizontalPass(const uint8_t *origin, ptrdiff_t xStep, ptrdiff_t yStep, uint32_t height, uint32_t targetWidth,
                    const uint32_t *spanStarts, const uint32_t *spanOffsets, const uint32_t *spanCounts,
                    const uint32_t *coeffs, uint32_t *horizontal) {
  if constexpr (!Transposed) {
    for (uint32_t y = 0; y < height; ++y) {
      const uint8_t *rowOrigin = origin + static_cast<ptrdiff_t>(y) * yStep;
      uint32_t *dstRow = horizontal + static_cast<size_t>(y) * targetWidth;
      for (uint32_t x = 0; x < targetWidth; ++x) {
        uint32_t red = kRounding, green = kRounding, blue = kRounding;
        const uint32_t start = spanStarts[x];
        const uint32_t *w = coeffs + spanOffsets[x];
        const uint32_t count = spanCounts[x];
        for (uint32_t k = 0; k < count; ++k) {
          const uint8_t *p = rowOrigin + static_cast<ptrdiff_t>(start + k) * xStep;
          uint32_t r, g, b;
          loadRgbCheckAlpha<Format>(p, r, g, b);
          const uint32_t weight = w[k];
          red += r * weight;
          green += g * weight;
          blue += b * weight;
        }
        dstRow[x] = (rounded(red) << 16) | (rounded(green) << 8) | rounded(blue);
      }
    }
  } else {
    constexpr uint32_t kTileY = 32;
    uint32_t red[kTileY], green[kTileY], blue[kTileY];
    for (uint32_t y0 = 0; y0 < height; y0 += kTileY) {
      const uint32_t tileH = std::min(kTileY, height - y0);
      const uint8_t *tileOrigin = origin + static_cast<ptrdiff_t>(y0) * yStep;
      for (uint32_t x = 0; x < targetWidth; ++x) {
        for (uint32_t ty = 0; ty < tileH; ++ty) {
          red[ty] = kRounding;
          green[ty] = kRounding;
          blue[ty] = kRounding;
        }
        const uint32_t start = spanStarts[x];
        const uint32_t *w = coeffs + spanOffsets[x];
        const uint32_t count = spanCounts[x];
        for (uint32_t k = 0; k < count; ++k) {
          const uint32_t weight = w[k];
          const uint8_t *tapBase = tileOrigin + static_cast<ptrdiff_t>(start + k) * xStep;
          for (uint32_t ty = 0; ty < tileH; ++ty) {
            const uint8_t *p = tapBase + static_cast<ptrdiff_t>(ty) * yStep;
            uint32_t r, g, b;
            loadRgbCheckAlpha<Format>(p, r, g, b);
            red[ty] += r * weight;
            green[ty] += g * weight;
            blue[ty] += b * weight;
          }
        }
        for (uint32_t ty = 0; ty < tileH; ++ty) {
          horizontal[static_cast<size_t>(y0 + ty) * targetWidth + x] =
              (rounded(red[ty]) << 16) | (rounded(green[ty]) << 8) | rounded(blue[ty]);
        }
      }
    }
  }
}

template <bool Transposed>
void dispatchHorizontal(PixelFormat format, const uint8_t *origin, ptrdiff_t xStep, ptrdiff_t yStep, uint32_t height,
                        uint32_t targetWidth, const uint32_t *spanStarts, const uint32_t *spanOffsets,
                        const uint32_t *spanCounts, const uint32_t *coeffs, uint32_t *horizontal) {
  switch (format) {
  case PixelFormat::gray8:
    horizontalPass<PixelFormat::gray8, false>(origin, xStep, yStep, height, targetWidth, spanStarts, spanOffsets,
                                              spanCounts, coeffs, horizontal);
    return;
  case PixelFormat::rgb8:
    horizontalPass<PixelFormat::rgb8, Transposed>(origin, xStep, yStep, height, targetWidth, spanStarts, spanOffsets,
                                                  spanCounts, coeffs, horizontal);
    return;
  case PixelFormat::bgr8:
    horizontalPass<PixelFormat::bgr8, Transposed>(origin, xStep, yStep, height, targetWidth, spanStarts, spanOffsets,
                                                  spanCounts, coeffs, horizontal);
    return;
  case PixelFormat::rgba8:
    horizontalPass<PixelFormat::rgba8, Transposed>(origin, xStep, yStep, height, targetWidth, spanStarts, spanOffsets,
                                                   spanCounts, coeffs, horizontal);
    return;
  case PixelFormat::bgra8:
    horizontalPass<PixelFormat::bgra8, Transposed>(origin, xStep, yStep, height, targetWidth, spanStarts, spanOffsets,
                                                   spanCounts, coeffs, horizontal);
    return;
  }
  throw std::invalid_argument("Unknown pixel format");
}
} // namespace

void TensorPreprocessor::prepare(const PixelLease &source, std::span<float> output) {
  if (output.size_bytes() < inputBytes_ || !output.data())
    throw std::invalid_argument("Tensor buffer is too small.");
  const auto &view = source.view();
  const auto &layout = view.layout();
  const auto crop = layout.crop;
  const auto o = layout.orientation;
  if (crop.width > static_cast<uint32_t>(std::numeric_limits<int>::max()) ||
      crop.height > static_cast<uint32_t>(std::numeric_limits<int>::max()))
    throw std::invalid_argument("Source dimensions exceed resize index bounds.");
  const bool swap = static_cast<unsigned>(o) >= 5;
  const uint32_t width = swap ? crop.height : crop.width, height = swap ? crop.width : crop.height;
  if (_width != width) {
    auto kernels = buildWeights(width, _targetWidth);
    _xWeights = std::move(kernels);
    _width = width;
  }
  if (_height != height) {
    auto kernels = buildWeights(height, _targetHeight);
    if (height > _horizontal.max_size() / _targetWidth) {
      throw std::length_error("Corner model resize workspace is too large.");
    }
    _horizontal.resize(static_cast<size_t>(_targetWidth) * height);
    _yWeights = std::move(kernels);
    _height = height;
  }

  const ptrdiff_t rs = static_cast<ptrdiff_t>(layout.rowStride);
  const ptrdiff_t ps = static_cast<ptrdiff_t>(layout.pixelStride);
  const uint8_t *base = reinterpret_cast<const uint8_t *>(view.bytes().data()) +
                        static_cast<ptrdiff_t>(crop.top) * rs + static_cast<ptrdiff_t>(crop.left) * ps;
  const uint8_t *origin = base;
  ptrdiff_t xStep = ps, yStep = rs;
  switch (o) {
  case Orientation::upright:
    break;
  case Orientation::mirrorHorizontal:
    origin = base + static_cast<ptrdiff_t>(crop.width - 1) * ps;
    xStep = -ps;
    yStep = rs;
    break;
  case Orientation::rotate180:
    origin = base + static_cast<ptrdiff_t>(crop.height - 1) * rs + static_cast<ptrdiff_t>(crop.width - 1) * ps;
    xStep = -ps;
    yStep = -rs;
    break;
  case Orientation::mirrorVertical:
    origin = base + static_cast<ptrdiff_t>(crop.height - 1) * rs;
    xStep = ps;
    yStep = -rs;
    break;
  case Orientation::transpose:
    origin = base;
    xStep = rs;
    yStep = ps;
    break;
  case Orientation::rotate90:
    origin = base + static_cast<ptrdiff_t>(crop.height - 1) * rs;
    xStep = -rs;
    yStep = ps;
    break;
  case Orientation::transverse:
    origin = base + static_cast<ptrdiff_t>(crop.height - 1) * rs + static_cast<ptrdiff_t>(crop.width - 1) * ps;
    xStep = -rs;
    yStep = -ps;
    break;
  case Orientation::rotate270:
    origin = base + static_cast<ptrdiff_t>(crop.width - 1) * ps;
    xStep = rs;
    yStep = -ps;
    break;
  }

  if (swap) {
    dispatchHorizontal<true>(layout.format, origin, xStep, yStep, height, _targetWidth, _xWeights.starts.data(),
                             _xWeights.offsets.data(), _xWeights.counts.data(), _xWeights.coefficients.data(),
                             _horizontal.data());
  } else {
    dispatchHorizontal<false>(layout.format, origin, xStep, yStep, height, _targetWidth, _xWeights.starts.data(),
                              _xWeights.offsets.data(), _xWeights.counts.data(), _xWeights.coefficients.data(),
                              _horizontal.data());
  }

  auto *tensor = output.data();
  for (uint32_t y = 0; y < _targetHeight; ++y) {
    const uint32_t yStart = _yWeights.starts[y];
    const uint32_t yCount = _yWeights.counts[y];
    const uint32_t *coeffs = _yWeights.coefficients.data() + _yWeights.offsets[y];
    std::fill(_rowSums.begin(), _rowSums.end(), kRounding);
    for (uint32_t k = 0; k < yCount; ++k) {
      const uint32_t weight = coeffs[k];
      const uint32_t *srcRow = _horizontal.data() + static_cast<size_t>(yStart + k) * _targetWidth;
      uint32_t *dst = _rowSums.data();
      for (uint32_t x = 0; x < _targetWidth; ++x) {
        const uint32_t px = srcRow[x];
        dst[0] += ((px >> 16) & 255u) * weight;
        dst[1] += ((px >> 8) & 255u) * weight;
        dst[2] += (px & 255u) * weight;
        dst += 3;
      }
    }
    const uint32_t *sums = _rowSums.data();
    for (uint32_t x = 0; x < _targetWidth; ++x) {
      *tensor++ = _normalization[0][rounded(sums[0])];
      *tensor++ = _normalization[1][rounded(sums[1])];
      *tensor++ = _normalization[2][rounded(sums[2])];
      sums += 3;
    }
  }
}
} // namespace document_scanner
