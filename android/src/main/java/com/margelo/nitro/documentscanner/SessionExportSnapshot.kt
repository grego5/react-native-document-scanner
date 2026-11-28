package com.margelo.nitro.documentscanner

import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException

/** Invocation-owned ordered pins. Resolved only on the session's serial image worker. */
internal class SessionExportSnapshot(
  val pages: List<Page>,
  private val resources: SessionResources,
  private val actions: ScanSessionState.Actions,
  private val leaseCached: (String, ScanPage.RenderKey) -> SessionResources.Lease? = { _, _ -> null },
) : AutoCloseable {
  class Page(
    val id: String,
    val revision: Long,
    private val requested: ScanPage.RenderKey,
    private val automatic: Boolean,
    private val analysis: CompletableFuture<DocumentAnalysis>,
    val source: SessionResources.Lease,
    internal var image: SessionResources.Lease?,
    private val releaseAnalysis: () -> Unit,
  ) : AutoCloseable {
    private val closed = java.util.concurrent.atomic.AtomicBoolean()
    fun key(): ScanPage.RenderKey {
      if (!automatic) return requested
      // FIFO guarantees the already-admitted analysis has settled before this export. Never wait on the worker.
      check(analysis.isDone) { "Analysis must precede export in the serial FIFO." }
      val result = try { analysis.getNow(null) } catch (error: CompletionException) {
        throw ScannerException(ScannerErrorCode.ANALYSIS_FAILED, error.cause ?: error)
      }
      val candidate = result?.candidate?.corners
      val corners = candidate?.takeIf { NativeCornerGeometry.renderIssue(NativeCornerGeometry.coordinates(it)) == null }
        ?: ScanPage.fullFrame()
      return requested.copy(corners = corners)
    }
    override fun close() {
      if (!closed.compareAndSet(false, true)) return
      image?.close(); image = null; source.close(); releaseAnalysis()
    }
  }

  fun files(): List<File> {
    val rendered = HashMap<Pair<String, ScanPage.RenderKey>, SessionResources.Lease>(pages.size)
    return pages.map { page ->
      page.image?.file ?: run {
        val key = page.key()
        val cacheKey = page.source.resource.id to key
        rendered[cacheKey]?.let { return@run it.file }
        leaseCached(page.id, key)?.let { cachedLease ->
          page.image = cachedLease
          rendered[cacheKey] = cachedLease
          return@run cachedLease.file
        }
        val artifact = try { actions.renderSnapshot(page.source, key) }
        catch (error: Throwable) { throw (error as? ScannerException ?: ScannerException(ScannerErrorCode.RENDER_FAILED, error)) }
        try {
          val lease = resources.lease(artifact.image)
          page.image = lease
          rendered[cacheKey] = lease
          lease.file
        } finally {
          resources.remove(artifact.image)
          artifact.thumbnail?.let { resources.remove(it) }
        }
      }
    }
  }

  override fun close() { pages.forEach { it.close() } }
}
