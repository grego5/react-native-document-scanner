package com.margelo.nitro.documentscanner

import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.TextRecognizerOptionsInterface
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.lang.reflect.Proxy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class TextRecognitionOptionsTest {
  private class FakeRecognizerHandle {
    var closedCount = 0
    val client: TextRecognizer = Proxy.newProxyInstance(
      TextRecognizer::class.java.classLoader,
      arrayOf(TextRecognizer::class.java),
    ) { proxy, method, args ->
      when (method.name) {
        "close" -> { closedCount++; null }
        "equals" -> proxy === args?.firstOrNull()
        "hashCode" -> System.identityHashCode(proxy)
        "toString" -> "FakeTextRecognizer"
        else -> throw UnsupportedOperationException(method.name)
      }
    } as TextRecognizer
  }

  private fun fakeOptions(name: String): TextRecognizerOptionsInterface = Proxy.newProxyInstance(
    TextRecognizerOptionsInterface::class.java.classLoader,
    arrayOf(TextRecognizerOptionsInterface::class.java),
  ) { proxy, method, args ->
    when (method.name) {
      "getCreatorClass", "getLoggingLibraryName", "getLoggingLibraryNameForOptionalModule",
      "getModuleId", "getConfigLabel", "getLanguageHint" -> name
      "getIsThickClient" -> true
      "getLoggingEventId", "getLoggingLanguageOption" -> 0
      "getExecutor" -> null
      "equals" -> proxy === args?.firstOrNull()
      "hashCode" -> System.identityHashCode(proxy)
      "toString" -> name
      else -> null
    }
  } as TextRecognizerOptionsInterface

  @Test
  fun defaultsMatchLatinDefaultOptions() {
    var receivedOptions: TextRecognizerOptionsInterface? = null
    val fakeClient = FakeRecognizerHandle().client

    for (options in listOf(
      null,
      TextSessionOptions(null),
      TextSessionOptions(TextRecognitionOptions(null, null)),
      TextSessionOptions(TextRecognitionOptions(AndroidTextRecognitionOptions(null), null)),
    )) {
      receivedOptions = null
      val result = TextRecognizerFactory.create(
        options = options,
        bundledScripts = setOf(TextScript.LATIN),
        clientFactory = {
          receivedOptions = it
          fakeClient
        },
      )
      assertTrue(result is TextRecognizerCreation.Ready)
      assertSame(TextRecognizerOptions.DEFAULT_OPTIONS, receivedOptions)
    }
  }

  @Test
  fun scriptMapsToExpectedMlKitOptionsClass() {
    assertEquals(
      "com.google.mlkit.vision.text.latin.TextRecognizerOptions",
      TextRecognizerFactory.optionsClassNames[TextScript.LATIN],
    )
    assertEquals(
      "com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions",
      TextRecognizerFactory.optionsClassNames[TextScript.CHINESE],
    )
    assertEquals(
      "com.google.mlkit.vision.text.devanagari.DevanagariTextRecognizerOptions",
      TextRecognizerFactory.optionsClassNames[TextScript.DEVANAGARI],
    )
    assertEquals(
      "com.google.mlkit.vision.text.japanese.JapaneseTextRecognizerOptions",
      TextRecognizerFactory.optionsClassNames[TextScript.JAPANESE],
    )
    assertEquals(
      "com.google.mlkit.vision.text.korean.KoreanTextRecognizerOptions",
      TextRecognizerFactory.optionsClassNames[TextScript.KOREAN],
    )

    val allScripts = TextScript.values().toSet()
    for (script in allScripts) {
      var passed: TextRecognizerOptionsInterface? = null
      val fakeClient = FakeRecognizerHandle().client
      val result = TextRecognizerFactory.create(
        options = TextSessionOptions(TextRecognitionOptions(AndroidTextRecognitionOptions(script), null)),
        bundledScripts = allScripts,
        optionsLoader = { requested, _ ->
          fakeOptions(TextRecognizerFactory.optionsClassNames.getValue(requested))
        },
        clientFactory = {
          passed = it
          fakeClient
        },
      )
      assertTrue("Expected Ready for $script", result is TextRecognizerCreation.Ready)
      assertEquals(TextRecognizerFactory.optionsClassNames[script], passed?.configLabel)
    }
  }

  @Test
  fun unbundledScriptFailsWithInputUnsupportedAndNamesScriptAndProperty() {
    for (script in listOf(TextScript.CHINESE, TextScript.DEVANAGARI, TextScript.JAPANESE, TextScript.KOREAN)) {
      var factoryCalled = false
      val result = TextRecognizerFactory.create(
        options = TextSessionOptions(TextRecognitionOptions(AndroidTextRecognitionOptions(script), null)),
        bundledScripts = setOf(TextScript.LATIN),
        clientFactory = {
          factoryCalled = true
          FakeRecognizerHandle().client
        },
      )
      assertTrue("Expected Failed for unbundled $script", result is TextRecognizerCreation.Failed)
      assertTrue("Must never fall back to Latin", !factoryCalled)
      val failure = (result as TextRecognizerCreation.Failed).failure
      assertEquals(ScannerErrorCode.INPUT_UNSUPPORTED, failure.code)
      val message = failure.message
      assertNotNull(message)
      assertTrue("Message should name script '$script': $message", message!!.contains(TextRecognizerFactory.scriptNames.getValue(script)))
      assertTrue("Message should name Gradle property: $message", message.contains("documentScanner.textScripts"))
    }
  }

  @Test
  fun missingClassAtRuntimeFailsWithoutNoClassDefFoundError() {
    // Even if BuildConfig claims Chinese is bundled, a missing class returns null instead of crashing.
    val loaded = TextRecognizerFactory.loadOptions(
      script = TextScript.CHINESE,
      bundledScripts = setOf(TextScript.LATIN, TextScript.CHINESE),
    )
    assertNull(loaded)
  }

  @Test
  fun iosOptionsAreIgnoredOnAndroid() {
    var receivedOptions: TextRecognizerOptionsInterface? = null
    val options = TextSessionOptions(
      TextRecognitionOptions(
        android = null,
        ios = IosTextRecognitionOptions(
          languages = arrayOf("he-IL", "ar-SA"),
          recognitionLevel = TextRecognitionLevel.FAST,
          languageCorrection = true,
        ),
      ),
    )
    val result = TextRecognizerFactory.create(
      options = options,
      bundledScripts = setOf(TextScript.LATIN),
      clientFactory = {
        receivedOptions = it
        FakeRecognizerHandle().client
      },
    )
    assertTrue(result is TextRecognizerCreation.Ready)
    assertSame(TextRecognizerOptions.DEFAULT_OPTIONS, receivedOptions)
  }

  @Test
  fun parseBundledScriptsAlwaysIncludesLatin() {
    assertEquals(setOf(TextScript.LATIN), TextRecognizerFactory.parseBundledScripts(""))
    assertEquals(
      setOf(TextScript.LATIN, TextScript.CHINESE, TextScript.JAPANESE),
      TextRecognizerFactory.parseBundledScripts(" chinese , JAPANESE , unknown "),
    )
  }

  @Test
  fun recognizerLeaseClosesOnceAndDefersCloseWhileInFlight() {
    val handle = FakeRecognizerHandle()
    val lease = TextRecognizerLease(handle.client)
    assertEquals(0, handle.closedCount)
    assertSame(handle.client, lease.use { it })
    // Closing while a read is active defers closing until the read finishes.
    lease.use { client ->
      assertSame(handle.client, client)
      lease.close()
      assertEquals(0, handle.closedCount)
    }
    assertEquals(1, handle.closedCount)
    assertNull(lease.use { it })
    // Repeated close is idempotent.
    lease.close()
    assertEquals(1, handle.closedCount)
  }
}
