package com.margelo.nitro.documentscanner.processing

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AccelerationHistoryTest {
  private val ms = 1_000_000L

  @Test fun thePeakIsTheLargestMagnitudeInTheSpan() {
    val history = AccelerationHistory()
    for (t in 0..30) history.add(t * 10 * ms, .1, 0.0, 0.0)
    history.add(305 * ms, 0.0, 3.0, 4.0)
    history.add(400 * ms, .2, 0.0, 0.0)
    assertEquals(5.0, history.peak(100 * ms, 400 * ms)!!, 1e-9)
    assertEquals(.1, history.peak(0, 300 * ms)!!, 1e-9)
  }

  @Test fun aSpanTheSamplesDoNotReachHasNoPeak() {
    val history = AccelerationHistory()
    for (t in 10..20) history.add(t * 10 * ms, .1, 0.0, 0.0)
    assertNull(history.peak(0, 200 * ms))
    assertNull(history.peak(100 * ms, 400 * ms))
    assertNull(AccelerationHistory().peak(0, 100 * ms))
  }

  @Test fun backwardScanMatchesAcrossRingBufferWrapAround() {
    val history = AccelerationHistory(capacity = 8)
    for (t in 1..15) history.add(t * 10 * ms, if (t == 11) 6.0 else 0.5, 0.0, 0.0)
    // Buffer holds t=8..15 (80ms..150ms), wrapped around capacity 8.
    assertEquals(6.0, history.peak(90 * ms, 140 * ms)!!, 1e-9)
    assertEquals(0.5, history.peak(80 * ms, 100 * ms)!!, 1e-9)
    assertEquals(0.5, history.peak(120 * ms, 150 * ms)!!, 1e-9)
    assertNull(history.peak(0, 100 * ms))
  }
}
