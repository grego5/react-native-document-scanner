#include "document_scanner/LiveGuide.hpp"
#include <iostream>
#include <stdexcept>
#include <limits>
using namespace document_scanner;
using namespace document_scanner::guide;
void check(bool v) {
  if (!v)
    throw std::runtime_error("Live guide contract failed");
}
Corners rect(double l, double t, double r, double b) { return {Point{l, t}, Point{r, t}, Point{r, b}, Point{l, b}}; }
Input frame(std::optional<Corners> q, int64_t ms) { return {q, 1000, 1000, ms * 1000000, ms * 1000000}; }
Input still(std::optional<Corners> q, int64_t ms) { return {q, 1000, 1000, ms * 1000000, ms * 1000000, false}; }
bool same(const std::optional<Corners> &a, const Corners &b) {
  for (size_t i = 0; a && i < 4; ++i)
    if ((*a)[i].x != b[i].x || (*a)[i].y != b[i].y)
      return false;
  return a.has_value();
}
Corners quad(Point tl, Point tr, Point br, Point bl) { return {tl, tr, br, bl}; }
std::optional<Decision> verdict(const Corners &q, int width = 1000, int height = 1000) {
  Stabilizer s;
  auto out = s.update({q, width, height, 0, 0});
  return out.status == Status::tracking ? std::nullopt : std::optional{out.decision};
}
void boundsContracts() {
  // Steep symmetric trapezoid and a receipt stay accepted.
  check(!verdict(quad({.3, .2}, {.7, .2}, {.85, .8}, {.15, .8})));
  check(!verdict(rect(.35, .05, .65, .95)));
  // A moderate single-corner jump passes the bounds; one-frame jump resistance handles it.
  check(!verdict(quad({.2, .2}, {.8, .2}, {.8, .8}, {.02, .98})));
  check(verdict(quad({.2, .2}, {.8, .2}, {.9, .8}, {.45, .6})) == Decision::notRectangle);
  check(verdict(quad({.2, .2}, {.8, .2}, {.8, .3}, {.1, .9})) == Decision::tooTilted);
  check(verdict(rect(.45, .05, .6, .95)) == Decision::notRectangle);
  // A pixel square on a landscape frame is non-square in normalized space; bounds use pixels.
  check(!verdict(rect(.3, .1, .3 + .8 * 1080 / 1920, .9), 1920, 1080));
  check(verdict(rect(.3, .1, .3 + .8 * 1080 / 1920 / 4.5, .9), 1920, 1080) == Decision::notRectangle);
  Stabilizer s;
  s.update(frame(rect(.2, .2, .8, .8), 0));
  check(!s.retain(frame(quad({.2, .2}, {.8, .2}, {.9, .8}, {.45, .6}), 33)));
}
void jumpContracts() {
  const auto page = rect(.2, .2, .8, .8);
  // TL moves about 0.1 of the diagonal (0.85 px-normalized); the quad gets less rectangular.
  const auto jump = quad({.14, .14}, {.8, .2}, {.8, .8}, {.2, .8});
  const auto step = [](Stabilizer &s, int64_t ms, const Corners &q) { return s.update(still(q, ms)); };
  Stabilizer s;
  auto base = step(s, 0, page);
  auto held = step(s, 33, jump);
  check(held.decision == Decision::challenging && held.status == Status::held && same(held.accepted, page) &&
        held.deadlineNs == base.deadlineNs && held.acceptanceId == base.acceptanceId && held.chainLength == 0);
  check(step(s, 66, jump).decision == Decision::replaced);
  // Returning to the original quad clears the challenge; a later identical jump challenges again.
  check(step(s, 100, page).decision == Decision::replaced);
  check(step(s, 133, jump).decision == Decision::challenging);
  check(step(s, 166, page).decision == Decision::replaced);
  check(step(s, 200, jump).decision == Decision::challenging);
  // A challenge older than the hold, carried by flow, is ignored.
  check(s.retain(still(page, 450)).has_value());
  check(s.retain(still(page, 700)).has_value());
  check(step(s, 733, jump).decision == Decision::challenging);
  // Motion, unknown motion and two moved corners never resist.
  Stabilizer m;
  m.update(still(page, 0));
  check(m.update({jump, 1000, 1000, 33000000, 33000000, true}).decision == Decision::replaced);
  m.update(still(page, 66));
  check(m.update(frame(jump, 100)).decision == Decision::replaced);
  m.update(still(page, 133));
  check(m.update(still(quad({.14, .14}, {.86, .14}, {.8, .8}, {.2, .8}), 166)).decision == Decision::replaced);
  // A candidate at least 5 degrees more rectangular is accepted at once (bad-lock recovery).
  const auto deskCorner = quad({.1, .05}, {.8, .2}, {.8, .8}, {.2, .8});
  Stabilizer r;
  r.update(still(deskCorner, 0));
  check(r.update(still(page, 33)).decision == Decision::replaced);
  check(jumpMotion(std::nullopt, 0, 320));
  check(jumpMotion(1, 1, 320));
  check(!jumpMotion(3.2, 0, 320));
  check(jumpMotion(3.21, 0, 320));
}
int main() {
  const auto page = rect(.2, .2, .8, .8);
  Stabilizer s;
  auto first = s.update(frame(page, 0));
  check(first.status == Status::tracking && first.acceptanceId == 1 && first.chainLength == 1);
  check(s.update(frame(page, 0)).decision == Decision::duplicateTimestamp);
  const Corners perspective{Point{.3, .2}, Point{.7, .2}, Point{.85, .8}, Point{.15, .8}};
  check(s.update(frame(perspective, 33)).decision == Decision::replaced);
  auto expired = s.update(frame(page, 470));
  check(expired.expired && expired.status == Status::tracking);
  check(s.update(frame(rect(-.1, .2, .8, .8), 500)).decision == Decision::invalid);
  check(s.update(frame(rect(.2, .2, .21, .21), 533)).decision == Decision::tooSmall);
  check(!s.update(frame(std::nullopt, 566)).accepted);
  s.update(frame(page, 600));
  check(s.retain(frame(page, 633)).has_value());
  check(s.update(frame(std::nullopt, 633)).accepted.has_value());
  check(!s.update(frame(std::nullopt, 666)).accepted);
  check(!s.retain(frame(page, 700)));
  s.update(frame(page, 733));
  check(!s.retain(frame(page, 1133)));
  const auto old = s.update(frame(page, 1200)).acceptanceId;
  s.configure({.03, 200000000});
  auto fresh = s.update(frame(page, 1233));
  check(fresh.acceptanceId > old && fresh.deadlineNs == 1433000000);
  check(s.update(frame(page, 50)).decision == Decision::timestampBackward);
  const auto id = s.update(frame(page, 83)).acceptanceId;
  s.reset();
  check(s.update(frame(page, 100)).acceptanceId > id);
  // Replays mirror detector resets for generation/geometry changes and tracked heartbeats.
  Stabilizer replay;
  for (auto ms : {0, 33, 66})
    check(replay.update(frame(page, ms)).status == Status::tracking);
  for (auto ms : {300, 600, 900})
    check(replay.retain(frame(page, ms)).has_value());
  check(replay.update(frame(page, 1066)).decision == Decision::replaced);
  replay.reset();
  check(replay.update(frame(page, 1100)).acceptanceId == 8);
  check(!replay.update(frame(std::nullopt, 1133)).accepted);
  // Nonfinite/crossed candidates and missing tracks cannot retain a guide.
  replay.update(frame(page, 1200));
  check(!replay.retain(frame(rect(-.1, .2, .8, .8), 1233)));
  check(!replay.retain(frame(std::nullopt, 1233)));
  const double nan = std::numeric_limits<double>::quiet_NaN();
  check(replay.update(frame(rect(nan, .2, .8, .8), 1233)).decision == Decision::invalid);
  check(scoreRejected(.9, .95));
  check(!scoreRejected(.95, .95));
  check(!scoreRejected(std::nullopt, .95));
  check(!scoreRejected(.1, 0));
  check(keepScorePause(true, std::nullopt, 320));
  check(keepScorePause(true, 3.2, 320));
  check(!keepScorePause(true, 3.21, 320));
  check(!keepScorePause(false, std::nullopt, 320));
  std::cout << "Live guide/replay contracts passed\n";
}
