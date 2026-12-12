package com.margelo.nitro.documentscanner

import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.TextRecognizerOptionsInterface
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.util.Locale

internal sealed class TextRecognizerCreation {
  class Ready(val recognizer: TextRecognizer) : TextRecognizerCreation()
  class Failed(val failure: ScannerFailure) : TextRecognizerCreation()
}

/**
 * Resolves Android text recognition options into a session-owned ML Kit [TextRecognizer].
 * Latin is always bundled and uses [TextRecognizerOptions.DEFAULT_OPTIONS]. Non-Latin scripts
 * are opt-in via `documentScanner.textScripts` in `gradle.properties`; requesting an unbundled
 * script fails with `input/unsupported` instead of crashing or falling back to Latin.
 */
internal object TextRecognizerFactory {
  private const val GRADLE_PROPERTY = "documentScanner.textScripts"

  internal val scriptNames: Map<TextScript, String> = mapOf(
    TextScript.LATIN to "latin",
    TextScript.CHINESE to "chinese",
    TextScript.DEVANAGARI to "devanagari",
    TextScript.JAPANESE to "japanese",
    TextScript.KOREAN to "korean",
  )

  internal val optionsClassNames: Map<TextScript, String> = mapOf(
    TextScript.LATIN to "com.google.mlkit.vision.text.latin.TextRecognizerOptions",
    TextScript.CHINESE to "com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions",
    TextScript.DEVANAGARI to "com.google.mlkit.vision.text.devanagari.DevanagariTextRecognizerOptions",
    TextScript.JAPANESE to "com.google.mlkit.vision.text.japanese.JapaneseTextRecognizerOptions",
    TextScript.KOREAN to "com.google.mlkit.vision.text.korean.KoreanTextRecognizerOptions",
  )

  internal fun parseBundledScripts(raw: String): Set<TextScript> {
    val byName = scriptNames.entries.associate { (script, name) -> name to script }
    val parsed = raw.split(",")
      .mapNotNull { byName[it.trim().lowercase(Locale.ROOT)] }
      .toMutableSet()
    parsed += TextScript.LATIN
    return parsed
  }

  internal fun resolveScript(options: TextSessionOptions?): TextScript =
    options?.recognition?.android?.script ?: TextScript.LATIN

  internal fun unsupportedScriptFailure(script: TextScript): ScannerFailure {
    val name = scriptNames.getValue(script)
    return ScannerFailure(
      ScannerErrorCode.INPUT_UNSUPPORTED,
      "Android text recognition script '$name' is not bundled. Add '$name' to $GRADLE_PROPERTY in gradle.properties (for example: $GRADLE_PROPERTY=latin,$name).",
    )
  }

  internal fun loadOptions(
    script: TextScript,
    bundledScripts: Set<TextScript> = parseBundledScripts(BuildConfig.BUNDLED_TEXT_SCRIPTS),
    classLoader: ClassLoader = TextRecognizerFactory::class.java.classLoader
      ?: ClassLoader.getSystemClassLoader(),
  ): TextRecognizerOptionsInterface? {
    if (script == TextScript.LATIN) return TextRecognizerOptions.DEFAULT_OPTIONS
    if (script !in bundledScripts) return null
    val builderClassName = "${optionsClassNames.getValue(script)}\$Builder"
    return try {
      val builderClass = Class.forName(builderClassName, true, classLoader)
      val builder = builderClass.getDeclaredConstructor().newInstance()
      builderClass.getMethod("build").invoke(builder) as TextRecognizerOptionsInterface
    } catch (_: ClassNotFoundException) {
      null
    } catch (_: LinkageError) {
      null
    }
  }

  internal fun create(
    options: TextSessionOptions?,
    bundledScripts: Set<TextScript> = parseBundledScripts(BuildConfig.BUNDLED_TEXT_SCRIPTS),
    optionsLoader: (TextScript, Set<TextScript>) -> TextRecognizerOptionsInterface? = { script, bundled ->
      loadOptions(script, bundled)
    },
    clientFactory: (TextRecognizerOptionsInterface) -> TextRecognizer = { TextRecognition.getClient(it) },
  ): TextRecognizerCreation {
    val script = resolveScript(options)
    val recognizerOptions = optionsLoader(script, bundledScripts)
      ?: return TextRecognizerCreation.Failed(unsupportedScriptFailure(script))
    return try {
      TextRecognizerCreation.Ready(clientFactory(recognizerOptions))
    } catch (_: LinkageError) {
      TextRecognizerCreation.Failed(unsupportedScriptFailure(script))
    } catch (error: Throwable) {
      ScannerLog.e("RNDocumentScannerText", "ML Kit text recognition failed to start for ${scriptNames.getValue(script)}", error)
      TextRecognizerCreation.Failed(ScannerFailure(ScannerErrorCode.FEATURE_UNSUPPORTED, null))
    }
  }

  private val sharedRecognizers = HashMap<TextScript, TextRecognizerCreation>()

  @Synchronized
  internal fun shared(script: TextScript): TextRecognizerCreation =
    sharedRecognizers.getOrPut(script) {
      create(TextSessionOptions(TextRecognitionOptions(AndroidTextRecognitionOptions(script), null)))
    }
}
