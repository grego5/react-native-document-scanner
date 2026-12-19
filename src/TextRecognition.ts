import { ScannerError } from './ScannerError'
import type { TextRecognitionLevel, TextRecognitionOptions, TextScript } from './TextSession.nitro'

const VALID_TEXT_SCRIPTS: Record<TextScript, true> = {
  latin: true,
  chinese: true,
  devanagari: true,
  japanese: true,
  korean: true,
}
const VALID_TEXT_RECOGNITION_LEVELS: Record<TextRecognitionLevel, true> = {
  fast: true,
  accurate: true,
}

/** Throws `input/invalid` for a script or recognition level outside the known values, which native cannot take. */
export function validateTextRecognition(recognition?: TextRecognitionOptions): void {
  const script = recognition?.android?.script
  if (script !== undefined && (typeof script !== 'string' || !Object.prototype.hasOwnProperty.call(VALID_TEXT_SCRIPTS, script))) {
    throw new ScannerError('input/invalid')
  }
  const level = recognition?.ios?.recognitionLevel
  if (level !== undefined && (typeof level !== 'string' || !Object.prototype.hasOwnProperty.call(VALID_TEXT_RECOGNITION_LEVELS, level))) {
    throw new ScannerError('input/invalid')
  }
}
