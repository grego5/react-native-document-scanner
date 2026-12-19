import { getNativeScanSession, synchronizeSession, type ScanSession } from './ScanSession'
import { callback, getHostComponent } from 'react-native-nitro-modules'
import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react'
import { processColor, type ViewProps } from 'react-native'
import type {
  CropPreset,
  CropDraftPreset,
  DocumentCropEditorMethods,
  DocumentCropEditorProps,
} from './DocumentCropEditor.nitro'
import type { DocumentCorners } from './DocumentScannerProcessor.nitro'
import type { ScannerFailure } from './ScannerFailure'
import { ScannerError, scannerOperation } from './ScannerError'
import DocumentCropEditorViewConfig from '../nitrogen/generated/shared/json/DocumentCropEditorViewConfig.json'

const NativeCropEditor = getHostComponent<
  DocumentCropEditorProps,
  DocumentCropEditorMethods
>('DocumentCropEditorView', () => DocumentCropEditorViewConfig)

export interface CropEditorProps
  extends Omit<DocumentCropEditorProps, 'hybridRef' | 'onError' | 'session' | 'edgeColor' | 'activeEdgeColor'>,
    ViewProps {
  session: ScanSession
  /**
   * Color of the crop's edges and handles, as a React Native color string such as '#ff3b30' or 'rgba(255, 59, 48, 0.8)';
   * defaults to teal. PlatformColor and DynamicColorIOS values are not supported.
   */
  edgeColor?: string
  /**
   * Color of the edges and corner handles a drag moves, as a color string like `edgeColor`; unset, they keep
   * `edgeColor`.
   */
  activeEdgeColor?: string
  onError?: (error: ScannerError) => void
}

/** [color] as a native ARGB number; undefined when unset or unsupported. */
function nativeColor(name: string, color: string | undefined): number | undefined {
  if (color == null) return undefined
  const value = processColor(color)
  if (typeof value === 'number') return value
  if (__DEV__) console.warn(`CropEditor: unsupported ${name} ${JSON.stringify(color)}; using the default.`)
  return undefined
}

/** Native crop editing over a captured photo; see `DocumentCropEditorProps`. */
export interface CropEditorRef {
  submit(): Promise<void>
  getCorners(): Promise<DocumentCorners>
  setPreset(preset: CropPreset): Promise<void>
}

export const CropEditor = forwardRef<CropEditorRef, CropEditorProps>(function CropEditor({
  session,
  pageId,
  filter = 'none',
  rectangle = false,
  edgeColor,
  activeEdgeColor,
  onLoad,
  onPresetChange,
  onError,
  ...props
}: CropEditorProps, ref) {
  // Stable wrappers calling the latest handlers, so new handlers each render do not reach native.
  const handlers = useRef<{
    onLoad?: CropEditorProps['onLoad']
    onError?: CropEditorProps['onError']
    onPresetChange?: CropEditorProps['onPresetChange']
  } | null>(null)
  if (handlers.current === null) {
    handlers.current = { onLoad, onError, onPresetChange }
  }
  useLayoutEffect(() => {
    const current = handlers.current!
    current.onLoad = onLoad
    current.onError = onError
    current.onPresetChange = onPresetChange
  })
  const native = useMemo(
    () => ({
      onPresetChange: callback((preset: CropDraftPreset) => handlers.current?.onPresetChange?.(preset)),
      onLoad: callback((width: number, height: number) => handlers.current?.onLoad?.(width, height)),
      onError: callback((failure: ScannerFailure) => handlers.current?.onError?.(new ScannerError(failure.code))),
    }),
    [],
  )

  const nativeEdgeColor = useMemo(() => nativeColor('edgeColor', edgeColor), [edgeColor])
  const nativeActiveEdgeColor = useMemo(() => nativeColor('activeEdgeColor', activeEdgeColor), [activeEdgeColor])

  const nativeRef = useRef<DocumentCropEditorMethods | null>(null)
  const owner = useRef(session)
  useLayoutEffect(() => { owner.current = session }, [session])
  const setRef = useMemo(() => callback((value: DocumentCropEditorMethods | null) => { nativeRef.current = value }), [])
  useImperativeHandle(ref, () => {
    const view = () => {
      if (!nativeRef.current) throw new ScannerError('input/invalid')
      return nativeRef.current
    }
    return {
      submit: async () => {
        const session = owner.current
        await scannerOperation(() => view().submitResult(), 'input/invalid')
        synchronizeSession(session)
      },
      getCorners: () => scannerOperation(() => view().getCornersResult(), 'input/invalid'),
      setPreset: (preset: CropPreset) => scannerOperation(() => view().setPresetResult(preset), 'input/invalid').then(() => {}),
    }
  }, [])
  return (
    <NativeCropEditor
      {...props}
      session={getNativeScanSession(session)}
      pageId={pageId}
      hybridRef={setRef}
      filter={filter}
      rectangle={rectangle}
      edgeColor={nativeEdgeColor}
      activeEdgeColor={nativeActiveEdgeColor}
      onPresetChange={native.onPresetChange}
      onLoad={native.onLoad}
      onError={native.onError}
    />
  )
})
