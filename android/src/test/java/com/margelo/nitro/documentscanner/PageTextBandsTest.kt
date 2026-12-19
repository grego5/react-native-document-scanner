package com.margelo.nitro.documentscanner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PageTextBandsTest {
  @Test
  fun defersBottomEdgeLineAndStartsNextBandAboveIt() {
    val planner = PageTextBandPlanner(pageHeight = 2000)
    val spans = listOf(
      BandLineSpan(20f, 300f, 40f, 70f),
      BandLineSpan(20f, 300f, 100f, 130f),
      BandLineSpan(20f, 300f, 420f, 448f), // touches bandBottom = 450
    )
    val step = planner.step(bandTop = 0, bandBottom = 450, spans = spans)
    assertFalse(step.done)
    assertEquals(listOf(0, 1), step.keptIndices)
    // Median 30px -> overlap 36px -> edge 414, above the deferred line's top.
    assertEquals(412, step.nextTop)
  }

  @Test
  fun overlapsAboutOneLineSoAMissedCutLineIsReadWhole() {
    val planner = PageTextBandPlanner(pageHeight = 2000)
    val spans = listOf(
      BandLineSpan(20f, 300f, 40f, 70f),
      BandLineSpan(20f, 300f, 300f, 330f),
    )
    val step = planner.step(bandTop = 0, bandBottom = 450, spans = spans)
    assertFalse(step.done)
    assertEquals(listOf(0, 1), step.keptIndices)
    assertEquals(412, step.nextTop)
  }

  @Test
  fun multiColumnDefersStraddlingLinesAndDropsCutReReads() {
    val planner = PageTextBandPlanner(pageHeight = 2000)
    val spans = listOf(
      BandLineSpan(20f, 200f, 330f, 365f),  // A, complete
      BandLineSpan(20f, 200f, 380f, 415f),  // A, complete but reaching into the edge zone
      BandLineSpan(240f, 460f, 350f, 388f), // B, complete
      BandLineSpan(240f, 460f, 410f, 449f), // B, touching bandBottom = 450
    )
    val step1 = planner.step(bandTop = 0, bandBottom = 450, spans = spans)
    assertEquals(listOf(0, 2), step1.keptIndices)
    // Starts above A's deferred line, so it is read whole next.
    assertEquals(378, step1.nextTop)

    val band2 = listOf(
      BandLineSpan(240f, 460f, 378f, 388f), // B 350..388 cut at the band's top
      BandLineSpan(20f, 200f, 380f, 415f),
      BandLineSpan(240f, 460f, 410f, 449f),
    )
    val step2 = planner.step(bandTop = step1.nextTop, bandBottom = 2000, spans = band2)
    assertTrue(step2.done)
    assertEquals(listOf(1, 2), step2.keptIndices)
  }

  @Test
  fun emptyBandKeepsSmallOverlapAndAdvances() {
    val planner = PageTextBandPlanner(pageHeight = 2000)
    val step = planner.step(bandTop = 0, bandBottom = 440, spans = emptyList())
    assertFalse(step.done)
    assertTrue(step.keptIndices.isEmpty())
    assertTrue(step.nextTop in 350..432)
  }

  @Test
  fun adaptiveBandHeightUsesMedianSoOneGiantHeadingDoesNotSkewIt() {
    val planner = PageTextBandPlanner(pageHeight = 3000)
    val spans = listOf(
      BandLineSpan(20f, 500f, 20f, 140f),  // 120px heading
      BandLineSpan(20f, 500f, 160f, 196f), // 36px body
      BandLineSpan(20f, 500f, 210f, 246f), // 36px body
      BandLineSpan(20f, 500f, 260f, 296f), // 36px body
      BandLineSpan(20f, 500f, 310f, 346f), // 36px body
    )
    val step = planner.step(bandTop = 0, bandBottom = 660, spans = spans)
    // Median is 36px -> 15 * 36 = 540px (within [15%, 35%] of 3000 = [450, 1050]).
    assertEquals(540, step.nextHeight)
  }

  @Test
  fun alwaysAdvancesWhenEdgeTouchingLineCoversWholeBand() {
    val planner = PageTextBandPlanner(pageHeight = 2000)
    val spans = listOf(BandLineSpan(20f, 300f, 0f, 449f))
    val step = planner.step(bandTop = 0, bandBottom = 450, spans = spans)
    assertTrue(step.nextTop >= 100)
  }

  @Test
  fun finalBandPullsTopUpToKeepMinimumBandHeight() {
    val planner = PageTextBandPlanner(pageHeight = 2000)
    val spans = listOf(
      BandLineSpan(20f, 300f, 1600f, 1630f),
      BandLineSpan(20f, 300f, 1960f, 1988f), // touches bandBottom = 1990
    )
    val step = planner.step(bandTop = 1500, bandBottom = 1990, spans = spans)
    assertFalse(step.done)
    // Remaining 46px would be too short; top pulls up to 2000 - 256 = 1744.
    assertEquals(1744, step.nextTop)
  }
}
