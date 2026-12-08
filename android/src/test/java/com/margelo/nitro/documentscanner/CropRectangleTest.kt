package com.margelo.nitro.documentscanner

import org.junit.Assert.*
import org.junit.Test

class CropRectangleTest {
  private val rectangle = doubleArrayOf(.2, .1, .8, .1, .8, .9, .2, .9)

  @Test fun aCornerMovesWithItsNeighboursAndTheOppositeCornerStays() {
    // Top-left to (0.1, 0.3): the top-right follows its height, the bottom-left its width.
    assertArrayEquals(doubleArrayOf(.1, .3, .8, .3, .8, .9, .1, .9),
      CropCornerEditing.moveRectangleCorner(rectangle, 0, .1, .3), 1e-12)
    assertArrayEquals(doubleArrayOf(.2, .1, .7, .1, .7, .5, .2, .5),
      CropCornerEditing.moveRectangleCorner(rectangle, 2, .7, .5), 1e-12)
  }

  @Test fun movesClampToThePhotoAndRefuseInsideOutOrSliverRectangles() {
    assertArrayEquals(doubleArrayOf(0.0, 0.0, .8, 0.0, .8, .9, 0.0, .9),
      CropCornerEditing.moveRectangleCorner(rectangle, 0, -.5, -.5), 1e-12)
    assertNull(CropCornerEditing.moveRectangleCorner(rectangle, 0, .9, .3))
    assertNull(CropCornerEditing.moveRectangleCorner(rectangle, 1, .21, .3))
  }

  @Test fun theWholeCropMovesKeepingItsShapeAndStopsAtThePhoto() {
    val quad = doubleArrayOf(.2, .1, .7, .2, .8, .9, .1, .8)
    assertArrayEquals(doubleArrayOf(.3, .05, .8, .15, .9, .85, .2, .75),
      CropCornerEditing.translate(quad, .1, -.05), 1e-12)
    // Each axis stops separately where the crop meets the photo's edge.
    assertArrayEquals(doubleArrayOf(.4, 0.0, .9, .1, 1.0, .8, .3, .7),
      CropCornerEditing.translate(quad, .5, -.5), 1e-12)
    // A crop already past an edge may move back in, but never further out.
    val outside = doubleArrayOf(-.1, .1, .5, .1, .5, .5, -.1, .5)
    assertArrayEquals(outside, CropCornerEditing.translate(outside, -.1, 0.0), 1e-12)
    assertArrayEquals(doubleArrayOf(0.0, .1, .6, .1, .6, .5, 0.0, .5),
      CropCornerEditing.translate(outside, .1, 0.0), 1e-12)
  }

  @Test fun aCornersSquaresToItsClampedBoundingRectangle() {
    assertArrayEquals(doubleArrayOf(.1, 0.0, .9, 0.0, .9, .8, .1, .8),
      CropCornerEditing.boundingRectangle(doubleArrayOf(.15, -.1, .9, .05, .85, .8, .1, .7)), 1e-12)
  }
}
