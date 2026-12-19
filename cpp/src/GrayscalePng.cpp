#include <document_scanner/GrayscalePng.hpp>
#include <zlib.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <stdexcept>
#include <string_view>

namespace document_scanner {
namespace {
constexpr std::array<std::byte, 8> signature{std::byte{137}, std::byte{80}, std::byte{78}, std::byte{71},
                                             std::byte{13},  std::byte{10}, std::byte{26}, std::byte{10}};
void dimensions(Size size) {
  if (!size.width || !size.height || size.width > uint32_t(std::numeric_limits<int32_t>::max()) ||
      size.height > uint32_t(std::numeric_limits<int32_t>::max()))
    throw std::invalid_argument("PNG dimensions must be positive 31-bit integers.");
}
void grayLayout(const PixelLayout &l) {
  if (l.format != PixelFormat::gray8 || l.pixelStride != 1 || l.orientation != Orientation::upright || l.crop.left ||
      l.crop.top || l.crop.width != l.size.width || l.crop.height != l.size.height)
    throw std::invalid_argument("PNG input must be full upright gray8 pixels (row padding allowed).");
}
void put32(std::span<std::byte> into, uint32_t value) {
  for (int i = 0; i < 4; ++i)
    into[i] = std::byte((value >> (24 - 8 * i)) & 255);
}
void chunk(const ByteSink &sink, std::string_view type, std::span<const std::byte> data) {
  std::array<std::byte, 8> header{};
  put32(header, uint32_t(data.size()));
  for (size_t i = 0; i < 4; ++i)
    header[i + 4] = std::byte(type[i]);
  uLong crc = crc32(0, reinterpret_cast<const Bytef *>(header.data() + 4), 4);
  // zlib treats a null buffer as CRC initialization, even when the length is zero.
  if (!data.empty())
    crc = crc32(crc, reinterpret_cast<const Bytef *>(data.data()), uInt(data.size()));
  std::array<std::byte, 4> footer{};
  put32(footer, uint32_t(crc));
  sink(header);
  if (!data.empty())
    sink(data);
  sink(footer);
}
class Deflater final {
public:
  Deflater() {
    if (deflateInit(&stream, 4) != Z_OK)
      throw std::runtime_error("PNG zlib initialization failed.");
  }
  ~Deflater() { deflateEnd(&stream); }
  Deflater(const Deflater &) = delete;
  Deflater &operator=(const Deflater &) = delete;
  z_stream stream{};
};
constexpr std::array<uint8_t, 256> kQuantize4 = [] {
  std::array<uint8_t, 256> lut{};
  for (unsigned i = 0; i < 256; ++i)
    lut[i] = static_cast<uint8_t>((i + 8u) / 17u);
  return lut;
}();
template <class RowProvider> void encode(Size size, RowProvider &&withRow, const ByteSink &sink, bool png) {
  dimensions(size);
  if (!sink)
    throw std::invalid_argument("PNG requires a row reader and output sink.");
  const size_t rowBytes = size.width / 2 + size.width % 2;
  std::vector<std::byte> packed(rowBytes + 1, std::byte{0}), previous(rowBytes + 1, std::byte{0});
  std::array<std::vector<std::byte>, 4> filtered;
  for (size_t i = 0; i < filtered.size(); ++i) {
    filtered[i].resize(rowBytes + 1);
    filtered[i][0] = std::byte(i + 1);
  }
  std::array<std::byte, 64 * 1024> compressed{};
  Deflater deflater;
  auto &z = deflater.stream;
  if (png) {
    sink(signature);
    std::array<std::byte, 13> header{};
    put32(header, size.width);
    put32(std::span(header).subspan(4), size.height);
    header[8] = std::byte{4};
    chunk(sink, "IHDR", header);
  }
  const auto emit = [&] {
    const size_t count = compressed.size() - z.avail_out;
    if (!count)
      return;
    const auto data = std::span<const std::byte>(compressed).first(count);
    if (png)
      chunk(sink, "IDAT", data);
    else
      sink(data);
  };
  const size_t pairs = size.width / 2;
  const bool hasOdd = (size.width & 1u) != 0;
  const auto packRow = [&](std::span<const std::byte> row) {
    const auto *src = reinterpret_cast<const uint8_t *>(row.data());
    auto *dst = reinterpret_cast<uint8_t *>(packed.data() + 1);
    for (size_t i = 0; i < pairs; ++i)
      dst[i] = static_cast<uint8_t>((kQuantize4[src[2 * i]] << 4) | kQuantize4[src[2 * i + 1]]);
    if (hasOdd)
      dst[pairs] = static_cast<uint8_t>(kQuantize4[src[size.width - 1]] << 4);
  };
  for (uint32_t y = 0; y < size.height; ++y) {
    withRow(y, packRow);
    std::array<uint64_t, 5> scores{};
    const auto *cur = reinterpret_cast<const uint8_t *>(packed.data() + 1);
    const auto *prev = reinterpret_cast<const uint8_t *>(previous.data() + 1);
    auto *c1 = reinterpret_cast<uint8_t *>(filtered[0].data() + 1);
    auto *c2 = reinterpret_cast<uint8_t *>(filtered[1].data() + 1);
    auto *c3 = reinterpret_cast<uint8_t *>(filtered[2].data() + 1);
    auto *c4 = reinterpret_cast<uint8_t *>(filtered[3].data() + 1);
    int left = 0, upperLeft = 0;
    for (size_t x = 0; x < rowBytes; ++x) {
      const int value = cur[x];
      const int above = prev[x];
      const int p = left + above - upperLeft;
      const int a = std::abs(p - left), b = std::abs(p - above), c = std::abs(p - upperLeft);
      const int paeth = a <= b && a <= c ? left : b <= c ? above : upperLeft;
      const uint8_t r0 = static_cast<uint8_t>(value);
      const uint8_t r1 = static_cast<uint8_t>(value - left);
      const uint8_t r2 = static_cast<uint8_t>(value - above);
      const uint8_t r3 = static_cast<uint8_t>(value - ((left + above) >> 1));
      const uint8_t r4 = static_cast<uint8_t>(value - paeth);
      c1[x] = r1;
      c2[x] = r2;
      c3[x] = r3;
      c4[x] = r4;
      scores[0] += unsigned(std::abs(int(static_cast<int8_t>(r0))));
      scores[1] += unsigned(std::abs(int(static_cast<int8_t>(r1))));
      scores[2] += unsigned(std::abs(int(static_cast<int8_t>(r2))));
      scores[3] += unsigned(std::abs(int(static_cast<int8_t>(r3))));
      scores[4] += unsigned(std::abs(int(static_cast<int8_t>(r4))));
      left = value;
      upperLeft = above;
    }
    // First minimum wins, including ties, as Kotlin minBy did.
    const size_t best = size_t(std::min_element(scores.begin(), scores.end()) - scores.begin());
    auto &chosen = best == 0 ? packed : filtered[best - 1];
    z.next_in = reinterpret_cast<Bytef *>(chosen.data());
    z.avail_in = uInt(chosen.size());
    while (z.avail_in) {
      z.next_out = reinterpret_cast<Bytef *>(compressed.data());
      z.avail_out = uInt(compressed.size());
      if (deflate(&z, Z_NO_FLUSH) != Z_OK)
        throw std::runtime_error("PNG zlib compression failed.");
      emit();
    }
    std::swap(packed, previous);
  }
  int status;
  do {
    z.next_out = reinterpret_cast<Bytef *>(compressed.data());
    z.avail_out = uInt(compressed.size());
    status = deflate(&z, Z_FINISH);
    if (status != Z_OK && status != Z_STREAM_END)
      throw std::runtime_error("PNG zlib finalization failed.");
    emit();
  } while (status != Z_STREAM_END);
  if (png)
    chunk(sink, "IEND", {});
}
void fromPixels(const PixelLease &source, const ByteSink &sink, bool png) {
  const auto &view = source.view();
  const auto &l = view.layout();
  grayLayout(l);
  encode(
      l.size,
      [&](uint32_t y, const auto &consume) { consume(view.bytes().subspan(size_t(y) * l.rowStride, l.size.width)); },
      sink, png);
}
void fromRows(Size size, const GrayRowReader &readRow, const ByteSink &sink, bool png) {
  if (!readRow)
    throw std::invalid_argument("PNG requires a row reader.");
  encode(
      size,
      [&](uint32_t y, const auto &consume) {
        const auto lease = readRow(y);
        const auto &view = lease.view();
        const auto &l = view.layout();
        grayLayout(l);
        if (l.size.width != size.width || l.size.height != 1)
          throw std::invalid_argument("PNG row size differs from image width.");
        consume(view.bytes().first(size.width));
      },
      sink, png);
}
} // namespace
void writeGrayscalePng4(const PixelLease &source, const ByteSink &sink) { fromPixels(source, sink, true); }
void writeGrayscalePng4(Size size, const GrayRowReader &row, const ByteSink &sink) { fromRows(size, row, sink, true); }
void writeCompressedGray4(const PixelLease &source, const ByteSink &sink) { fromPixels(source, sink, false); }
void writeCompressedGray4(Size size, const GrayRowReader &row, const ByteSink &sink) {
  fromRows(size, row, sink, false);
}
} // namespace document_scanner
