#include "internal/Kernels.hpp"

#include <opencv2/core/hal/intrin.hpp>
#include <opencv2/core/utility.hpp>
#include <opencv2/imgproc.hpp>
#include <algorithm>
#include <array>
#include <cmath>
#include <vector>

namespace document_scanner::internal {
namespace {
// Rows per parallel task.
constexpr int kStripRows = 16;

using cv::v_float32x4;
using cv::v_uint8x16;

/** Sixteen 8-bit values as four float vectors. */
inline void widen(const v_uint8x16& bytes, v_float32x4 (&out)[4]) {
  cv::v_uint16x8 low, high;
  cv::v_expand(bytes, low, high);
  cv::v_uint32x4 words[4];
  cv::v_expand(low, words[0], words[1]);
  cv::v_expand(high, words[2], words[3]);
  for (int i = 0; i < 4; ++i) out[i] = cv::v_cvt_f32(cv::v_reinterpret_as_s32(words[i]));
}

/** Four float vectors back to sixteen 8-bit values, rounded half to even and saturated, as cv::saturate_cast. */
inline v_uint8x16 narrow(const v_float32x4 (&values)[4]) {
  return cv::v_pack_u(cv::v_pack(cv::v_round(values[0]), cv::v_round(values[1])),
                      cv::v_pack(cv::v_round(values[2]), cv::v_round(values[3])));
}

/**
 * A small float map enlarged bilinearly to width x height as cv::resize with INTER_LINEAR would, handed out a row at a
 * time: stretched to full width once, each row then blends the two nearest stretched rows.
 */
class Field {
public:
  Field(const cv::Mat& small, int width, int height) : height_(height) {
    cv::resize(small, wide_, cv::Size(width, small.rows), 0, 0, cv::INTER_LINEAR);
  }

  /** Writes row [y] of the enlarged map into [out], one float per column. */
  void row(int y, float* out) const {
    const int last = wide_.rows - 1;
    const double source = std::clamp((y + .5) * wide_.rows / height_ - .5, 0.0, static_cast<double>(last));
    const int low = static_cast<int>(std::floor(source));
    const float t = static_cast<float>(source - low);
    const float s = 1.f - t;
    const float* a = wide_.ptr<float>(low);
    const float* b = wide_.ptr<float>(std::min(low + 1, last));
    const int width = wide_.cols;
    const v_float32x4 vs = cv::v_setall_f32(s), vt = cv::v_setall_f32(t);
    int x = 0;
    for (; x <= width - 4; x += 4)
      cv::v_store(out + x, cv::v_add(cv::v_mul(vs, cv::v_load(a + x)), cv::v_mul(vt, cv::v_load(b + x))));
    for (; x < width; ++x) out[x] = s * a[x] + t * b[x];
  }

  /** Row [y] enlarged and rounded to 8 bits in float, fused without a reload pass. */
  void roundedRow(int y, float* out) const {
    const int last = wide_.rows - 1;
    const double source = std::clamp((y + .5) * wide_.rows / height_ - .5, 0.0, static_cast<double>(last));
    const int low = static_cast<int>(std::floor(source));
    const float t = static_cast<float>(source - low);
    const float s = 1.f - t;
    const float* a = wide_.ptr<float>(low);
    const float* b = wide_.ptr<float>(std::min(low + 1, last));
    const int width = wide_.cols;
    const v_float32x4 vs = cv::v_setall_f32(s), vt = cv::v_setall_f32(t);
    int x = 0;
    for (; x <= width - 16; x += 16) {
      v_float32x4 v[4];
      for (int i = 0; i < 4; ++i)
        v[i] = cv::v_add(cv::v_mul(vs, cv::v_load(a + x + 4 * i)), cv::v_mul(vt, cv::v_load(b + x + 4 * i)));
      widen(narrow(v), v);
      for (int i = 0; i < 4; ++i) cv::v_store(out + x + 4 * i, v[i]);
    }
    for (; x < width; ++x) out[x] = cv::saturate_cast<uchar>(s * a[x] + t * b[x]);
  }

private:
  cv::Mat wide_;
  int height_;
};

/** [v] × [scale] / [paper], zero where [paper] is zero, as Core.divide with a scale computes it. */
inline v_float32x4 divided(const v_float32x4& v, const v_float32x4& scale, const v_float32x4& paper) {
  const v_float32x4 zero = cv::v_setzero_f32();
  const auto empty = cv::v_eq(paper, zero);
  const auto divisor = cv::v_select(empty, cv::v_setall_f32(1.f), paper);
  return cv::v_select(empty, zero, cv::v_div(cv::v_mul(v, scale), divisor));
}

inline uchar divided(float v, float scale, float paper) { return paper != 0 ? cv::saturate_cast<uchar>(v * scale / paper) : 0; }

inline float dividedFloat(float v, float scale, float paper) { return paper != 0 ? v * scale / paper : 0.f; }

/** The factor that brings the brightest of three channels down to white, 1 when none exceeds it. */
inline v_float32x4 keepRatios(const v_float32x4& b, const v_float32x4& g, const v_float32x4& r) {
  const v_float32x4 white = cv::v_setall_f32(255.f);
  const v_float32x4 top = cv::v_max(cv::v_max(b, g), r);
  return cv::v_div(white, cv::v_max(top, white));
}

inline float keepRatios(float b, float g, float r) {
  const float top = std::max({b, g, r});
  return top > 255.f ? 255.f / top : 1.f;
}

/** Fixed-point BT.601 grayscale matching OpenCV COLOR_BGR2GRAY on CV_8U. */
inline v_uint8x16 bgrToGray16(const v_uint8x16& bBytes, const v_uint8x16& gBytes, const v_uint8x16& rBytes) {
  cv::v_uint16x8 bLo, bHi, gLo, gHi, rLo, rHi;
  cv::v_expand(bBytes, bLo, bHi);
  cv::v_expand(gBytes, gLo, gHi);
  cv::v_expand(rBytes, rLo, rHi);
  cv::v_uint32x4 b[4], g[4], r[4], y[4];
  cv::v_expand(bLo, b[0], b[1]);
  cv::v_expand(bHi, b[2], b[3]);
  cv::v_expand(gLo, g[0], g[1]);
  cv::v_expand(gHi, g[2], g[3]);
  cv::v_expand(rLo, r[0], r[1]);
  cv::v_expand(rHi, r[2], r[3]);
  const auto cB = cv::v_setall_u32(1868u), cG = cv::v_setall_u32(9617u), cR = cv::v_setall_u32(4899u);
  const auto cHalf = cv::v_setall_u32(8192u);
  for (int i = 0; i < 4; ++i)
    y[i] = cv::v_shr<14>(cv::v_add(cv::v_add(cv::v_mul(r[i], cR), cv::v_mul(g[i], cG)), cv::v_add(cv::v_mul(b[i], cB), cHalf)));
  return cv::v_pack(cv::v_pack(y[0], y[1]), cv::v_pack(y[2], y[3]));
}

inline void storeWithOptionalLut(uchar* dst, const v_uint8x16& values, const uint8_t* lut) {
  if (lut == nullptr) {
    cv::v_store(dst, values);
  } else {
    alignas(16) uchar tmp[16];
    cv::v_store(tmp, values);
    for (int j = 0; j < 16; ++j) dst[j] = lut[tmp[j]];
  }
}

/** Runs [body] for every row of a [height]-row image, strips of rows in parallel. */
template <typename Body> void forRows(int height, Body&& body) {
  cv::parallel_for_(cv::Range(0, (height + kStripRows - 1) / kStripRows), [&](const cv::Range& range) {
    for (int strip = range.start; strip < range.end; ++strip) {
      const int end = std::min(height, (strip + 1) * kStripRows);
      for (int y = strip * kStripRows; y < end; ++y) body(y);
    }
  });
}

void inkPlanes(std::span<const cv::Mat* const> sources, std::span<cv::Mat* const> destinations,
               std::span<const cv::Mat* const> blurred, const cv::Mat* ink, const cv::Mat& deepenMap,
               const cv::Mat& amountMap, const uint8_t* lut) {
  const int width = sources.front()->cols;
  const int height = sources.front()->rows;
  const Field amount(amountMap, width, height);
  const Field deepen(deepenMap, width, height);
  forRows(height, [&](int y) {
    thread_local std::vector<float> a, k;
    a.resize(width);
    amount.row(y, a.data());
    const bool hasInk = ink != nullptr;
    if (hasInk) {
      k.resize(width);
      deepen.row(y, k.data());
      const uchar* inkRow = ink->ptr<uchar>(y);
      int x = 0;
      for (; x <= width - 16; x += 16) {
        v_float32x4 iv[4];
        widen(cv::v_load(inkRow + x), iv);
        for (int i = 0; i < 4; ++i)
          cv::v_store(k.data() + x + 4 * i, cv::v_mul(iv[i], cv::v_load(k.data() + x + 4 * i)));
      }
      for (; x < width; ++x) k[x] = static_cast<float>(inkRow[x]) * k[x];
    }
    for (size_t c = 0; c < sources.size(); ++c) {
      const uchar* pixel = sources[c]->ptr<uchar>(y);
      uchar* out = destinations[c]->ptr<uchar>(y);
      const uchar* soft = blurred[c]->ptr<uchar>(y);
      int x = 0;
      if (hasInk) {
        for (; x <= width - 16; x += 16) {
          v_float32x4 v[4], b[4];
          widen(cv::v_load(pixel + x), v);
          widen(cv::v_load(soft + x), b);
          for (int i = 0; i < 4; ++i)
            v[i] = cv::v_sub(cv::v_add(v[i], cv::v_mul(cv::v_sub(v[i], b[i]), cv::v_load(a.data() + x + 4 * i))),
                             cv::v_load(k.data() + x + 4 * i));
          storeWithOptionalLut(out + x, narrow(v), lut);
        }
        if (lut != nullptr) {
          for (; x < width; ++x) {
            const float v = pixel[x];
            out[x] = lut[cv::saturate_cast<uchar>((v + (v - soft[x]) * a[x]) - k[x])];
          }
        } else {
          for (; x < width; ++x) {
            const float v = pixel[x];
            out[x] = cv::saturate_cast<uchar>((v + (v - soft[x]) * a[x]) - k[x]);
          }
        }
      } else {
        for (; x <= width - 16; x += 16) {
          v_float32x4 v[4], b[4];
          widen(cv::v_load(pixel + x), v);
          widen(cv::v_load(soft + x), b);
          for (int i = 0; i < 4; ++i)
            v[i] = cv::v_add(v[i], cv::v_mul(cv::v_sub(v[i], b[i]), cv::v_load(a.data() + x + 4 * i)));
          storeWithOptionalLut(out + x, narrow(v), lut);
        }
        if (lut != nullptr) {
          for (; x < width; ++x) {
            const float v = pixel[x];
            out[x] = lut[cv::saturate_cast<uchar>(v + (v - soft[x]) * a[x])];
          }
        } else {
          for (; x < width; ++x) {
            const float v = pixel[x];
            out[x] = cv::saturate_cast<uchar>(v + (v - soft[x]) * a[x]);
          }
        }
      }
    }
  });
}
} // namespace

void ink(const cv::Mat& source, cv::Mat& into, const cv::Mat& blurred, const cv::Mat* ink,
         const cv::Mat& deepen, const cv::Mat& amount, const uint8_t* lut) {
  const cv::Mat* inputs[]{&source};
  cv::Mat* outputs[]{&into};
  const cv::Mat* soft[]{&blurred};
  inkPlanes(inputs, outputs, soft, ink, deepen, amount, lut);
}

void ink(const std::vector<cv::Mat*>& channels, const std::vector<cv::Mat*>& blurred, const cv::Mat* ink,
         const cv::Mat& deepen, const cv::Mat& amount, const uint8_t* lut) {
  inkPlanes(channels, channels, blurred, ink, deepen, amount, lut);
}

void gain(cv::Mat& rgba, const cv::Mat& gainMap) {
  const int width = rgba.cols;
  const Field gain(gainMap, width, rgba.rows);
  forRows(rgba.rows, [&](int y) {
    thread_local std::vector<float> g;
    g.resize(width);
    gain.row(y, g.data());
    uchar* row = rgba.ptr<uchar>(y);
    int x = 0;
    // The gain stops where the brightest channel reaches white, so a pixel keeps its channel ratios.
    const v_float32x4 white = cv::v_setall_f32(255.f);
    for (; x <= width - 16; x += 16) {
      v_uint8x16 channel[4];
      cv::v_load_deinterleave(row + 4 * x, channel[0], channel[1], channel[2], channel[3]);
      v_float32x4 v[3][4], top[4];
      for (int c = 0; c < 3; ++c) widen(channel[c], v[c]);
      for (int i = 0; i < 4; ++i)
        top[i] = cv::v_min(cv::v_load(g.data() + x + 4 * i),
                           cv::v_div(white, cv::v_max(cv::v_max(cv::v_max(v[0][i], v[1][i]), v[2][i]), cv::v_setall_f32(1.f))));
      for (int c = 0; c < 3; ++c) {
        for (int i = 0; i < 4; ++i) v[c][i] = cv::v_mul(v[c][i], top[i]);
        channel[c] = narrow(v[c]);
      }
      cv::v_store_interleave(row + 4 * x, channel[0], channel[1], channel[2], channel[3]);
    }
    for (uchar* pixel = row + 4 * x; x < width; ++x, pixel += 4) {
      const float top = std::min(g[x], 255.f / std::max(float(std::max({pixel[0], pixel[1], pixel[2]})), 1.f));
      pixel[0] = cv::saturate_cast<uchar>(pixel[0] * top);
      pixel[1] = cv::saturate_cast<uchar>(pixel[1] * top);
      pixel[2] = cv::saturate_cast<uchar>(pixel[2] * top);
    }
  });
}
void divide(const cv::Mat& source, const std::vector<cv::Mat*>& into, const cv::Mat& levelMap, const float* scales,
            cv::Mat* outGray) {
  const int srcChannels = source.channels();
  const int outChannels = srcChannels == 4 ? 3 : srcChannels;
  const int width = source.cols;
  const Field level(levelMap, width, source.rows);
  const bool writeGray = outGray != nullptr && outChannels == 3;
  forRows(source.rows, [&](int y) {
    thread_local std::vector<float> paper;
    paper.resize(width);
    level.roundedRow(y, paper.data());
    const uchar* in = source.ptr<uchar>(y);
    uchar* out[3] = {};
    v_float32x4 scaleVec[3];
    for (int c = 0; c < outChannels; ++c) {
      out[c] = into[c]->ptr<uchar>(y);
      scaleVec[c] = cv::v_setall_f32(scales[c]);
    }
    uchar* grayRow = writeGray ? outGray->ptr<uchar>(y) : nullptr;
    int x = 0;
    for (; x <= width - 16; x += 16) {
      v_uint8x16 bytes[3];
      if (srcChannels == 4) {
        v_uint8x16 aBytes;
        cv::v_load_deinterleave(in + 4 * x, bytes[2], bytes[1], bytes[0], aBytes);
      } else if (srcChannels == 3) {
        cv::v_load_deinterleave(in + 3 * x, bytes[0], bytes[1], bytes[2]);
      } else {
        bytes[0] = cv::v_load(in + x);
      }
      v_uint8x16 divBytes[3];
      v_float32x4 levels[4];
      for (int i = 0; i < 4; ++i) levels[i] = cv::v_load(paper.data() + x + 4 * i);
      v_float32x4 v[3][4];
      for (int c = 0; c < outChannels; ++c) {
        widen(bytes[c], v[c]);
        for (int i = 0; i < 4; ++i) v[c][i] = divided(v[c][i], scaleVec[c], levels[i]);
      }
      if (outChannels == 3)
        for (int i = 0; i < 4; ++i) {
          const v_float32x4 fit = keepRatios(v[0][i], v[1][i], v[2][i]);
          for (int c = 0; c < 3; ++c) v[c][i] = cv::v_mul(v[c][i], fit);
        }
      for (int c = 0; c < outChannels; ++c) {
        divBytes[c] = narrow(v[c]);
        cv::v_store(out[c] + x, divBytes[c]);
      }
      if (writeGray)
        cv::v_store(grayRow + x, bgrToGray16(divBytes[0], divBytes[1], divBytes[2]));
    }
    if (srcChannels >= 3) {
      const int step = srcChannels;
      const int blue = srcChannels == 4 ? 2 : 0, red = srcChannels == 4 ? 0 : 2;
      for (; x < width; ++x) {
        float b = dividedFloat(in[step * x + blue], scales[0], paper[x]);
        float g = dividedFloat(in[step * x + 1], scales[1], paper[x]);
        float r = dividedFloat(in[step * x + red], scales[2], paper[x]);
        const float fit = keepRatios(b, g, r);
        const uchar bVal = cv::saturate_cast<uchar>(b * fit);
        const uchar gVal = cv::saturate_cast<uchar>(g * fit);
        const uchar rVal = cv::saturate_cast<uchar>(r * fit);
        out[0][x] = bVal;
        out[1][x] = gVal;
        out[2][x] = rVal;
        if (writeGray)
          grayRow[x] = static_cast<uchar>((4899u * rVal + 9617u * gVal + 1868u * bVal + 8192u) >> 14);
      }
    } else {
      for (; x < width; ++x) out[0][x] = divided(in[x], scales[0], paper[x]);
    }
  });
}
void recolor(const std::vector<cv::Mat>& bgr, const cv::Mat& luma, const cv::Mat& toned, cv::Mat& into, bool rgb) {
  const int width = luma.cols;
  const v_float32x4 zero = cv::v_setzero_f32(), one = cv::v_setall_f32(1.f), white = cv::v_setall_f32(255.f);
  const v_float32x4 six = cv::v_setall_f32(6.f), eighteen = cv::v_setall_f32(18.f), two = cv::v_setall_f32(2.f),
                    three = cv::v_setall_f32(3.f), half = cv::v_setall_f32(.5f), keep = cv::v_setall_f32(.6f);
  forRows(luma.rows, [&](int y) {
    const uchar* b = bgr[0].ptr<uchar>(y);
    const uchar* g = bgr[1].ptr<uchar>(y);
    const uchar* r = bgr[2].ptr<uchar>(y);
    const uchar* before = luma.ptr<uchar>(y);
    const uchar* after = toned.ptr<uchar>(y);
    uchar* out = into.ptr<uchar>(y);
    int x = 0;
    for (; x <= width - 16; x += 16) {
      const v_uint8x16 vb = cv::v_load(b + x), vg = cv::v_load(g + x), vr = cv::v_load(r + x);
      v_float32x4 c[3][4], spread[4], from[4], to[4];
      widen(vb, c[0]);
      widen(vg, c[1]);
      widen(vr, c[2]);
      widen(cv::v_sub(cv::v_max(cv::v_max(vb, vg), vr), cv::v_min(cv::v_min(vb, vg), vr)), spread);
      widen(cv::v_load(before + x), from);
      widen(cv::v_load(after + x), to);
      // Colour takes half the tone change and keeps at least 60% of its distance from white.
      for (int i = 0; i < 4; ++i) {
        const v_float32x4 t = cv::v_min(cv::v_max(cv::v_div(cv::v_sub(spread[i], six), eighteen), zero), one);
        const v_float32x4 w = cv::v_mul(cv::v_mul(t, t), cv::v_sub(three, cv::v_mul(two, t)));
        const v_float32x4 target =
            cv::v_add(from[i], cv::v_mul(cv::v_sub(to[i], from[i]), cv::v_sub(one, cv::v_mul(half, w))));
        const v_float32x4 darker = cv::v_le(target, from[i]);
        const v_float32x4 k = cv::v_div(target, cv::v_max(from[i], one));
        const v_float32x4 fade =
            cv::v_max(cv::v_div(cv::v_sub(white, target), cv::v_max(cv::v_sub(white, from[i]), one)), cv::v_mul(keep, w));
        for (int ch = 0; ch < 3; ++ch)
          c[ch][i] = cv::v_select(darker, cv::v_mul(c[ch][i], k),
                                  cv::v_sub(white, cv::v_mul(cv::v_sub(white, c[ch][i]), fade)));
      }
      const v_uint8x16 nb = narrow(c[0]), ng = narrow(c[1]), nr = narrow(c[2]);
      if (rgb)
        cv::v_store_interleave(out + 3 * x, nr, ng, nb);
      else
        cv::v_store_interleave(out + 3 * x, nb, ng, nr);
    }
    const int first = rgb ? 2 : 0, last = rgb ? 0 : 2;
    for (; x < width; ++x) {
      const float c[3]{float(b[x]), float(g[x]), float(r[x])};
      const float t = std::clamp((float(std::max({b[x], g[x], r[x]}) - std::min({b[x], g[x], r[x]})) - 6.f) / 18.f, 0.f, 1.f);
      const float w = t * t * (3.f - 2.f * t);
      const float from = before[x];
      const float target = from + (after[x] - from) * (1.f - .5f * w);
      float result[3];
      if (target <= from) {
        const float k = from > 0 ? target / from : 0.f;
        for (int i = 0; i < 3; ++i) result[i] = c[i] * k;
      } else {
        const float fade = std::max((255.f - target) / (255.f - from), .6f * w);
        for (int i = 0; i < 3; ++i) result[i] = 255.f - (255.f - c[i]) * fade;
      }
      out[3 * x + first] = cv::saturate_cast<uchar>(result[0]);
      out[3 * x + 1] = cv::saturate_cast<uchar>(result[1]);
      out[3 * x + last] = cv::saturate_cast<uchar>(result[2]);
    }
  });
}
void grayDivide(const cv::Mat& source, cv::Mat& into, const cv::Mat& levelMap, const float* w, const float* gain, float scale) {
  const int srcChannels = source.channels();
  const int width = source.cols;
  const Field level(levelMap, width, source.rows);
  forRows(source.rows, [&](int y) {
    thread_local std::vector<float> paper;
    paper.resize(width);
    level.roundedRow(y, paper.data());
    const uchar* in = source.ptr<uchar>(y);
    uchar* out = into.ptr<uchar>(y);
    const v_float32x4 w0 = cv::v_setall_f32(w[0]), w1 = cv::v_setall_f32(w[1]), w2 = cv::v_setall_f32(w[2]);
    const v_float32x4 gain0 = cv::v_setall_f32(gain[0]), gain1 = cv::v_setall_f32(gain[1]), gain2 = cv::v_setall_f32(gain[2]);
    const v_float32x4 white = cv::v_setall_f32(255.f);
    const v_float32x4 s = cv::v_setall_f32(scale);
    int x = 0;
    const bool rgba = srcChannels == 4;
    for (; x <= width - 16; x += 16) {
      v_uint8x16 bytes[3];
      if (rgba) {
        v_uint8x16 alpha;
        cv::v_load_deinterleave(in + 4 * x, bytes[2], bytes[1], bytes[0], alpha);
      } else {
        cv::v_load_deinterleave(in + 3 * x, bytes[0], bytes[1], bytes[2]);
      }
      v_float32x4 b[4], g[4], r[4];
      widen(bytes[0], b);
      widen(bytes[1], g);
      widen(bytes[2], r);
      // Each balanced channel clips at white before it is weighted, as balancing in its own pass would.
      for (int i = 0; i < 4; ++i) {
        b[i] = cv::v_add(cv::v_add(cv::v_mul(cv::v_min(cv::v_mul(b[i], gain0), white), w0),
                                   cv::v_mul(cv::v_min(cv::v_mul(g[i], gain1), white), w1)),
                         cv::v_mul(cv::v_min(cv::v_mul(r[i], gain2), white), w2));
      }
      widen(narrow(b), b);
      for (int i = 0; i < 4; ++i) b[i] = divided(b[i], s, cv::v_load(paper.data() + x + 4 * i));
      cv::v_store(out + x, narrow(b));
    }
    const int blue = rgba ? 2 : 0, red = rgba ? 0 : 2;
    for (; x < width; ++x) {
      const uchar* pixel = in + srcChannels * x;
      const float gray = cv::saturate_cast<uchar>(std::min(pixel[blue] * gain[0], 255.f) * w[0] +
                                                  std::min(pixel[1] * gain[1], 255.f) * w[1] +
                                                  std::min(pixel[red] * gain[2], 255.f) * w[2]);
      out[x] = divided(gray, scale, paper[x]);
    }
  });
}
}
