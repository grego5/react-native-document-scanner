package com.margelo.nitro.documentscanner

import com.margelo.nitro.documentscanner.processing.FrameRecord
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.sqrt

/** Why a [CaptureStability] sequence last restarted, for the lifecycle log. */
internal enum class StabilityBreak { MOVING, SMEARED, TRACKING_LOST, NO_DOCUMENT, DOCUMENT_MOVED, UNFOCUSED }

/**
 * Framing stability for a capture, built from consecutive analyzed frames fed in order, one [FrameRecord] each. Three
 * separate questions decide whether a frame continues the sequence: the phone's net turn over the span before it stays
 * under [MAX_DRIFT] frame widths and the accelerometer reads under [MAX_ACCELERATION] over the frame interval, whatever
 * the exposure (framing), since a quiet gyroscope cannot show the phone kept its distance; its own gyroscope smear stays within
 * the blur limit (exposure); and, when a page is required, the page keeps its position, scale and shape within
 * [MAX_SHIFT], [MAX_SCALE] and [MAX_SHAPE] of where the sequence began (geometry). The motion sensors judge motion,
 * since optical flow over soft or noisy frames, out of focus or in the dark, reads motion a still hand does not make;
 * flow only carries the guide's outline. With [observe]'s motion sensors running, a frame missing either reading is
 * unknown motion and never continues a sequence; without them the framing check judges what readings there are. A
 * skipped frame and unknown smear never continue a sequence. A frame whose capture result never arrived has unknown exposure, so its smear is
 * unknown: it still checks speed and geometry and keeps the sequence unbroken, but does not count toward it. Main thread.
 */
internal class CaptureStability(private val required: Int = REQUIRED_FRAMES) {
  private var reference: DocumentCorners? = null
  private var refCx = 0.0
  private var refCy = 0.0
  private var refArea = 0.0
  /** Frames in the current sequence. */
  var count = 0
    private set
  /** Sensor timestamps of the sequence's first and latest counted frames; 0 before one qualifies. */
  var firstSensorNs = 0L
    private set
  var latestSensorNs = 0L
    private set
  /** The sequence's latest frame, counted or not, which the next frame must follow. */
  private var chainSequence = -1L
  var lastBreak: StabilityBreak? = null
    private set

  val stable: Boolean get() = count >= required

  fun reset() {
    count = 0
    reference = null
    refCx = 0.0
    refCy = 0.0
    refArea = 0.0
    firstSensorNs = 0L
    latestSensorNs = 0L
    chainSequence = -1L
  }

  /** Breaks the sequence for a frame judged outside it: by default one the reader fell too far behind to see. */
  fun interrupt(reason: StabilityBreak = StabilityBreak.TRACKING_LOST) {
    restart(reason)
  }

  /**
   * Feeds the next analyzed frame. With [requireDocument], a frame without a page breaks the sequence. [blurLimit] above 0
   * checks the frame's own motion blur. [motionSensors]: the gyroscope and accelerometer run, so each frame must carry
   * both readings. Returns [stable].
   */
  fun observe(frame: FrameRecord, requireDocument: Boolean, blurLimit: Double, motionSensors: Boolean = false): Boolean {
    // A frame that does not follow the sequence's last one skipped a frame.
    if (count > 0 && frame.sequence != chainSequence + 1) restart(StabilityBreak.TRACKING_LOST)
    val drift = frame.gyroDrift
    val acceleration = frame.acceleration
    if (motionSensors && (drift == null || acceleration == null)) return restart(StabilityBreak.TRACKING_LOST)
    if (drift != null && drift > MAX_DRIFT) return restart(StabilityBreak.MOVING)
    if (acceleration != null && acceleration > MAX_ACCELERATION) return restart(StabilityBreak.MOVING)
    val smearUnknown = blurLimit > 0 && frame.frame == null
    if (blurLimit > 0 && !smearUnknown) {
      val blur = frame.motion?.blur
      if (blur == null || blur > blurLimit) return restart(StabilityBreak.SMEARED)
    }
    if (requireDocument) {
      val corners = frame.guide ?: return restart(StabilityBreak.NO_DOCUMENT)
      // The page moved over the sequence though no single step was fast: this frame begins a new one.
      reference?.let { if (driftAgainst(it, refCx, refCy, refArea, corners) != null) restart(StabilityBreak.DOCUMENT_MOVED) }
      if (reference == null) {
        reference = corners
        refCx = centroidX(corners)
        refCy = centroidY(corners)
        refArea = quadArea(corners)
      }
    }
    if (smearUnknown) {
      if (count > 0) chainSequence = frame.sequence
      return stable
    }
    if (count == 0) firstSensorNs = frame.sensorNs
    chainSequence = frame.sequence
    latestSensorNs = frame.sensorNs
    count++
    return stable
  }

  private fun restart(reason: StabilityBreak): Boolean {
    reset()
    lastBreak = reason
    return false
  }

  companion object {
    /** Consecutive analyzed frames, about 130 ms at 30 fps. A starting setting. */
    const val REQUIRED_FRAMES = 4
    /** Frame widths the view may drift by over the span before a frame
     * ([com.margelo.nitro.documentscanner.processing.DRIFT_SPAN_NS]), about the delay to the still's exposure. A net
     * turn, not a peak rate: a hand's tremor peaks at 0.2 to 0.4 rad/s but turns back within the span, moving the view a
     * fraction of a percent, while a pan of 3% of the width a second passes it. The photo's corners are found again
     * within 10% around the live outline, so the drift only has to keep the page there. */
    const val MAX_DRIFT = 0.01
    /** Peak linear acceleration in m/s² over a frame interval, as the focus cycle's quiet hand
     * ([FocusRules.QUIET_ACCELERATION]): a handheld phone's tremor reads up to about 0.9 and a deliberate move 2 to 4. */
    const val MAX_ACCELERATION = FocusRules.QUIET_ACCELERATION
    /** Normalized centroid travel, relative scale change and residual corner travel allowed over a sequence. Starting
     * settings above the guide's frame-to-frame model noise.
     */
    const val MAX_SHIFT = 0.02
    const val MAX_SCALE = 0.03
    const val MAX_SHAPE = 0.02

    /** Which of position, scale or shape [to] moved beyond its limit from [from]; null while it holds. */
    fun drift(from: DocumentCorners, to: DocumentCorners): String? =
      driftAgainst(from, centroidX(from), centroidY(from), quadArea(from), to)

    private fun driftAgainst(
      from: DocumentCorners,
      ax: Double,
      ay: Double,
      fromArea: Double,
      to: DocumentCorners,
    ): String? {
      val bx = centroidX(to)
      val by = centroidY(to)
      if (hypot(bx - ax, by - ay) > MAX_SHIFT) return "position"
      val scale = sqrt(quadArea(to) / fromArea)
      if (!scale.isFinite() || abs(scale - 1) > MAX_SCALE) return "scale"
      // Corners relative to their centroid, the later outline scaled back, leave perspective and rotation.
      var shape = hypot((to.topLeft.x - bx) / scale - (from.topLeft.x - ax), (to.topLeft.y - by) / scale - (from.topLeft.y - ay))
      shape = max(shape, hypot((to.topRight.x - bx) / scale - (from.topRight.x - ax), (to.topRight.y - by) / scale - (from.topRight.y - ay)))
      shape = max(shape, hypot((to.bottomRight.x - bx) / scale - (from.bottomRight.x - ax), (to.bottomRight.y - by) / scale - (from.bottomRight.y - ay)))
      shape = max(shape, hypot((to.bottomLeft.x - bx) / scale - (from.bottomLeft.x - ax), (to.bottomLeft.y - by) / scale - (from.bottomLeft.y - ay)))
      return if (shape > MAX_SHAPE) "shape" else null
    }

    private fun centroidX(q: DocumentCorners) = (q.topLeft.x + q.topRight.x + q.bottomRight.x + q.bottomLeft.x) / 4

    private fun centroidY(q: DocumentCorners) = (q.topLeft.y + q.topRight.y + q.bottomRight.y + q.bottomLeft.y) / 4

    private fun quadArea(q: DocumentCorners): Double {
      val sum = (q.topLeft.x * q.topRight.y - q.topRight.x * q.topLeft.y) +
        (q.topRight.x * q.bottomRight.y - q.bottomRight.x * q.topRight.y) +
        (q.bottomRight.x * q.bottomLeft.y - q.bottomLeft.x * q.bottomRight.y) +
        (q.bottomLeft.x * q.topLeft.y - q.topLeft.x * q.bottomLeft.y)
      return abs(sum) / 2
    }
  }
}

/** What a waiting capture is waiting for, in the order it is reported. */
internal enum class WaitReason { DOCUMENT, FOCUS, LIGHT, STEADY }

/** Why a capture's first focus scan starts; the camera view judges each. */
internal enum class ScanTrigger { QUALITY, STALE_FOCUS, DARK, UNSEEN_PAGE }

/** The capture's own focus scan as the focus controller last published it. */
internal enum class OwnScan { NONE, SCANNING, LOCKED, FAILED }

internal sealed interface CaptureDecision {
  /** Re-evaluate on the next event, and at [untilMs] at the latest, when the current deadline expires. */
  data class Wait(val reason: WaitReason, val untilMs: Long) : CaptureDecision
  /** Start the capture's own focus scan, its [attempt]th; [trigger] is why its first one started. The focus change
   * re-evaluates. */
  data class StartFocusScan(val trigger: ScanTrigger, val attempt: Int) : CaptureDecision
  data object Shoot : CaptureDecision
  /** [zslStarved]: everything held but a frame the zero-shutter-lag buffer accepts; internal, the public error stays. */
  data class Reject(val code: ScannerErrorCode, val reason: WaitReason?, val zslStarved: Boolean = false) : CaptureDecision
}

/**
 * Inputs to the capture readiness check. [focusCheckEnabled] enables focus checking; [documentRequired] also requires
 * a confirmed page. [focused] and [documentFound] come from the focus controller and the newest frame record.
 * [zslCheckEnabled] requires eligible AF/AE/AWB states in [zslReady], whether or not focus is required: CameraX would
 * otherwise return the newest frame its buffer accepted, however old. [zslStatesKnown] means the newest frame is recent
 * and reported all three states, so its [zslReady] false is the buffer's refusal rather than missing metadata. [lightReady] requires no pending torch or boost
 * change. [motionCheckEnabled] enables [steady], the stability check's result for consecutive frames. [focusingUntilMs]:
 * until when autofocus counts as still moving, a scan pending or a recent frame searching; it extends a focus wait past
 * its deadline, and is null while autofocus is still. A pending scan's is [Long.MAX_VALUE]: its settling is a focus
 * event.
 *
 * The capture's own scan: [scanAvailable] means one could start now (autofocus, a bound camera, focus required and no
 * tap holding the lens); [scanTrigger] is why a first one would help now, or null. [ownScan] is its published state,
 * and [frameSinceFocusChange] whether a frame exposed after the latest focus change has been judged.
 */
internal data class CaptureState(
  val nowMs: Long,
  val focusCheckEnabled: Boolean,
  val documentRequired: Boolean,
  val requireFocus: Boolean,
  val focusTimeoutMs: Long,
  val documentFound: Boolean,
  val focused: Boolean,
  val zslCheckEnabled: Boolean,
  val zslReady: Boolean,
  val zslStatesKnown: Boolean,
  val lightReady: Boolean,
  val motionCheckEnabled: Boolean,
  val steady: Boolean,
  val focusingUntilMs: Long? = null,
  val scanAvailable: Boolean = false,
  val scanTrigger: ScanTrigger? = null,
  val ownScan: OwnScan = OwnScan.NONE,
  val frameSinceFocusChange: Boolean = true,
  val postFocusInferenceFinished: Boolean? = null,
  /** The scanner focus cycle keeps the page and focus waits open past their deadlines. */
  val cycleHoldsFocus: Boolean = false,
  /** The scanner focus cycle owns the press, which waits for steadiness as long as the cycle works: a moving hand only
   * pauses it. */
  val cycleHoldsSteady: Boolean = false,
)

/**
 * The single owner of a capture's readiness, its own focus scans and its deadlines. Focus, with its page in `scanner`
 * mode, comes first and waits up to the focus timeout from its first evaluation; once it holds, everything must align
 * within [steadyTimeoutMs]. Losing focus or the page after that waits within the same deadline, and accepting them again
 * restarts it. Autofocus still moving
 * extends a focus wait past either deadline, so a shot never fails or fires halfway through focusing. A capture that does
 * not require focus shoots without its page at either deadline, still needing light and steadiness. A skipped gate waits
 * only for a focus scan in progress, which settles on its own, and never scans. The first evaluation where everything
 * holds shoots; there is no settling delay. Main thread.
 *
 * Scans: a first scan starts when its trigger holds before the focus deadline. One that settles without focus is retried
 * once from where it left the lens, whatever its trigger shows by then; the second failure is the last. Motion never
 * starts a scan: it only delays the shot, or rejects it at the steady deadline. A scan in progress holds the page and focus waits past their
 * deadline. After a successful scan a missing page is judged by fresh inference. The focus check allows up to
 * [settledFrameWaitMs] for fresh frame evidence. The focus controller's own timeout bounds a scan.
 *
 * While the scanner focus cycle owns a press's focus, the gate starts no scan: the cycle's result arrives as [focused],
 * and while it works [CaptureState.cycleHoldsFocus] holds the page and focus waits past their deadline and
 * [CaptureState.cycleHoldsSteady] the steady wait.
 */
internal class CaptureGate(private val steadyTimeoutMs: Long, private val skipLowQualityControl: Boolean = false,
  private val maxScans: Int = 2, private val settledFrameWaitMs: Long = 500) {
  private var focusDeadlineMs = 0L
  private var steadyDeadlineMs = 0L
  /** Focus, with its page when required, held at the previous evaluation since the steady deadline was set. */
  private var focusHeld = false
  /** Focus stopped being required: its timeout passed on a capture that does not require it. */
  var focusSkipped = false
    private set
  /** Scans this capture started, and why the first one did. */
  var scans = 0
    private set
  private var trigger: ScanTrigger? = null
  private var lastOwnScan = OwnScan.NONE
  /** When this gate first saw its latest scan settled; null while it scans or before one. */
  private var scanSettledMs: Long? = null

  fun next(captureState: CaptureState): CaptureDecision {
    val now = captureState.nowMs
    val ownScan = captureState.ownScan
    if (ownScan == OwnScan.SCANNING) {
      scanSettledMs = null
    } else if (lastOwnScan == OwnScan.SCANNING) {
      scanSettledMs = now
    }
    lastOwnScan = ownScan
    // Per-shot override: lifecycle and permission checks remain in the camera before gate evaluation. Only a focus scan
    // in progress is waited for, and nothing rejects.
    if (skipLowQualityControl) {
      val until = captureState.focusingUntilMs?.takeIf { captureState.focusCheckEnabled && !captureState.focused && it > now }
      return if (until != null) CaptureDecision.Wait(WaitReason.FOCUS, until) else CaptureDecision.Shoot
    }
    scanToStart(captureState)?.let { return it }
    // Autofocus still moving is waited out, until it stops or its evidence goes stale; only a settled miss fails. The
    // capture's own scan also holds a page wait: the page may be too blurred to detect until the scan settles.
    fun focusingUntil(reason: WaitReason?): Long? {
      if (reason == WaitReason.STEADY && captureState.cycleHoldsSteady) return Long.MAX_VALUE
      if (reason != WaitReason.DOCUMENT && reason != WaitReason.FOCUS) return null
      if (captureState.cycleHoldsFocus) return Long.MAX_VALUE
      if (ownScan == OwnScan.SCANNING) return Long.MAX_VALUE
      scanSettledMs?.let { settled ->
        val until = settled + settledFrameWaitMs
        if (!captureState.frameSinceFocusChange && until > now) return until
      }
      return captureState.focusingUntilMs?.takeIf { reason == WaitReason.FOCUS && it > now }
    }
    fun blocker(): WaitReason? {
      val needsFocus = captureState.focusCheckEnabled && !focusSkipped
      return when {
        needsFocus && captureState.documentRequired && !captureState.documentFound -> WaitReason.DOCUMENT
        needsFocus && !captureState.focused -> WaitReason.FOCUS
        !captureState.lightReady || captureState.zslCheckEnabled && !captureState.zslReady -> WaitReason.LIGHT
        captureState.motionCheckEnabled && !captureState.steady -> WaitReason.STEADY
        else -> null
      }
    }
    if (blocker() == WaitReason.DOCUMENT && captureState.requireFocus) {
      when (captureState.postFocusInferenceFinished) {
        // Fresh inference after the capture's own scan decides whether a page is present.
        false -> return CaptureDecision.Wait(WaitReason.DOCUMENT, Long.MAX_VALUE)
        true -> return CaptureDecision.Reject(ScannerErrorCode.CAPTURE_DOCUMENT_TIMEOUT, WaitReason.DOCUMENT)
        null -> Unit
      }
    }
    if (steadyDeadlineMs == 0L) {
      val reason = blocker()
      if (reason == WaitReason.DOCUMENT || reason == WaitReason.FOCUS) {
        if (focusDeadlineMs == 0L) focusDeadlineMs = now + captureState.focusTimeoutMs
        if (now < focusDeadlineMs) return CaptureDecision.Wait(reason, focusDeadlineMs)
        focusingUntil(reason)?.let { return CaptureDecision.Wait(reason, it) }
        if (captureState.requireFocus) return CaptureDecision.Reject(timeoutCode(reason), reason)
        focusSkipped = true
      }
      steadyDeadlineMs = now + steadyTimeoutMs
      focusHeld = true
    }
    val blocked = blocker()
    // Focus and its page accepted again after a loss restart the steadiness window, as the view restarts its frame
    // count: a refocus that ends late must still leave time for the steady frames.
    val holds = blocked != WaitReason.DOCUMENT && blocked != WaitReason.FOCUS
    if (holds && !focusHeld) steadyDeadlineMs = now + steadyTimeoutMs
    focusHeld = holds
    var reason = blocked ?: return CaptureDecision.Shoot
    if (now < steadyDeadlineMs) return CaptureDecision.Wait(reason, steadyDeadlineMs)
    focusingUntil(reason)?.let { return CaptureDecision.Wait(reason, it) }
    if ((reason == WaitReason.DOCUMENT || reason == WaitReason.FOCUS) && !captureState.requireFocus) {
      focusSkipped = true
      reason = blocker() ?: return CaptureDecision.Shoot
    }
    return CaptureDecision.Reject(when (reason) {
      WaitReason.DOCUMENT, WaitReason.FOCUS -> timeoutCode(reason)
      // Exposure, white balance or the torch never settled: a capture failure, as before these checks existed. Zero
      // shutter lag must not shoot anyway: CameraX then returns the newest frame its buffer accepted, however old.
      WaitReason.LIGHT -> ScannerErrorCode.CAPTURE_FAILED
      WaitReason.STEADY -> ScannerErrorCode.CAPTURE_MOTION_TIMEOUT
    }, reason, reason == WaitReason.LIGHT && zslStarved(captureState))
  }

  /**
   * Only the buffered frame blocks: no torch or boost change pending, and the newest recent frame reported states the
   * buffer refuses. [blocker] names the buffered frame before motion, so steadiness is checked here; a moving page keeps
   * exposure and focus adjusting by itself.
   */
  private fun zslStarved(s: CaptureState) = s.lightReady && s.zslCheckEnabled && !s.zslReady && s.zslStatesKnown &&
    (!s.motionCheckEnabled || s.steady)

  /** The capture's next own scan, if one should start now. */
  private fun scanToStart(captureState: CaptureState): CaptureDecision.StartFocusScan? {
    if (!captureState.scanAvailable || focusSkipped) return null
    val retry = captureState.ownScan == OwnScan.FAILED && scans < maxScans
    val first = scans == 0 && captureState.scanTrigger != null &&
      (focusDeadlineMs == 0L || captureState.nowMs < focusDeadlineMs)
    if (first) trigger = captureState.scanTrigger
    val why = trigger
    if (!(first || retry) || why == null) return null
    scans++
    return CaptureDecision.StartFocusScan(why, scans)
  }

  /** A missing page and a missing focus fail with their own codes; the page is checked first. */
  private fun timeoutCode(reason: WaitReason) =
    if (reason == WaitReason.DOCUMENT) ScannerErrorCode.CAPTURE_DOCUMENT_TIMEOUT else ScannerErrorCode.CAPTURE_FOCUS_TIMEOUT
}

/** Public wait status contains no presentation text. */
internal fun WaitReason.toCaptureWaitReason(): CaptureWaitReason = when (this) {
  WaitReason.DOCUMENT -> CaptureWaitReason.DOCUMENT
  WaitReason.FOCUS -> CaptureWaitReason.FOCUS
  WaitReason.LIGHT -> CaptureWaitReason.LIGHT
  WaitReason.STEADY -> CaptureWaitReason.STEADY
}
