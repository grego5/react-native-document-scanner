package com.margelo.nitro.documentscanner

import com.margelo.nitro.documentscanner.processing.EdgeWidth
import com.margelo.nitro.documentscanner.processing.regionEdgeWidth
import com.margelo.nitro.documentscanner.processing.sampledArgbEdgeWidth
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer

/** Photo edge widths recorded on the SM-G998U at 4000×3000. */
class PhotoSharpnessTest {
  @Test fun densePrintFlagsSoftOnlyPastTheLimit() {
    assertFalse(photoSoft(EdgeWidth(1.67, 1.73, 1.62, 8737)))
    assertFalse(photoSoft(EdgeWidth(2.09, 2.20, 1.95, 6907)))
    assertTrue(photoSoft(EdgeWidth(3.4, 3.2, 3.6, 2400)))
  }

  @Test fun denseSmearOneWayFlagsDespiteASharpMedian() {
    assertTrue(photoSoft(EdgeWidth(2.36, 7.12, 2.31, 2294)))
    assertFalse(photoSoft(EdgeWidth(2.09, 2.34, 1.76, 7168)))
  }

  @Test fun sparsePrintFlagsOnlyPastItsWiderLimit() {
    // Sparse print measures somewhat wider while sharp.
    assertFalse(photoSoft(EdgeWidth(3.00, 2.72, 3.11, 183)))
    assertFalse(photoSoft(EdgeWidth(2.67, 2.93, 2.50, 144)))
    // Blur thins the edges found, so a smeared photo has few of them.
    assertTrue(photoSoft(EdgeWidth(6.44, 6.44, 6.23, 130)))
    assertTrue(photoSoft(EdgeWidth(3.56, 3.03, 4.24, 853)))
  }

  @Test fun tooLittlePrintNeverFlags() {
    assertFalse(photoSoft(EdgeWidth(7.0, 7.0, 7.0, 60)))
  }

  @Test fun sampledArgbEdgeWidthMatchesFullLumaRegionEdgeWidthBitForBit() {
    val w = 128
    val h = 112
    val pixels = IntArray(w * h)
    val luma = ByteArray(w * h)
    for (y in 0 until h) {
      for (x in 0 until w) {
        val ink = (x in 12 until 116 && y in 12 until 100) && ((x % 7 < 2) || (y % 9 < 2))
        val r = if (ink) 25 else 230
        val g = if (ink) 35 else 225
        val b = if (ink) 45 else 215
        val argb = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
        pixels[y * w + x] = argb
        luma[y * w + x] = ((r * 77 + g * 150 + b * 29) shr 8).toByte()
      }
    }
    val expected = regionEdgeWidth(ByteBuffer.wrap(luma), w, 1, 0, 0, w, h)!!
    val actual = sampledArgbEdgeWidth(
      w, h,
      readRow = { y, dst -> System.arraycopy(pixels, y * w, dst, 0, w) },
      readColumn = { x, dst -> for (y in 0 until h) dst[y] = pixels[y * w + x] },
    )!!
    assertEquals(expected, actual)
  }
}
