#include "internal/Kernels.hpp"

#include <opencv2/core/hal/intrin.hpp>
#include <opencv2/core/utility.hpp>
#include <opencv2/imgproc.hpp>
#include <algorithm>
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
  return cv::v_select(cv::v_eq(paper, zero), zero, cv::v_div(cv::v_mul(v, scale), paper));
}

inline uchar divided(float v, float scale, float paper) { return paper != 0 ? cv::saturate_cast<uchar>(v * scale / paper) : 0; }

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
} // namespace

void ink(const std::vector<cv::Mat*>& channels, const std::vector<cv::Mat*>& blurred, const cv::Mat* ink,
         const cv::Mat& deepenMap, const cv::Mat& amountMap, const uint8_t* lut) {
  const int width = channels.front()->cols;
  const int height = channels.front()->rows;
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
    for (size_t c = 0; c < channels.size(); ++c) {
      uchar* pixel = channels[c]->ptr<uchar>(y);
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
          storeWithOptionalLut(pixel + x, narrow(v), lut);
        }
        if (lut != nullptr) {
          for (; x < width; ++x) {
            const float v = pixel[x];
            pixel[x] = lut[cv::saturate_cast<uchar>((v + (v - soft[x]) * a[x]) - k[x])];
          }
        } else {
          for (; x < width; ++x) {
            const float v = pixel[x];
            pixel[x] = cv::saturate_cast<uchar>((v + (v - soft[x]) * a[x]) - k[x]);
          }
        }
      } else {
        for (; x <= width - 16; x += 16) {
          v_float32x4 v[4], b[4];
          widen(cv::v_load(pixel + x), v);
          widen(cv::v_load(soft + x), b);
          for (int i = 0; i < 4; ++i)
            v[i] = cv::v_add(v[i], cv::v_mul(cv::v_sub(v[i], b[i]), cv::v_load(a.data() + x + 4 * i)));
          storeWithOptionalLut(pixel + x, narrow(v), lut);
        }
        if (lut != nullptr) {
          for (; x < width; ++x) {
            const float v = pixel[x];
            pixel[x] = lut[cv::saturate_cast<uchar>(v + (v - soft[x]) * a[x])];
          }
        } else {
          for (; x < width; ++x) {
            const float v = pixel[x];
            pixel[x] = cv::saturate_cast<uchar>(v + (v - soft[x]) * a[x]);
          }
        }
      }
    }
  });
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
    for (; x <= width - 16; x += 16) {
      v_uint8x16 channel[4];
      cv::v_load_deinterleave(row + 4 * x, channel[0], channel[1], channel[2], channel[3]);
      for (int c = 0; c < 3; ++c) {
        v_float32x4 v[4];
        widen(channel[c], v);
        for (int i = 0; i < 4; ++i) v[i] = cv::v_mul(v[i], cv::v_load(g.data() + x + 4 * i));
        channel[c] = narrow(v);
      }
      cv::v_store_interleave(row + 4 * x, channel[0], channel[1], channel[2], channel[3]);
    }
    for (uchar* pixel = row + 4 * x; x < width; ++x, pixel += 4) {
      pixel[0] = cv::saturate_cast<uchar>(pixel[0] * g[x]);
      pixel[1] = cv::saturate_cast<uchar>(pixel[1] * g[x]);
      pixel[2] = cv::saturate_cast<uchar>(pixel[2] * g[x]);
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
      for (int c = 0; c < outChannels; ++c) {
        v_float32x4 v[4];
        widen(bytes[c], v);
        for (int i = 0; i < 4; ++i) v[i] = divided(v[i], scaleVec[c], cv::v_load(paper.data() + x + 4 * i));
        divBytes[c] = narrow(v);
        cv::v_store(out[c] + x, divBytes[c]);
      }
      if (writeGray)
        cv::v_store(grayRow + x, bgrToGray16(divBytes[0], divBytes[1], divBytes[2]));
    }
    if (srcChannels == 4) {
      for (; x < width; ++x) {
        const uchar bVal = divided(in[4 * x + 2], scales[0], paper[x]);
        const uchar gVal = divided(in[4 * x + 1], scales[1], paper[x]);
        const uchar rVal = divided(in[4 * x + 0], scales[2], paper[x]);
        out[0][x] = bVal;
        out[1][x] = gVal;
        out[2][x] = rVal;
        if (writeGray)
          grayRow[x] = static_cast<uchar>((4899u * rVal + 9617u * gVal + 1868u * bVal + 8192u) >> 14);
      }
    } else if (srcChannels == 3) {
      for (; x < width; ++x) {
        const uchar bVal = divided(in[3 * x], scales[0], paper[x]);
        const uchar gVal = divided(in[3 * x + 1], scales[1], paper[x]);
        const uchar rVal = divided(in[3 * x + 2], scales[2], paper[x]);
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
    if (srcChannels == 4) {
      for (; x <= width - 16; x += 16) {
        v_uint8x16 bytes[3], aBytes;
        cv::v_load_deinterleave(in + 4 * x, bytes[2], bytes[1], bytes[0], aBytes);
        v_float32x4 b[4], g[4], r[4];
        widen(bytes[0], b);
        widen(bytes[1], g);
        widen(bytes[2], r);
        for (int i = 0; i < 4; ++i) {
          b[i] = cv::v_add(cv::v_add(cv::v_mul(cv::v_min(cv::v_mul(b[i], gain0), white), w0),
                                     cv::v_mul(cv::v_min(cv::v_mul(g[i], gain1), white), w1)),
                           cv::v_mul(cv::v_min(cv::v_mul(r[i], gain2), white), w2));
        }
        widen(narrow(b), b);
        for (int i = 0; i < 4; ++i) b[i] = divided(b[i], s, cv::v_load(paper.data() + x + 4 * i));
        cv::v_store(out + x, narrow(b));
      }
      for (; x < width; ++x) {
        const float gray = cv::saturate_cast<uchar>(std::min(in[4 * x + 2] * gain[0], 255.f) * w[0] +
                                                    std::min(in[4 * x + 1] * gain[1], 255.f) * w[1] +
                                                    std::min(in[4 * x + 0] * gain[2], 255.f) * w[2]);
        out[x] = divided(gray, scale, paper[x]);
      }
    } else {
      for (; x <= width - 16; x += 16) {
        v_uint8x16 bytes[3];
        cv::v_load_deinterleave(in + 3 * x, bytes[0], bytes[1], bytes[2]);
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
      for (; x < width; ++x) {
        const float gray = cv::saturate_cast<uchar>(std::min(in[3 * x] * gain[0], 255.f) * w[0] +
                                                    std::min(in[3 * x + 1] * gain[1], 255.f) * w[1] +
                                                    std::min(in[3 * x + 2] * gain[2], 255.f) * w[2]);
        out[x] = divided(gray, scale, paper[x]);
      }
    }
  });
}
}
