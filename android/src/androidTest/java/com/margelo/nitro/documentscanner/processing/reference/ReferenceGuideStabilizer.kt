package com.margelo.nitro.documentscanner.processing

import com.margelo.nitro.documentscanner.DocumentPoint
import com.margelo.nitro.documentscanner.DocumentCorners
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot

/** Decides which live candidates the guide may display. Displays valid model coordinates unchanged.
 * Single-threaded and unsynchronized; confined to the live analysis executor.
 */
internal class ReferenceGuideStabilizer(config: GuideStabilizerConfig = GuideStabilizerConfig()) {
  /** Changing it starts fresh history; acceptance ids keep rising, since the main thread drops ids it already expired. */
  var config = config
    set(value) {
      if (value == field) return
      field = value
      reset()
    }
  private var accepted: DocumentCorners? = null
  private var acceptedSensorNs = 0L
  private var acceptanceId = 0L
  private var holdDeadlineNs = 0L
  private var lastTimestampNs: Long? = null
  private var challengedSensorNs: Long? = null

  /** Called only on reliable still frames. A frame gap cannot resurrect an already expired guide. */
  fun retainTracked(input: GuideInput): GuideOutput? {
    if (accepted == null) return null
    if (input.arrivalNs >= holdDeadlineNs) return null
    val predicted = input.corners ?: return null
    if (shapeDecision(predicted, input) != null) return null
    accepted = predicted
    acceptedSensorNs = input.sensorTimestampNs
    acceptanceId++
    holdDeadlineNs = input.arrivalNs + config.holdNs
    return output(GuideDecision.AGREED, tracking = true, expired = false)
  }

  fun update(input: GuideInput): GuideOutput {
    val previousTimestampNs = lastTimestampNs
    if (previousTimestampNs != null && input.sensorTimestampNs == previousTimestampNs) {
      return output(GuideDecision.DUPLICATE_TIMESTAMP, tracking = false, expired = false)
    }
    val backward = previousTimestampNs != null && input.sensorTimestampNs < previousTimestampNs
    if (backward) reset()
    lastTimestampNs = input.sensorTimestampNs
    val challenged = challengedSensorNs
    challengedSensorNs = null
    val challengedLast = challenged != null && input.sensorTimestampNs - challenged <= config.holdNs

    val expired = accepted != null && input.arrivalNs >= holdDeadlineNs
    if (expired) {
      accepted = null
    }

    val decision = evaluate(input, challengedLast)
    val tracking = decision == GuideDecision.AGREED || decision == GuideDecision.ACQUIRED ||
      decision == GuideDecision.REPLACED
    return output(if (backward) GuideDecision.TIMESTAMP_BACKWARD else decision, tracking, expired)
  }

  fun reset() {
    accepted = null
    holdDeadlineNs = 0L
    lastTimestampNs = null
    challengedSensorNs = null
  }

  private fun evaluate(input: GuideInput, challengedLast: Boolean): GuideDecision {
    val candidate = input.corners
    val invalid = if (candidate == null) GuideDecision.MISSING else shapeDecision(candidate, input)
    if (invalid != null) {
      // Only a successful retainTracked on this very frame can keep a missing/invalid model result alive.
      if (acceptedSensorNs != input.sensorTimestampNs) accepted = null
      return invalid
    }
    val current = accepted
    if (current != null && !input.moving && !challengedLast && resists(candidate!!, current, input)) {
      challengedSensorNs = input.sensorTimestampNs
      return GuideDecision.CHALLENGING
    }
    val hadOutline = current != null
    accept(candidate!!, input)
    return if (!hadOutline) GuideDecision.ACQUIRED else GuideDecision.REPLACED
  }

  private fun accept(corners: DocumentCorners, input: GuideInput) {
    accepted = corners
    acceptedSensorNs = input.sensorTimestampNs
    acceptanceId++
    holdDeadlineNs = input.arrivalNs + config.holdNs
  }

  private fun output(decision: GuideDecision, tracking: Boolean, expired: Boolean): GuideOutput {
    val corners = accepted
    val status = when {
      corners == null -> GuideTrackingStatus.SEARCHING
      tracking -> GuideTrackingStatus.TRACKING
      else -> GuideTrackingStatus.HELD
    }
    return GuideOutput(
      status, decision, corners, acceptanceId, holdDeadlineNs, if (tracking) 1 else 0, expired,
    )
  }

  /** Basic area, normalized convex-corner validity and loose pixel bounds. */
  private fun shapeDecision(corners: DocumentCorners, frame: GuideInput): GuideDecision? {
    if (area(corners, frame) < config.minFrameAreaFraction * frame.width * frame.height) return GuideDecision.TOO_SMALL
    val points = points(corners)
    if (!com.margelo.nitro.documentscanner.NativeCornerGeometry.prediction(points.flatMap { listOf(it.x, it.y) }.toDoubleArray())) {
      return GuideDecision.INVALID
    }
    val angles = angles(corners, frame)
    if (angles.any { it < 40.0 || it > 140.0 }) return GuideDecision.NOT_RECTANGLE
    val (top, right, bottom, left) = (0 until 4).map { distance(points[it], points[(it + 1) % 4], frame) }
    if (maxOf(top, bottom) / minOf(top, bottom) > 2.0 || maxOf(left, right) / minOf(left, right) > 2.0) {
      return GuideDecision.TOO_TILTED
    }
    val aspect = (top + bottom) / (left + right)
    return if (aspect in 0.25..4.0) null else GuideDecision.NOT_RECTANGLE
  }

  /** One corner moved over 8 % of the accepted mean diagonal, the rest under 2 %, and not 5 degrees more rectangular. */
  private fun resists(candidate: DocumentCorners, current: DocumentCorners, frame: GuideInput): Boolean {
    val next = points(candidate)
    val held = points(current)
    val scale = (distance(held[0], held[2], frame) + distance(held[1], held[3], frame)) / 2
    val moved = (0 until 4).map { distance(next[it], held[it], frame) / scale }
    if (moved.count { it > 0.08 } != 1 || moved.count { it < 0.02 } != 3) return false
    return deviation(candidate, frame) + 5.0 > deviation(current, frame)
  }

  private fun deviation(corners: DocumentCorners, frame: GuideInput): Double = angles(corners, frame).maxOf { abs(it - 90.0) }

  /** Interior angles in degrees at TL, TR, BR and BL, in upright pixels. */
  private fun angles(corners: DocumentCorners, frame: GuideInput): List<Double> {
    val p = points(corners)
    return (0 until 4).map { i ->
      val c = p[i]
      val prev = p[(i + 3) % 4]
      val next = p[(i + 1) % 4]
      val ax = (prev.x - c.x) * frame.width
      val ay = (prev.y - c.y) * frame.height
      val bx = (next.x - c.x) * frame.width
      val by = (next.y - c.y) * frame.height
      Math.toDegrees(atan2(abs(ax * by - ay * bx), ax * bx + ay * by))
    }
  }

  private fun points(c: DocumentCorners) = listOf(c.topLeft, c.topRight, c.bottomRight, c.bottomLeft)

  private fun distance(a: DocumentPoint, b: DocumentPoint, frame: GuideInput): Double =
    hypot((a.x - b.x) * frame.width, (a.y - b.y) * frame.height)

  /** Shoelace area in upright pixels. */
  private fun area(corners: DocumentCorners, frame: GuideInput): Double {
    val twiceArea = cross(corners.topLeft, corners.topRight) + cross(corners.topRight, corners.bottomRight) +
      cross(corners.bottomRight, corners.bottomLeft) + cross(corners.bottomLeft, corners.topLeft)
    return abs(twiceArea) / 2 * frame.width * frame.height
  }

  private fun cross(a: DocumentPoint, b: DocumentPoint): Double = a.x * b.y - b.x * a.y
}
