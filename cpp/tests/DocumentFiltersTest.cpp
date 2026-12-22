#include <document_scanner/DocumentFilters.hpp>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <iostream>
#include <string>
#include <vector>
#include <stdexcept>

using namespace document_scanner;
namespace {
void check(bool value, const char *message) {
  if (!value)
    throw std::runtime_error(message);
}
template <class F> void rejects(F f) {
  try {
    f();
  } catch (const std::invalid_argument &) {
    return;
  }
  throw std::runtime_error("Invalid filter boundary accepted");
}
OwnedPixels page() {
  constexpr int w = 800, h = 600, stride = w * 4 + 17;
  std::vector<std::byte> bytes(stride * h, std::byte{73});
  for (int y = 0; y < h; ++y)
    for (int x = 0; x < w; ++x) {
      const double light = 255. - 135. * x / (w - 1);
      const bool ink = y >= 100 && y < 200 && x >= 60 && x < 740 && (x - 60) % 12 < 4;
      const bool color = y >= 300 && y < 500 && x >= 100 && x < 300;
      const bool gray = y >= 300 && y < 500 && x >= 520 && x < 720;
      for (int c = 0; c < 3; ++c) {
        const double factor = ink ? .25 : color ? (c == 1 ? 220. : 160.) / 255. : gray ? .6 : 1.;
        bytes[y * stride + x * 4 + c] = std::byte(int(light * factor));
      }
      bytes[y * stride + x * 4 + 3] = std::byte(128 + y % 128);
    }
  return OwnedPixels(std::move(bytes), {PixelFormat::rgba8, {w, h}, stride, 4, {0, 0, w, h}, Orientation::upright});
}
struct Rgb {
  double r, g, b;
};
enum class Role { highlight, saturated, neutral };
struct Patch {
  const char *name;
  Rgb color;
  Role role;
  int x, y;
};
constexpr int kPatch = 130;
// Absolute printed colours, independent of the paper tint, so a neutral input stays neutral on cream paper.
const Patch kPatches[]{
    {"pale-yellow", {255, 245, 215}, Role::highlight, 40, 40},  {"pale-blue", {215, 235, 255}, Role::highlight, 210, 40},
    {"pink", {255, 215, 230}, Role::highlight, 380, 40},       {"gray", {115, 115, 115}, Role::neutral, 550, 40},
    {"dark-blue", {40, 70, 160}, Role::saturated, 720, 40},    {"red", {220, 40, 40}, Role::saturated, 40, 220},
    {"green", {40, 170, 70}, Role::saturated, 210, 220},       {"blue", {40, 70, 200}, Role::saturated, 380, 220},
    {"orange", {225, 120, 60}, Role::saturated, 550, 220},     {"muted-blue", {150, 160, 175}, Role::highlight, 720, 220},
};
enum class Light { uniform, gradient, softShadow, edgeShadow };
// Soft shadow: an ellipse at 55% light whose edge fades over a Gaussian penumbra of about 3% of the page.
// Edge shadow: a crisp-edged block at 55% light running off the right and top of the page.
double lightAt(Light light, int x, int y, int w, int h) {
  if (light == Light::edgeShadow)
    return x >= w * .6 && y < h * .7 ? .55 : 1.;
  if (light == Light::gradient)
    return 1. - .45 * x / (w - 1);
  if (light == Light::softShadow) {
    const double dx = (x - w * .7) / (w * .28), dy = (y - h * .45) / (h * .5);
    const double edge = (std::sqrt(dx * dx + dy * dy) - 1.) * w * .28 / (std::min(w, h) * .03);
    return 1. - .45 * .5 * std::erfc(edge / std::sqrt(2.));
  }
  return 1.;
}
// 900+ x 660 page: two rows of 130 px patches, black text strokes and thin red and blue strokes below them.
// Without patches, [header] adds a saturated yellow band over the top 200 rows and one gray patch below it.
OwnedPixels colorPage(Rgb paper, Light light, int w = 900, bool patches = true, bool header = false) {
  const int h = 660;
  const size_t stride = size_t(w) * 4 + 12;
  std::vector<std::byte> bytes(stride * h, std::byte{0});
  for (int y = 0; y < h; ++y)
    for (int x = 0; x < w; ++x) {
      Rgb c = paper;
      if (patches)
        for (const auto &p : kPatches)
          if (x >= p.x && x < p.x + kPatch && y >= p.y && y < p.y + kPatch)
            c = p.color;
      if (header && y < 200)
        c = {255, 235, 140};
      if (header && y >= 230 && y < 360 && x >= 400 && x < 530)
        c = {115, 115, 115};
      if (y >= 400 && y < 480 && x >= 40 && x < w - 40 && (x - 40) % 12 < 4)
        c = {30, 30, 30};
      if (y >= 520 && y < 600 && x >= 40 && x < w - 40 && (x - 40) % 14 < 3)
        c = (x - 40) / 14 % 2 ? Rgb{40, 70, 200} : Rgb{210, 40, 40};
      const double l = lightAt(light, x, y, w, h);
      const double v[3]{c.r * l, c.g * l, c.b * l};
      for (int ch = 0; ch < 3; ++ch)
        bytes[y * stride + x * 4 + ch] = std::byte(int(std::lround(v[ch])));
      bytes[y * stride + x * 4 + 3] = std::byte{255};
    }
  return OwnedPixels(std::move(bytes), {PixelFormat::rgba8,
                                        {uint32_t(w), uint32_t(h)},
                                        stride,
                                        4,
                                        {0, 0, uint32_t(w), uint32_t(h)},
                                        Orientation::upright});
}
Rgb meanOf(const PixelView &view, int x0, int y0, int x1, int y1) {
  double s[3]{};
  for (int y = y0; y < y1; ++y)
    for (int x = x0; x < x1; ++x) {
      const auto p = view.at(uint32_t(x), uint32_t(y));
      s[0] += p.red, s[1] += p.green, s[2] += p.blue;
    }
  const double n = double(x1 - x0) * (y1 - y0);
  return {s[0] / n, s[1] / n, s[2] / n};
}
// Patch interiors exclude a 10 px border, where sharpening and resampling act on edges.
Rgb interior(const PixelView &view, const Patch &p) {
  return meanOf(view, p.x + 10, p.y + 10, p.x + kPatch - 10, p.y + kPatch - 10);
}
double spread(Rgb c) { return std::max({c.r, c.g, c.b}) - std::min({c.r, c.g, c.b}); }
double luma(Rgb c) { return .299 * c.r + .587 * c.g + .114 * c.b; }
double hue(Rgb c) {
  const double hi = std::max({c.r, c.g, c.b}), d = spread(c);
  if (d <= 0)
    return 0;
  const double h = hi == c.r ? std::fmod((c.g - c.b) / d + 6., 6.) : hi == c.g ? (c.b - c.r) / d + 2. : (c.r - c.g) / d + 4.;
  return h * 60.;
}
double hueDistance(Rgb a, Rgb b) {
  const double d = std::abs(hue(a) - hue(b));
  return std::min(d, 360. - d);
}
// Channel pairs that differ clearly in the input keep their order.
bool keepsOrder(Rgb in, Rgb out) {
  const double i[3]{in.r, in.g, in.b}, o[3]{out.r, out.g, out.b};
  for (int a = 0; a < 3; ++a)
    for (int b = 0; b < 3; ++b)
      if (i[a] - i[b] >= 10 && !(o[a] > o[b]))
        return false;
  return true;
}
std::string describe(Rgb c) {
  char text[48];
  std::snprintf(text, sizeof text, "(%.0f,%.0f,%.0f)", c.r, c.g, c.b);
  return text;
}
struct Failures {
  std::vector<std::string> lines;
  void expect(bool value, const std::string &context, const std::string &what) {
    if (!value)
      lines.push_back(context + ": " + what);
  }
};
const char *comboName(DocumentFilter filter, bool shadow) {
  return filter == DocumentFilter::none ? (shadow ? "none+shadows" : "none") : (shadow ? "enhance+shadows" : "enhance");
}
// Thresholds hold for uniformly lit pages; lit pages check paper evening and hue only.
void colorsArePreserved() {
  Failures failures;
  struct Fixture {
    const char *name;
    Rgb paper;
    Light light;
    int width;
  };
  const Fixture fixtures[]{{"white", {250, 250, 250}, Light::uniform, 900},
                           {"cream", {250, 232, 190}, Light::uniform, 901},
                           {"white-gradient", {250, 250, 250}, Light::gradient, 900},
                           {"cream-gradient", {250, 232, 190}, Light::gradient, 907}};
  for (const auto &fixture : fixtures) {
    auto source = colorPage(fixture.paper, fixture.light, fixture.width);
    const auto lease = source.lease();
    const auto &input = lease.view();
    const bool uniform = fixture.light == Light::uniform;
    for (auto filter : {DocumentFilter::none, DocumentFilter::enhance})
      for (bool shadow : {false, true}) {
        const std::string context = std::string(fixture.name) + " " + comboName(filter, shadow);
        const auto result = filterDocument(lease, filter, shadow);
        const auto output = result.lease();
        const auto &view = output.view();
        if (filter == DocumentFilter::none && !shadow) {
          bool exact = true;
          for (uint32_t y = 0; y < input.layout().size.height; ++y)
            for (uint32_t x = 0; x < input.layout().size.width; ++x) {
              const auto a = input.at(x, y), b = view.at(x, y);
              exact = exact && a.red == b.red && a.green == b.green && a.blue == b.blue;
            }
          failures.expect(exact, context, "changed colour");
          continue;
        }
        std::cout << context << ':';
        for (const auto &p : kPatches) {
          const Rgb before = interior(input, p), after = interior(view, p);
          std::cout << ' ' << p.name << describe(before) << "->" << describe(after);
          const std::string where = context + " " + p.name + " " + describe(before) + "->" + describe(after);
          if (p.role == Role::saturated || (p.role == Role::highlight && spread(before) >= 40))
            failures.expect(hueDistance(before, after) <= 10, where, "hue moved over 10 degrees");
          if (p.role == Role::neutral) {
            failures.expect(spread(after) <= 8, where, "neutral gained a cast");
            failures.expect(luma(after) < luma(interior(view, kPatches[0])) - 40, where, "gray not distinct from highlights");
          }
          if (!uniform)
            continue;
          if (p.role == Role::neutral)
            failures.expect(luma(after) >= 60 && luma(after) <= 180, where, "gray left 60..180");
          if (p.role == Role::highlight) {
            failures.expect(spread(after) >= .5 * spread(before), where, "pastel lost over half its spread");
            failures.expect(keepsOrder(before, after), where, "pastel channel order changed");
          }
          if (filter == DocumentFilter::none) {
            const double change =
                (std::abs(after.r - before.r) + std::abs(after.g - before.g) + std::abs(after.b - before.b)) / 3;
            failures.expect(change <= 10, where, "shadow removal changed a lit block by over 10");
          }
        }
        std::cout << '\n';
        if (filter == DocumentFilter::enhance) {
          const Rgb before = meanOf(input, 40, 620, fixture.width - 40, 650), after = meanOf(view, 40, 620, fixture.width - 40, 650);
          const std::string where = context + " paper " + describe(before) + "->" + describe(after);
          if (fixture.paper.b == fixture.paper.r)
            failures.expect(std::min({after.r, after.g, after.b}) >= 240 && spread(after) <= 8, where,
                            "white paper not clean and neutral");
          else
            failures.expect(keepsOrder(before, after) && luma(after) >= luma(before), where,
                            "cream paper darkened or lost its warmth");
        }
        if (uniform && filter == DocumentFilter::none) {
          const Rgb before = meanOf(input, 40, 620, fixture.width - 40, 650), after = meanOf(view, 40, 620, fixture.width - 40, 650);
          failures.expect(std::abs(luma(after) - luma(before)) <= 10, context + " paper " + describe(after),
                          "shadow removal changed lit paper by over 10");
        }
        if (!uniform && filter == DocumentFilter::none) {
          const auto paperDifference = [&](const PixelView &v) {
            return luma(meanOf(v, 10, 615, 40, 655)) - luma(meanOf(v, fixture.width - 40, 615, fixture.width - 10, 655));
          };
          const double before = paperDifference(input), after = paperDifference(view);
          std::cout << context << " paper difference " << before << " -> " << after << '\n';
          failures.expect(std::abs(after) <= .5 * before, context, "gradient paper difference not halved");
        }
      }
  }
  // A large saturated header is not taken for a paper tint: paper stays white and gray stays neutral.
  {
    auto source = colorPage({250, 250, 250}, Light::uniform, 900, false, true);
    const auto lease = source.lease();
    for (bool shadow : {false, true}) {
      const std::string context = std::string("header ") + comboName(DocumentFilter::enhance, shadow);
      const auto result = filterDocument(lease, DocumentFilter::enhance, shadow);
      const auto output = result.lease();
      const Rgb paper = meanOf(output.view(), 40, 620, 860, 650), gray = meanOf(output.view(), 410, 240, 520, 350);
      const Rgb header = meanOf(output.view(), 40, 20, 860, 180);
      std::cout << context << " paper " << describe(paper) << " gray " << describe(gray) << " header " << describe(header)
                << '\n';
      failures.expect(std::min({paper.r, paper.g, paper.b}) >= 240 && spread(paper) <= 8, context, "paper tinted");
      failures.expect(spread(gray) <= 8, context, "gray tinted");
      failures.expect(hueDistance({255, 235, 140}, header) <= 10 && spread(header) >= 57, context, "header colour lost");
    }
  }
  // Green and magenta stock can have nearly equal red and blue. Neither ordering implies blue lighting.
  for (const Rgb paper : {Rgb{200, 250, 200}, Rgb{201, 250, 200}, Rgb{250, 190, 250}, Rgb{250, 190, 249}}) {
    auto source = colorPage(paper, Light::uniform);
    for (bool shadow : {false, true}) {
      const auto result = filterDocument(source.lease(), DocumentFilter::enhance, shadow);
      const auto output = result.lease();
      const Rgb stock = meanOf(output.view(), 40, 620, 860, 650);
      const Rgb gray = meanOf(output.view(), 560, 50, 670, 160);
      const std::string context = describe(paper) + " " + comboName(DocumentFilter::enhance, shadow);
      failures.expect(keepsOrder(paper, stock) && spread(stock) >= .5 * spread(paper), context, "paper tint lost");
      failures.expect(spread(gray) <= 8, context, "neutral patch tinted " + describe(gray));
    }
  }
  // A camera cast on white paper is removed: strong when cool, since blue paper is rare, mild when warm.
  for (const Rgb paper : {Rgb{196, 214, 250}, Rgb{250, 240, 226}}) {
    auto source = colorPage(paper, Light::uniform, 900, false);
    const auto lease = source.lease();
    const auto result = filterDocument(lease, DocumentFilter::enhance, false);
    const auto output = result.lease();
    const Rgb after = meanOf(output.view(), 40, 620, 860, 650);
    const std::string context = "cast " + describe(paper) + " -> " + describe(after);
    std::cout << context << '\n';
    failures.expect(std::min({after.r, after.g, after.b}) >= 240 && spread(after) <= 8, context, "cast not removed");
  }
  // A soft-edged shadow is evened; text and the paper outside it stay put.
  {
    auto source = colorPage({250, 250, 250}, Light::softShadow, 900, false);
    const auto lease = source.lease();
    const auto result = filterDocument(lease, DocumentFilter::none, true);
    const auto output = result.lease();
    const auto difference = [&](const PixelView &v) {
      return luma(meanOf(v, 20, 300, 60, 360)) - luma(meanOf(v, 640, 270, 700, 330));
    };
    const double before = difference(lease.view()), after = difference(output.view());
    std::cout << "soft shadow paper difference " << before << " -> " << after << '\n';
    failures.expect(std::abs(after) <= .5 * before, "soft shadow", "shadowed paper difference not halved");
    failures.expect(luma(meanOf(output.view(), 20, 300, 60, 360)) >= 240, "soft shadow", "lit paper changed");
    failures.expect(luma(meanOf(output.view(), 641, 410, 643, 470)) < 100, "soft shadow", "text inside shadow lost");
  }
  // An uncropped sheet on a dim neutral floor: its soft shadow is lifted although it runs into the floor, and the
  // floor is not taken for shaded paper.
  {
    constexpr int w = 900, h = 660;
    std::vector<std::byte> bytes(size_t(w) * h * 4);
    for (int y = 0; y < h; ++y)
      for (int x = 0; x < w; ++x) {
        const bool sheet = x >= 200 && x < 700 && y >= 60 && y < 600;
        const double shade = 1. - .45 * .5 * std::erfc((420. - y) / (20. * std::sqrt(2.)));
        const double value = sheet ? 240. * shade : 100.;
        for (int c = 0; c < 4; ++c)
          bytes[(size_t(y) * w + x) * 4 + c] = std::byte(c == 3 ? 255 : int(value));
      }
    OwnedPixels source(std::move(bytes), {PixelFormat::rgba8, {w, h}, size_t(w) * 4, 4, {0, 0, w, h}, Orientation::upright});
    const auto lifted = filterDocument(source.lease(), DocumentFilter::none, true);
    const auto enhanced = filterDocument(source.lease(), DocumentFilter::enhance, false);
    const auto liftedLease = lifted.lease(), enhancedLease = enhanced.lease();
    const double shaded = luma(meanOf(liftedLease.view(), 300, 500, 600, 580));
    const double paper = luma(meanOf(enhancedLease.view(), 300, 500, 600, 580));
    const double floor = luma(meanOf(liftedLease.view(), 20, 20, 160, 640));
    const double enhancedFloor = luma(meanOf(enhancedLease.view(), 20, 20, 160, 640));
    std::cout << "uncropped sheet shade " << shaded << " enhanced " << paper << " floor " << floor << " enhanced floor "
              << enhancedFloor << '\n';
    failures.expect(shaded >= 200, "uncropped sheet", "shadow kept, " + std::to_string(shaded));
    failures.expect(paper >= 240, "uncropped sheet", "shaded paper not white, " + std::to_string(paper));
    failures.expect(floor <= 130 && enhancedFloor <= 160, "uncropped sheet", "floor lifted as paper");
  }
  // A thick printed rule across a soft shadow does not stop the paper beyond it from being lifted.
  for (int rule : {12, 24, 40, 80}) {
    constexpr int w = 900, h = 660;
    std::vector<std::byte> bytes(size_t(w) * h * 4);
    for (int y = 0; y < h; ++y)
      for (int x = 0; x < w; ++x) {
        const double shade = 1. - .45 * .5 * std::erfc((300. - y) / (20. * std::sqrt(2.)));
        const double value = (y >= 420 && y < 420 + rule ? 48. : 240.) * shade;
        for (int c = 0; c < 4; ++c)
          bytes[(size_t(y) * w + x) * 4 + c] = std::byte(c == 3 ? 255 : int(value));
      }
    OwnedPixels source(std::move(bytes), {PixelFormat::rgba8, {w, h}, size_t(w) * 4, 4, {0, 0, w, h}, Orientation::upright});
    const auto result = filterDocument(source.lease(), DocumentFilter::none, true);
    const auto output = result.lease();
    const double beyond = luma(meanOf(output.view(), 50, 560, 850, 640));
    failures.expect(beyond >= 230, "rule " + std::to_string(rule), "shadow beyond it kept, " + std::to_string(beyond));
  }
  // A cropped gray panel and a hard shadow have the same crisp boundary. Preserve the panel.
  {
    auto source = colorPage({250, 250, 250}, Light::edgeShadow, 900, false);
    const auto lease = source.lease();
    const auto panel = [](const PixelView &v) { return luma(meanOf(v, 700, 250, 760, 330)); };
    const double before = panel(lease.view());
    for (auto filter : {DocumentFilter::none, DocumentFilter::enhance})
      for (bool shadow : {false, true}) {
        const auto result = filterDocument(lease, filter, shadow);
        const auto output = result.lease();
        const double after = panel(output.view());
        failures.expect(filter == DocumentFilter::none ? std::abs(after - before) <= 10 : after >= 60 && after <= 180,
                        comboName(filter, shadow), "cropped gray panel changed to " + std::to_string(after));
      }
  }
  // Interleaved targets for widths off the 16-pixel vector width match in either channel order.
  for (int width : {901, 907}) {
    auto source = colorPage({250, 232, 190}, Light::uniform, width);
    const auto lease = source.lease();
    for (bool shadow : {false, true}) {
      const auto rgb = filterDocument(lease, DocumentFilter::enhance, shadow);
      const auto rgbLease = rgb.lease();
      std::vector<std::byte> bgr(size_t(width) * 3 * 660);
      filterDocument(lease, DocumentFilter::enhance, shadow, PixelFormat::bgr8,
                     [&](PixelFormat, Size) { return PixelTarget{bgr, size_t(width) * 3}; });
      bool same = true;
      for (uint32_t y = 0; y < 660; ++y)
        for (uint32_t x = 0; x < uint32_t(width); ++x) {
          const auto a = rgbLease.view().at(x, y);
          const auto *b = &bgr[(size_t(y) * width + x) * 3];
          same = same && a.blue == std::to_integer<uint8_t>(b[0]) && a.green == std::to_integer<uint8_t>(b[1]) &&
                 a.red == std::to_integer<uint8_t>(b[2]);
        }
      failures.expect(same, "width " + std::to_string(width), "RGB and BGR enhance differ beyond channel order");
    }
  }
  if (!failures.lines.empty()) {
    for (const auto &line : failures.lines)
      std::cerr << "FAIL " << line << '\n';
    throw std::runtime_error(std::to_string(failures.lines.size()) + " colour preservation checks failed");
  }
}
bool equal(const PixelLease &a, const PixelLease &b) {
  const auto x = a.view().bytes(), y = b.view().bytes();
  return x.size() == y.size() && std::equal(x.begin(), x.end(), y.begin());
}
void filtersAndOwnership() {
  auto source = page();
  const auto lease = source.lease();
  const auto original = std::vector<std::byte>(lease.view().bytes().begin(), lease.view().bytes().end());
  for (auto filter :
       {DocumentFilter::none, DocumentFilter::enhance, DocumentFilter::grayscale, DocumentFilter::blackWhite}) {
    for (bool shadow : {false, true}) {
      const auto result = filterDocument(lease, filter, shadow);
      const auto pixels = result.lease();
      const auto &view = pixels.view();
      check(view.layout().size.width == 800 && view.layout().size.height == 600, "Filter resized source");
      check(view.layout().format == ((filter == DocumentFilter::none || filter == DocumentFilter::enhance)
                                         ? PixelFormat::rgb8
                                         : PixelFormat::gray8),
            "Wrong output format");
      if (filter == DocumentFilter::none && !shadow) {
        for (uint32_t y = 0; y < 600; y += 17)
          for (uint32_t x = 0; x < 800; x += 13) {
            const auto a = lease.view().at(x, y), b = view.at(x, y);
            check(a.red == b.red && a.green == b.green && a.blue == b.blue, "None altered color");
          }
      }
      if (filter != DocumentFilter::none) {
        check(view.at(40, 50).red >= 240 && view.at(760, 50).red >= 240, "Paper not evened");
        check(view.at(61, 150).red < 100, "Ink lost");
        if (!shadow)
          check(view.at(600, 400).red > 20 && view.at(600, 400).red < 230, "Broad gray lost");
        if (filter == DocumentFilter::enhance) {
          const auto c = view.at(200, 400);
          check(c.green > c.red + 15 && c.green > c.blue + 15, "Pastel color lost");
        }
        if (filter == DocumentFilter::blackWhite) {
          bool intermediate = false;
          for (auto b : view.bytes()) {
            const auto v = std::to_integer<unsigned>(b);
            if (v > 0 && v < 255)
              intermediate = true;
          }
          check(intermediate, "BlackWhite became binary");
        }
      }
      if (shadow) {
        const auto corrected = removeDocumentShadows(lease);
        const auto correctedLease = corrected.lease();
        const auto separate = filterDocument(correctedLease, filter);
        const auto separateLease = separate.lease();
        int worst = 0;
        const auto a = pixels.view().bytes(), b = separateLease.view().bytes();
        check(a.size() == b.size(), "Combined stage size differs");
        for (size_t i = 0; i < a.size(); ++i)
          worst =
              std::max(worst, std::abs(int(std::to_integer<unsigned>(a[i])) - int(std::to_integer<unsigned>(b[i]))));
        std::cout << "Combined/separate filter " << int(filter) << " max difference " << worst << '\n';
        check(worst <= 1, "Shadow/filter ordering differs by more than one intensity level");
      }
    }
  }
  check(std::equal(original.begin(), original.end(), lease.view().bytes().begin()), "Borrowed source modified");
  const auto corrected = removeDocumentShadows(lease);
  const auto correctedLease = corrected.lease();
  for (uint32_t y = 0; y < 600; ++y)
    for (uint32_t x = 0; x < 800; x += 19)
      check(correctedLease.view().at(x, y).alpha == lease.view().at(x, y).alpha, "Shadow changed alpha");
  // Publication survives both source handle and result destruction.
  const auto surviving = [&] {
    auto temporary = page();
    auto l = temporary.lease();
    return filterDocument(l, DocumentFilter::none).lease();
  }();
  check(surviving.view().at(0, 0).red == 255, "Result ownership escaped");
}
void sharpnessIsRepeatableAcrossOwnedOutputs() {
  auto source = page();
  const auto input = source.lease();
  for (auto filter : {DocumentFilter::enhance, DocumentFilter::grayscale, DocumentFilter::blackWhite}) {
    const auto baseline = filterDocument(input, filter, true);
    const auto expected = baseline.lease();
    // Retain the previous output while allocating the next. The old depth-changing
    // alias read replacement storage, making sharpness depend on allocation reuse.
    std::vector<OwnedPixels> previous;
    previous.push_back(filterDocument(input, filter, true));
    for (int run = 0; run < 6; ++run) {
      auto result = filterDocument(input, filter, true);
      const auto actual = result.lease();
      const auto a = expected.view().bytes(), b = actual.view().bytes();
      check(a.size() == b.size(), "Repeated filter dimensions changed");
      for (size_t i = 0; i < a.size(); ++i)
        check(std::abs(int(std::to_integer<unsigned>(a[i])) - int(std::to_integer<unsigned>(b[i]))) <= 1,
              "Sharpness depends on intermediate allocation reuse");
      previous.push_back(std::move(result));
    }
  }
}
void boundaries() {
  auto source = page();
  const auto lease = source.lease();
  rejects([&] { filterDocument(lease, static_cast<DocumentFilter>(99)); });
  auto owner = std::make_shared<std::vector<std::byte>>(16 * 16 * 4, std::byte{180});
  const PixelLease rotated(owner, *owner, {PixelFormat::rgba8, {16, 16}, 64, 4, {0, 0, 16, 16}, Orientation::rotate90});
  rejects([&] { filterDocument(rotated, DocumentFilter::none); });
  const PixelLease cropped(owner, *owner, {PixelFormat::rgba8, {16, 16}, 64, 4, {1, 0, 15, 16}, Orientation::upright});
  rejects([&] { removeDocumentShadows(cropped); });
  for (int side : {1, 96}) {
    std::vector<std::byte> bytes(size_t(side) * side * 4);
    for (size_t i = 0; i < bytes.size(); i += 4) {
      bytes[i] = std::byte{170};
      bytes[i + 1] = std::byte{180};
      bytes[i + 2] = std::byte{190};
      bytes[i + 3] = std::byte{81};
    }
    OwnedPixels uniform(std::move(bytes), {PixelFormat::rgba8,
                                           {uint32_t(side), uint32_t(side)},
                                           size_t(side) * 4,
                                           4,
                                           {0, 0, uint32_t(side), uint32_t(side)},
                                           Orientation::upright});
    const auto input = uniform.lease();
    const auto corrected = removeDocumentShadows(input);
    const auto output = corrected.lease();
    check(equal(input, output), "Empty page shadow changed");
  }
}
// Caller targets: padded rows, requested channel order, and in-place shadow correction
// match the owned results byte for byte; padding bytes are left untouched.
void callerTargets() {
  auto source = page();
  const auto lease = source.lease();
  constexpr size_t padding = 9;
  for (auto filter :
       {DocumentFilter::none, DocumentFilter::enhance, DocumentFilter::grayscale, DocumentFilter::blackWhite}) {
    const auto expected = filterDocument(lease, filter, true);
    const auto reference = expected.lease();
    const auto &layout = reference.view().layout();
    std::vector<std::byte> bytes;
    size_t stride = 0;
    PixelFormat written = PixelFormat::rgba8;
    filterDocument(lease, filter, true, PixelFormat::bgr8, [&](PixelFormat format, Size size) {
      check(bytes.empty(), "Filter allocated twice");
      written = format;
      stride = size.width * bytesPerPixel(format) + padding;
      bytes.assign(stride * size.height, std::byte{7});
      return PixelTarget{bytes, stride};
    });
    check(written == (layout.format == PixelFormat::rgb8 ? PixelFormat::bgr8 : PixelFormat::gray8),
          "Wrong caller target format");
    const PixelView view(bytes, {written, layout.size, stride, bytesPerPixel(written),
                                 {0, 0, layout.size.width, layout.size.height}, Orientation::upright});
    for (uint32_t y = 0; y < layout.size.height; ++y) {
      check(bytes[y * stride + stride - 1] == std::byte{7}, "Filter wrote row padding");
      for (uint32_t x = 0; x < layout.size.width; ++x) {
        const auto a = reference.view().at(x, y), b = view.at(x, y);
        check(a.red == b.red && a.green == b.green && a.blue == b.blue, "Caller target differs from owned result");
      }
    }
  }
  std::vector<std::byte> copy(lease.view().bytes().begin(), lease.view().bytes().end());
  const auto &layout = lease.view().layout();
  const PixelLease shared(std::make_shared<int>(), copy, layout);
  removeDocumentShadows(shared, [&](PixelFormat, Size) { return PixelTarget{copy, layout.rowStride}; });
  const auto corrected = removeDocumentShadows(lease);
  const auto expected = corrected.lease();
  for (uint32_t y = 0; y < layout.size.height; ++y)
    for (uint32_t x = 0; x < layout.size.width; x += 7) {
      const auto a = expected.view().at(x, y), b = shared.view().at(x, y);
      check(a.red == b.red && a.green == b.green && a.blue == b.blue && a.alpha == b.alpha,
            "In-place shadows differ");
    }
  rejects([&] {
    filterDocument(lease, DocumentFilter::none, false, PixelFormat::rgba8,
                   [](PixelFormat, Size) -> PixelTarget { throw std::logic_error("Allocated rejected format"); });
  });
  rejects([&] {
    std::vector<std::byte> small(16);
    filterDocument(lease, DocumentFilter::grayscale, false, PixelFormat::rgb8,
                   [&](PixelFormat, Size size) { return PixelTarget{small, size.width}; });
  });
  // In-place removeDocumentShadows followed by filterDocument(..., false) matches filterDocument(..., true)
  // without mutating the original source PixelLease.
  const auto originalBytes = std::vector<std::byte>(lease.view().bytes().begin(), lease.view().bytes().end());
  for (auto filter : {DocumentFilter::enhance, DocumentFilter::grayscale, DocumentFilter::blackWhite}) {
    const auto combined = filterDocument(lease, filter, true);
    const auto combinedLease = combined.lease();
    std::vector<std::byte> working(originalBytes.begin(), originalBytes.end());
    const PixelLease workLease(std::make_shared<int>(), working, layout);
    removeDocumentShadows(workLease, [&](PixelFormat, Size) { return PixelTarget{working, layout.rowStride}; });
    const auto twoStep = filterDocument(workLease, filter, false);
    const auto twoStepLease = twoStep.lease();
    const auto a = combinedLease.view().bytes(), b = twoStepLease.view().bytes();
    check(a.size() == b.size(), "Two-step in-place shadow/filter size differs");
    for (size_t i = 0; i < a.size(); ++i)
      check(std::abs(int(std::to_integer<unsigned>(a[i])) - int(std::to_integer<unsigned>(b[i]))) <= 1,
            "Two-step in-place shadow/filter differs by more than one level");
  }
  check(std::equal(originalBytes.begin(), originalBytes.end(), lease.view().bytes().begin()),
        "filterDocument(..., true) mutated input PixelLease");
}
} // namespace
int main() {
  try {
    filtersAndOwnership();
    sharpnessIsRepeatableAcrossOwnedOutputs();
    boundaries();
    callerTargets();
    colorsArePreserved();
    std::cout << "Document filter contracts passed\n";
  } catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
  }
}
