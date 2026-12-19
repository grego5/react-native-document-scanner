package com.margelo.nitro.documentscanner

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class TextLineReadingTest {
  @Test
  fun regionMapsIntoTheBufferForEachRotation() {
    val region = TextRegion(0.1, 0.4, 0.8, 0.2)
    assertArrayEquals(intArrayOf(110, 440, 190, 460), regionInBuffer(region, 0, 100, 400, 100, 100))
    // Portrait over a landscape buffer: the view's horizontal strip is a vertical one in the buffer.
    assertArrayEquals(intArrayOf(40, 10, 60, 90), regionInBuffer(region, 90, 0, 0, 100, 100))
    assertArrayEquals(intArrayOf(10, 40, 90, 60), regionInBuffer(region, 180, 0, 0, 100, 100))
    assertArrayEquals(intArrayOf(40, 10, 60, 90), regionInBuffer(region, 270, 0, 0, 100, 100))
  }

  @Test
  fun regionClampsToTheView() {
    assertEquals(TextRegion(0.5, 0.0, 0.5, 1.0), clampedRegion(TextRegion(0.5, -0.2, 0.9, 1.5)))
  }

  @Test
  fun regionCornersClampToTheView() {
    val corners = TextRegion(0.8, 0.1, 0.4, 0.2).corners()
    assertEquals(0.8, corners.topLeft.x, 1e-9)
    assertEquals(0.1, corners.topLeft.y, 1e-9)
    // The right edge clamps to the view.
    assertEquals(1.0, corners.bottomRight.x, 1e-9)
    assertEquals(0.3, corners.bottomRight.y, 1e-9)
  }

  @Test
  fun mergeAdjacentWordsJoinsContiguousSerialFragmentsAndPreservesSpaces() {
    fun rect(l: Float, t: Float, r: Float, b: Float) = floatArrayOf(l, t, r, t, r, b, l, b)
    fun chars(text: String, left: Float, charWidth: Float, top: Float, bottom: Float): List<RecognizedCharacter> =
      text.mapIndexed { i, c ->
        val l = left + i * charWidth
        val r = l + charWidth
        RecognizedCharacter(c.toString(), l, r, 0.9f, rect(l, top, r, bottom))
      }

    // "Serial" [0..120], space [120..140], "No.=E82468C4N2" [140..420] + "23715" [418..518] (2px overlap), space, "Model" [540..640].
    val serial = RecognizedWord("Serial", 0f, 120f, rect(0f, 10f, 120f, 40f), chars("Serial", 0f, 20f, 10f, 40f))
    val part1 = RecognizedWord("No.=E82468C4N2", 140f, 420f, rect(140f, 10f, 420f, 40f), chars("No.=E82468C4N2", 140f, 20f, 10f, 40f))
    val part2 = RecognizedWord("23715", 418f, 518f, rect(418f, 10f, 518f, 40f), chars("23715", 418f, 20f, 10f, 40f))
    val model = RecognizedWord("Model", 540f, 640f, rect(540f, 10f, 640f, 40f), chars("Model", 540f, 20f, 10f, 40f))
    val line = RecognizedLine(listOf(serial, part1, part2, model), 10f, 40f, 0.9f, rect(0f, 10f, 640f, 40f))

    val merged = mergeAdjacentWords(line)
    assertEquals(listOf("Serial", "No.=E82468C4N223715", "Model"), merged.words.map { it.text })
    val combined = merged.words[1]
    assertEquals(140f, combined.left, 1e-4f)
    assertEquals(518f, combined.right, 1e-4f)
    assertArrayEquals(rect(140f, 10f, 518f, 40f), combined.corners!!, 1e-4f)
    assertEquals("No.=E82468C4N223715", combined.characters.joinToString("") { it.text })
  }

  @Test
  fun mergeAdjacentWordsFollowsSlantAndKeepsSpaceSeparatedWordsApart() {
    // 45-degree slant: unit along = (s, s), unit across = (-s, s).
    val s = (1.0 / kotlin.math.sqrt(2.0)).toFloat()
    fun quad(u0: Float, u1: Float, v0: Float, v1: Float) = floatArrayOf(
      u0 * s - v0 * s, u0 * s + v0 * s,
      u1 * s - v0 * s, u1 * s + v0 * s,
      u1 * s - v1 * s, u1 * s + v1 * s,
      u0 * s - v1 * s, u0 * s + v1 * s,
    )
    val a = RecognizedWord("AB", 0f, 0f, quad(0f, 40f, 0f, 20f))
    val b = RecognizedWord("CD", 0f, 0f, quad(42f, 82f, 0f, 20f)) // gap 2 <= 0.22 * 20
    val c = RecognizedWord("EF", 0f, 0f, quad(95f, 135f, 0f, 20f)) // gap 13 > 0.22 * 20
    val line = RecognizedLine(listOf(c, a, b), 0f, 0f, 0.9f, quad(0f, 135f, 0f, 20f))

    val merged = mergeAdjacentWords(line)
    assertEquals(listOf("ABCD", "EF"), merged.words.map { it.text })
    assertArrayEquals(quad(0f, 82f, 0f, 20f), merged.words[0].corners!!, 1e-3f)
  }

  @Test
  fun mergeAdjacentWordsDoesNotMergeNonLatinScripts() {
    fun rect(l: Float, r: Float) = floatArrayOf(l, 0f, r, 0f, r, 20f, l, 20f)
    val first = RecognizedWord("你好", 0f, 40f, rect(0f, 40f))
    val second = RecognizedWord("世界", 40f, 80f, rect(40f, 80f))
    val line = RecognizedLine(listOf(first, second), 0f, 20f, 0.9f, rect(0f, 80f))

    val merged = mergeAdjacentWords(line)
    assertEquals(listOf("你好", "世界"), merged.words.map { it.text })
  }

  @Test
  fun mergeAdjacentWordsSynthesizesCharactersWhenOnlyOneSideHasThem() {
    fun rect(l: Float, r: Float) = floatArrayOf(l, 0f, r, 0f, r, 20f, l, 20f)
    val withChars = RecognizedWord("A", 0f, 20f, rect(0f, 20f), listOf(RecognizedCharacter("A", 0f, 20f, 0.95f, rect(0f, 20f))))
    val withoutChars = RecognizedWord("BC", 20f, 60f, rect(20f, 60f))
    val line = RecognizedLine(listOf(withChars, withoutChars), 0f, 20f, 0.8f, rect(0f, 60f))

    val merged = mergeAdjacentWords(line)
    assertEquals(listOf("ABC"), merged.words.map { it.text })
    assertEquals(listOf("A", "B", "C"), merged.words[0].characters.map { it.text })
    assertEquals(0.95f, merged.words[0].characters[0].confidence, 1e-5f)
    assertEquals(0.8f, merged.words[0].characters[1].confidence, 1e-5f)
  }

  @Test
  fun mergeAdjacentWordsUsesLumaProfileToMergeSliverSplitsAndSnapClippedEdges() {
    // Draw a synthetic monospace receipt line:
    // "Serial" (6 glyphs at x=10..106), 20px paper space, "No.=E82468C4N223715" (19 glyphs at x=126..430), 20px space, "Model" (5 glyphs at x=450..530).
    // Each glyph is 14px dark ink followed by 2px paper kerning (16px pitch).
    val width = 560
    val height = 40
    val paper = 190.toByte()
    val ink = 30.toByte()
    val bytes = ByteArray(width * height) { paper }
    fun drawGlyphs(startX: Int, count: Int) {
      for (g in 0 until count) {
        val gx = startX + g * 16
        for (y in 10 until 30) for (x in gx until gx + 14) bytes[y * width + x] = ink
      }
    }
    drawGlyphs(10, 6)   // Serial: [10..104]
    drawGlyphs(126, 19) // No.=E82468C4N223715: [126..428] (glyph 0 'N' at 126..140, glyph 8 '6' at 254..268, glyph 9 '8' at 270..284)
    drawGlyphs(450, 5)  // Model: [450..528]
    val crop = LumaCrop(width, height, bytes)

    fun rect(l: Float, r: Float) = floatArrayOf(l, 10f, r, 10f, r, 30f, l, 30f)
    // Simulate ML Kit CTC drift:
    // - "No.=E824" shifted right so 'N' (126..140) is uncovered, box is [142..252]
    // - "6" collapsed to a 2px sliver at [264..266] (12px gap from No.=E824, 12px gap to 8C4N223715)
    // - "8C4N223715" shifted right to [278..428]
    val serial = RecognizedWord("Serial", 10f, 104f, rect(10f, 104f))
    val part1Chars = "No.=E824".mapIndexed { i, c ->
      val l = 142f + i * 13.75f
      RecognizedCharacter(c.toString(), l, l + 13.75f, 0.9f, rect(l, l + 13.75f))
    }
    val part1 = RecognizedWord("No.=E824", 142f, 252f, rect(142f, 252f), part1Chars)
    val part2 = RecognizedWord("6", 264f, 266f, rect(264f, 266f), listOf(RecognizedCharacter("6", 264f, 266f, 0.9f, rect(264f, 266f))))
    val part3Chars = "8C4N223715".mapIndexed { i, c ->
      val l = 278f + i * 15f
      RecognizedCharacter(c.toString(), l, l + 15f, 0.9f, rect(l, l + 15f))
    }
    val part3 = RecognizedWord("8C4N223715", 278f, 428f, rect(278f, 428f), part3Chars)
    val model = RecognizedWord("Model", 450f, 528f, rect(450f, 528f))
    val line = RecognizedLine(listOf(serial, part1, part2, part3, model), 10f, 30f, 0.9f, rect(10f, 528f))

    val merged = mergeAdjacentWords(line, crop)
    assertEquals(listOf("Serial", "No.=E82468C4N223715", "Model"), merged.words.map { it.text })
    val token = merged.words[1]
    assertEquals("No.=E82468C4N223715", token.characters.joinToString("") { it.text })
    // Clipped leading 'N' at x=126 is snapped back into the word and its first character.
    assertEquals(125f, token.left, 1.5f)
    assertEquals(125f, token.characters.first().left, 1.5f)
  }

  @Test
  fun mergeAdjacentWordsSupportsLightOnDarkInkProfile() {
    val width = 200
    val height = 30
    val bg = 25.toByte()
    val brightInk = 210.toByte()
    val bytes = ByteArray(width * height) { bg }
    // Four contiguous bright glyphs at x=10..72 (pitch 16, 14px ink + 2px gap).
    for (g in 0 until 4) {
      val gx = 10 + g * 16
      for (y in 6 until 24) for (x in gx until gx + 14) bytes[y * width + x] = brightInk
    }
    val crop = LumaCrop(width, height, bytes)
    fun rect(l: Float, r: Float) = floatArrayOf(l, 6f, r, 6f, r, 24f, l, 24f)
    val a = RecognizedWord("AB", 10f, 38f, rect(10f, 38f))
    val b = RecognizedWord("CD", 50f, 72f, rect(50f, 72f)) // 12px box gap over ink of glyph 2
    val line = RecognizedLine(listOf(a, b), 6f, 24f, 0.9f, rect(10f, 72f))

    val merged = mergeAdjacentWords(line, crop)
    assertEquals(listOf("ABCD"), merged.words.map { it.text })
  }
}
