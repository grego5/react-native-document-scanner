package com.margelo.nitro.documentscanner

import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognizer
import com.margelo.nitro.documentscanner.processing.SourceImageLoader
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.min

/**
 * Runs banded full-page OCR on a session page off the main thread, emitting each band's start position and finalized
 * words on the main thread so callers can animate the read position and match incrementally.
 */
internal object PageTextScanner {
  private const val FULL_LIMIT = 4096
  private val mainHandler = Handler(Looper.getMainLooper())
  private val executor = Executors.newSingleThreadExecutor { Thread(it, "PageTextScanner").apply { isDaemon = true } }

  fun start(
    state: ScanSessionState,
    pageId: String,
    options: PageTextScanOptions?,
    onProgress: (PageTextScanProgress) -> Unit,
  ): Variant_PageTextScanHandle_ScannerFailure {
    val script = options?.recognition?.android?.script ?: TextScript.LATIN
    val recognizer = when (val created = TextRecognizerFactory.shared(script)) {
      is TextRecognizerCreation.Ready -> created.recognizer
      is TextRecognizerCreation.Failed -> return Variant_PageTextScanHandle_ScannerFailure.create(created.failure)
    }
    val includeCharacters = options?.includeCharacters == true
    val (source, revision) = try {
      state.imageSourceWithRevision(pageId)
    } catch (error: InvalidInputException) {
      return Variant_PageTextScanHandle_ScannerFailure.create(scannerFailure(error, ScannerErrorCode.INPUT_INVALID))
    } catch (error: Throwable) {
      return Variant_PageTextScanHandle_ScannerFailure.create(scannerFailure(error, ScannerErrorCode.IMAGE_LOAD_FAILED))
    }

    val cancelled = AtomicBoolean(false)
    val closeReg = try {
      state.registerCloseCancellation {
        cancelled.set(true)
        CompletableFuture.completedFuture(Unit)
      }
    } catch (error: Throwable) {
      source.close()
      return Variant_PageTextScanHandle_ScannerFailure.create(scannerFailure(error, ScannerErrorCode.PROCESSOR_DISPOSED))
    }

    executor.execute {
      try {
        val bitmap = try {
          if (cancelled.get()) return@execute
          SourceImageLoader.loadReduced(source.uri, FULL_LIMIT)
            .takeIf { it.width > 0 && it.height > 0 } ?: throw ScannerException(ScannerErrorCode.IMAGE_LOAD_FAILED)
        } catch (error: Throwable) {
          fail(cancelled, onProgress, pageId, revision, PageTextBand(0.0, 1.0), 0.0, error, ScannerErrorCode.IMAGE_LOAD_FAILED)
          return@execute
        } finally {
          source.close()
        }
        try {
          scanBitmap(bitmap, pageId, revision, recognizer, includeCharacters, cancelled, onProgress)
        } finally {
          bitmap.recycle()
        }
      } finally {
        closeReg.tryUnregister()
      }
    }

    return Variant_PageTextScanHandle_ScannerFailure.create(PageTextScanHandle {
      cancelled.set(true)
      closeReg.tryUnregister()
    })
  }

  private fun scanBitmap(
    bitmap: Bitmap,
    pageId: String,
    revision: Double,
    recognizer: TextRecognizer,
    includeCharacters: Boolean,
    cancelled: AtomicBoolean,
    onProgress: (PageTextScanProgress) -> Unit,
  ) {
    val pageWidth = bitmap.width
    val pageHeight = bitmap.height
    val planner = PageTextBandPlanner(pageHeight)
    var bandTop = 0
    var bandHeight = planner.initialBandHeight()
    var lineOffset = 0

    while (bandTop < pageHeight && !cancelled.get()) {
      val bandBottom = min(pageHeight, bandTop + bandHeight)
      val actualHeight = bandBottom - bandTop
      val band = PageTextBand(bandTop.toDouble() / pageHeight, actualHeight.toDouble() / pageHeight)
      val started = bandTop.toDouble() / pageHeight
      postProgress(cancelled, onProgress, PageTextScanProgress(pageId, revision, band, started, emptyArray(), false, null))

      val lines = try {
        val crop = Bitmap.createBitmap(bitmap, 0, bandTop, pageWidth, actualHeight)
        try {
          recognizedLines(Tasks.await(recognizer.process(InputImage.fromBitmap(crop, 0))))
        } finally {
          if (crop !== bitmap) crop.recycle()
        }
      } catch (error: Throwable) {
        fail(cancelled, onProgress, pageId, revision, band, started, error, ScannerErrorCode.ANALYSIS_FAILED)
        return
      }
      if (cancelled.get()) return

      val shiftedLines = lines.map { shiftLine(it, bandTop.toFloat()) }
      val spans = shiftedLines.map(::lineSpan)
      val step = planner.step(bandTop, bandBottom, spans)
      val keptLines = step.keptIndices.map { shiftedLines[it] }
      val words = captureWords(keptLines, pageWidth.toFloat(), pageHeight.toFloat(), includeCharacters = includeCharacters)
        .map { it.copy(line = it.line + lineOffset) }
        .toTypedArray()
      lineOffset += keptLines.size

      val progress = step.nextTop.toDouble() / pageHeight
      postProgress(cancelled, onProgress, PageTextScanProgress(pageId, revision, band, progress, words, step.done, null))
      if (step.done) return
      bandTop = step.nextTop
      bandHeight = step.nextHeight
    }
  }

  private fun shiftLine(line: RecognizedLine, dy: Float): RecognizedLine {
    fun shiftCorners(c: FloatArray?): FloatArray? = c?.let {
      floatArrayOf(it[0], it[1] + dy, it[2], it[3] + dy, it[4], it[5] + dy, it[6], it[7] + dy)
    }
    return RecognizedLine(
      words = line.words.map { w ->
        RecognizedWord(
          w.text,
          w.left,
          w.right,
          shiftCorners(w.corners),
          w.characters.map { ch ->
            RecognizedCharacter(ch.text, ch.left, ch.right, ch.confidence, shiftCorners(ch.corners))
          },
        )
      },
      top = line.top + dy,
      bottom = line.bottom + dy,
      confidence = line.confidence,
      corners = shiftCorners(line.corners),
    )
  }

  private fun lineSpan(line: RecognizedLine): BandLineSpan {
    val corners = line.corners
    if (corners != null && corners.size == 8) {
      val minX = minOf(corners[0], corners[2], corners[4], corners[6])
      val maxX = maxOf(corners[0], corners[2], corners[4], corners[6])
      val minY = minOf(corners[1], corners[3], corners[5], corners[7])
      val maxY = maxOf(corners[1], corners[3], corners[5], corners[7])
      return BandLineSpan(minX, maxX, minY, maxY)
    }
    var minX = Float.POSITIVE_INFINITY
    var maxX = Float.NEGATIVE_INFINITY
    for (word in line.words) {
      if (word.left < minX) minX = word.left
      if (word.right > maxX) maxX = word.right
    }
    if (!minX.isFinite()) { minX = 0f; maxX = 0f }
    return BandLineSpan(minX, maxX, line.top, line.bottom)
  }

  /** Posts the final event of a failed scan, keeping the band and progress where it stopped. */
  private fun fail(
    cancelled: AtomicBoolean,
    onProgress: (PageTextScanProgress) -> Unit,
    pageId: String,
    revision: Double,
    band: PageTextBand,
    progress: Double,
    error: Throwable,
    fallback: ScannerErrorCode,
  ) {
    if (cancelled.get()) return
    val failure = scannerFailure(error, fallback)
    postProgress(cancelled, onProgress, PageTextScanProgress(pageId, revision, band, progress, emptyArray(), true, failure))
  }

  private fun postProgress(
    cancelled: AtomicBoolean,
    onProgress: (PageTextScanProgress) -> Unit,
    event: PageTextScanProgress,
  ) {
    mainHandler.post {
      if (!cancelled.get()) onProgress(event)
    }
  }
}
