const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

// Execute the real pure adapters with injected native/filesystem boundaries; no React Native runtime is required.
function load(relative, imports = {}, clock = Date, dev = true) {
  const source = readFileSync(path.join(__dirname, '..', relative), 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const requireImport = (name) => {
    if (Object.hasOwn(imports, name)) return imports[name]
    throw new Error(`Unexpected dependency: ${name}`)
  }
  new Function('module', 'exports', 'require', 'Date', '__DEV__', code)(module, module.exports, requireImport, clock, dev)
  return module.exports
}

const errors = load('src/ScannerError.ts')
const textRecognition = load('src/TextRecognition.ts', { './ScannerError': errors })
const sessionAdapter = load('src/ScanSession.ts', { './ScannerError': errors, './TextRecognition': textRecognition })
const selectionGesture = load('src/TextSelectionGesture.ts')

test('a typed native failure becomes a rejected ScannerError with a stable code', async () => {
  await assert.rejects(errors.scannerOperation(async () => ({ code: 'capture/focus-timeout' }), 'capture/failed'),
    (error) => error instanceof errors.ScannerError && error.code === 'capture/focus-timeout' &&
      error.message === 'capture/focus-timeout')
})

test('unfinished platform operations preserve the unsupported failure code', async () => {
  await assert.rejects(errors.scannerOperation(async () => ({ code: 'feature/unsupported' }), 'capture/failed'),
    (error) => error instanceof errors.ScannerError && error.code === 'feature/unsupported')
  assert.throws(() => errors.unwrapScannerResult({ code: 'feature/unsupported' }),
    (error) => error instanceof errors.ScannerError && error.code === 'feature/unsupported')
})

test('unexpected asynchronous and synchronous bridge failures retain their cause', async () => {
  const original = new Error('Platform diagnostic should not become display copy')
  const check = (error) => error instanceof errors.ScannerError && error.code === 'analysis/failed' && error.cause === original
  await assert.rejects(errors.scannerOperation(() => { throw original }, 'analysis/failed'), check)
  await assert.rejects(errors.scannerOperation(async () => { throw original }, 'analysis/failed'), check)
  assert.throws(() => errors.scannerValue(() => { throw original }, 'analysis/failed'), check)
})

test('utility facade keeps typed sample controls separate from explicit session lifetimes', async () => {
  let folder = { collecting: false }
  const calls = []
  const native = {
    pickSampleFolderResult: async () => ({ code: 'permission/request-failed' }),
    getSampleFolder: () => folder,
    setSampleFolder: (uri) => { calls.push(['folder', uri]); folder = { uri, collecting: false } },
    setSampleCollection: (on) => { calls.push(['collect', on]); folder = { ...folder, collecting: on } },
    clearSampleFolder: () => { folder = { collecting: false } },
    copyText: (text) => { calls.push(['copy', text]) },
    setDiagnosticsEnabled: (on) => { calls.push(['diagnostics', on]) },
    exportDiagnosticsResult: async () => ({ uri: 'file:///diagnostics.txt' }),
  }
  const { DocumentScanner } = load('src/index.ts', {
    'react-native': { Platform: { OS: 'android' } },
    './Processor': { nativeProcessor: native },
    './TextRecognition': textRecognition, './ScannerError': errors, './ScanSession': sessionAdapter,
    './DocumentScanner': {}, './DocumentCropEditor': {}, './ImageViewer': {}, './ImagePager': {}, './PageThumbnail': {}, './CameraPermission': {}, './TextCamera': {}, './TextSelection': {}, './TextSession': {},
  })
  DocumentScanner.setSampleFolder('file:///samples')
  DocumentScanner.setSampleCollection(true)
  assert.deepEqual(DocumentScanner.getSampleFolder(), { uri: 'file:///samples', collecting: true })
  await assert.rejects(DocumentScanner.pickSampleFolder(), (error) => error instanceof errors.ScannerError && error.code === 'permission/request-failed')
  DocumentScanner.clearSampleFolder()
  assert.deepEqual(DocumentScanner.getSampleFolder(), { collecting: false })
  DocumentScanner.copyText('SN-42')
  DocumentScanner.setDiagnosticsEnabled(true)
  assert.deepEqual(await DocumentScanner.exportDiagnostics(), { uri: 'file:///diagnostics.txt' })
  assert.deepEqual(calls, [['folder', 'file:///samples'], ['collect', true], ['copy', 'SN-42'], ['diagnostics', true]])
  assert.deepEqual(Object.keys(DocumentScanner).sort(), [
    'clearSampleFolder', 'copyText', 'createSession', 'createTextSession', 'exportDiagnostics', 'getSampleFolder', 'pickSampleFolder',
    'setDiagnosticsEnabled', 'setSampleCollection', 'setSampleFolder', 'waitForCornerDetectionModel',
  ].sort())
})

test('the module waits for the shared corner model with typed results', async () => {
  let result
  const { DocumentScanner } = load('src/index.ts', {
    'react-native': { Platform: { OS: 'android' } },
    './Processor': { nativeProcessor: { waitForCornerDetectionModelResult: async () => result } },
    './TextRecognition': textRecognition, './ScannerError': errors, './ScanSession': sessionAdapter,
    './DocumentScanner': {}, './DocumentCropEditor': {}, './ImageViewer': {}, './ImagePager': {}, './PageThumbnail': {}, './CameraPermission': {}, './TextCamera': {}, './TextSelection': {}, './TextSession': {},
  })
  result = true
  assert.equal(await DocumentScanner.waitForCornerDetectionModel(), true)
  result = false
  assert.equal(await DocumentScanner.waitForCornerDetectionModel(), false)
  result = { code: 'model/load-failed' }
  await assert.rejects(DocumentScanner.waitForCornerDetectionModel(),
    (error) => error instanceof errors.ScannerError && error.code === 'model/load-failed')
  result = { code: 'model/superseded' }
  await assert.rejects(DocumentScanner.waitForCornerDetectionModel(),
    (error) => error instanceof errors.ScannerCancellation && error.code === 'model/superseded')
})

test('iOS defers sample collection with stable typed failures and idempotent disable', async () => {
  const calls = []
  const native = {
    pickSampleFolderResult: async () => ({ code: 'feature/unsupported' }),
    getSampleFolder: () => ({ collecting: false }),
    setSampleFolder: (uri) => { calls.push(['folder', uri]) },
    setSampleCollection: (on) => { calls.push(['collect', on]) },
    clearSampleFolder: () => { calls.push(['clear']) },
  }
  const { DocumentScanner } = load('src/index.ts', {
    'react-native': { Platform: { OS: 'ios' } },
    './Processor': { nativeProcessor: native },
    './TextRecognition': textRecognition, './ScannerError': errors, './ScanSession': sessionAdapter,
    './DocumentScanner': {}, './DocumentCropEditor': {}, './ImageViewer': {}, './ImagePager': {}, './PageThumbnail': {}, './CameraPermission': {}, './TextCamera': {}, './TextSelection': {}, './TextSession': {},
  })
  const unsupported = (error) => error instanceof errors.ScannerError && error.code === 'feature/unsupported'
  assert.throws(() => DocumentScanner.setSampleFolder('file:///samples'), unsupported)
  assert.throws(() => DocumentScanner.setSampleCollection(true), unsupported)
  await assert.rejects(DocumentScanner.pickSampleFolder(), unsupported)
  DocumentScanner.setSampleCollection(false)
  DocumentScanner.setSampleCollection(false)
  DocumentScanner.clearSampleFolder()
  DocumentScanner.clearSampleFolder()
  assert.deepEqual(DocumentScanner.getSampleFolder(), { collecting: false })
  assert.deepEqual(calls, [['collect', false], ['collect', false], ['clear'], ['clear']])
})

function pdfFixture() {
  const files = new Map()
  let now = 2_000_000_000_000
  class FakeFile {
    constructor(directory, name) { this.name = name; this.uri = `file:///cache/exports/${name}` }
    get exists() { return files.has(this.name) }
    delete() { files.delete(this.name) }
  }
  class FakeDirectory {
    constructor(parent, name) { this.name = name; this.uri = `file:///cache/exports/${name}` }
    create() { if (this.name !== 'document-scanner-exports') files.set(this.name, this) }
    get exists() { return this.name === 'document-scanner-exports' || files.has(this.name) }
    list() { return [...files.values()] }
    delete() { files.delete(this.name) }
  }
  const api = { Directory: FakeDirectory, File: FakeFile, Paths: { cache: 'file:///cache' } }
  class Clock extends Date { static now() { return now } }
  return {
    load: () => load('example/lib/pdfExports.ts', { 'expo-file-system': api }, Clock),
    add: (name) => { const file = new FakeFile(null, name); files.set(name, file); return file },
    files,
    now: () => now,
    advance: (time) => { now += time },
  }
}

test('repeated exports and a new launch never reuse a previous share path', () => {
  const fixture = pdfFixture()
  const firstLaunch = fixture.load()
  const first = firstLaunch.newPdfExport()
  fixture.add(first.name)
  const second = firstLaunch.newPdfExport()
  fixture.add(second.name)
  const nextLaunch = fixture.load().newPdfExport()
  assert.notEqual(first.uri, second.uri)
  assert.notEqual(nextLaunch.uri, first.uri)
  assert.notEqual(nextLaunch.uri, second.uri)
  assert.equal(fixture.files.size, 2)
})

test('PDF cleanup retains recent shares and touches only recognized expired exports', () => {
  const fixture = pdfFixture()
  const day = 24 * 60 * 60 * 1000
  const recent = fixture.add(`scan-${fixture.now() - day}-1.pdf`)
  const expired = fixture.add(`scan-${fixture.now() - 8 * day}-2.pdf`)
  const future = fixture.add(`scan-${fixture.now() + day}-3.pdf`)
  fixture.add('unrelated.pdf')
  fixture.load().removeOldPdfExports()
  assert.equal(fixture.files.has(recent.name), true)
  assert.equal(fixture.files.has(expired.name), false)
  assert.equal(fixture.files.has(future.name), true)
  assert.equal(fixture.files.has('unrelated.pdf'), true)
})


test('image exports use unique host directories and share seven-day retention without touching sessions', () => {
  const f = pdfFixture(); const exports = f.load(); const first = exports.newImageExport()
  const second = exports.newImageExport(); const third = f.load().newImageExport()
  assert.equal(new Set([first.uri, second.uri, third.uri]).size, 3)
  f.add('session-active'); f.add('unrelated.jpg')
  exports.removeOldPdfExports()
  assert.equal(f.files.has(first.name), true)
  f.advance(8 * 24 * 60 * 60 * 1000)
  exports.removeOldPdfExports()
  assert.equal(f.files.has(first.name), false)
  assert.equal(f.files.has(second.name), false)
  assert.equal(f.files.has(third.name), false)
  assert.equal(f.files.has('session-active'), true)
  assert.equal(f.files.has('unrelated.jpg'), true)
})

const appModel = load('example/lib/scanSession.ts')
function appSession() {
  let snapshot = { version: 0, closed: false, pageIds: [], pages: {} }
  const active = new Set()
  const all = []
  const calls = []
  const native = {
    getSession: () => snapshot,
    subscribe(listener) { active.add(listener); all.push(listener); return () => active.delete(listener) },
    close: async () => { calls.push(['close']) },
    setDocumentCrop: async (...args) => { calls.push(['corners', ...args]) },
    setFilter: async (...args) => { calls.push(['filter', ...args]) },
    setShadowRemoval: async (...args) => { calls.push(['shadow', ...args]) },
    removePage: async (id) => {
      calls.push(['remove', id])
      const pages = { ...snapshot.pages }; delete pages[id]
      snapshot = { ...snapshot, pages, pageIds: snapshot.pageIds.filter(p => p !== id) }
      for (const listener of active) listener()
    },
  }
  return { native, calls, active, all,
    publish(pages, version = snapshot.version + 1) {
      snapshot = { version, closed: false, pageIds: [...snapshot.pageIds.filter(id => Object.hasOwn(pages, id)), ...Object.keys(pages).filter(id => !snapshot.pageIds.includes(id))], pages }
      for (const listener of active) listener()
    },
  }
}
function appPage(id) {
  return { id, revision: 1, readyRevision: 1, ready: true, analyzing: false, rendering: false,
    corners: FULL_SESSION_CORNERS, options: { filter: 'none', removeShadows: true } }
}
function uiFixture(owner = appSession()) {
  let resets = 0
  const slots = []; let cursor = 0; let effects = []; let dependencies = []
  const { useScanReview } = load('example/hooks/useScanReview.ts', {
    react: {
      useReducer(reducer, initial) {
        const i = cursor++
        slots[i] ??= { state: initial, reducer, dispatch: action => { slots[i].state = slots[i].reducer(slots[i].state, action) } }
        slots[i].reducer = reducer
        return [slots[i].state, slots[i].dispatch]
      },
      useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], value => { slots[i] = value }] },
      useRef(initial) { const i = cursor++; slots[i] ??= { current: initial }; return slots[i] },
      useSyncExternalStore(subscribe, read) { return read() },
      useCallback(fn, deps) {
        const i = cursor++
        const prev = dependencies[i]
        if (!prev || !deps || prev.length !== deps.length || prev.some((v, idx) => !Object.is(v, deps[idx]))) {
          dependencies[i] = deps
          slots[i] = fn
        }
        return slots[i]
      },
      useMemo(fn, deps) {
        const i = cursor++
        const prev = dependencies[i]
        if (!prev || !deps || prev.length !== deps.length || prev.some((v, idx) => !Object.is(v, deps[idx]))) {
          dependencies[i] = deps
          slots[i] = fn()
        }
        return slots[i]
      },
      useLayoutEffect(effect) { effects.push(effect) },
      useEffect(effect, deps) { const i = cursor++; if (!deps || dependencies[i] !== deps[0]) { dependencies[i] = deps?.[0]; effects.push(effect) } },
    },
    'react-native': { Alert: { alert() {} } }, '../lib/errorMessage': { errorMessage: String }, '../lib/scanSession': appModel,
  })
  const render = () => { cursor = 0; const ui = useScanReview(owner.native, () => { resets++ }); const pending = effects; effects = []; pending.forEach(fn => fn()); return ui }
  return { owner, render, get resets() { return resets } }
}

test('React scan UI selects captures immediately and reconciles membership without duplicates', () => {
  const f = uiFixture(); f.owner.publish({ first: appPage('first') }); f.render()
  f.owner.publish({ first: appPage('first'), new: appPage('new') })
  f.render().reviewCapture('new')
  assert.deepEqual(f.render().pageIds, ['first', 'new'])
  assert.equal(f.render().selectedId, 'new')
  f.owner.publish({ first: appPage('first'), new: appPage('new') }); f.render()
  assert.deepEqual(f.render().pageIds, ['first', 'new'])
  f.owner.publish({ new: appPage('new') }); f.render()
  assert.deepEqual(f.render().pageIds, ['new'])
})

test('membership changes reconcile selection and review before returning native view props', () => {
  const f = uiFixture()
  f.owner.publish({ a: appPage('a'), b: appPage('b') })
  f.render().reviewCapture('b')
  f.owner.publish({ a: appPage('a') })
  const ui = f.render()
  assert.deepEqual(ui.pageIds, ['a'])
  assert.equal(ui.selectedId, 'a')
  assert.equal(ui.screen.type, 'summary')
  f.owner.publish({})
  assert.equal(f.render().selectedId, null)
})

test('useScanReview preserves callback identity and deletePage selects next, previous, or null without copying', async () => {
  const f = uiFixture()
  f.owner.publish({ a: appPage('a'), b: appPage('b'), c: appPage('c') })
  const firstRender = f.render()
  assert.equal(firstRender.selectedId, 'a')
  assert.equal(firstRender.selectedIndex, 0)
  // Deleting a non-selected page keeps current selection.
  firstRender.deletePage('c')
  await Promise.resolve(); await Promise.resolve()
  f.owner.publish({ a: appPage('a'), b: appPage('b') })
  const afterNonSelected = f.render()
  assert.equal(afterNonSelected.selectedId, 'a')
  assert.equal(afterNonSelected.select, firstRender.select)
  assert.equal(afterNonSelected.deletePage, firstRender.deletePage)
  // Deleting first (selected) selects next page ('b').
  afterNonSelected.deletePage('a')
  await Promise.resolve(); await Promise.resolve()
  f.owner.publish({ b: appPage('b'), d: appPage('d') })
  let ui = f.render()
  assert.equal(ui.selectedId, 'b')
  // Select last ('d') and delete it -> selects previous ('b').
  ui.select('d')
  ui = f.render()
  assert.equal(ui.selectedId, 'd')
  assert.equal(ui.selectedIndex, 1)
  ui.deletePage('d')
  await Promise.resolve(); await Promise.resolve()
  f.owner.publish({ b: appPage('b') })
  ui = f.render()
  assert.equal(ui.selectedId, 'b')
  // Delete only remaining page -> selects null and returns to camera.
  ui.deletePage('b')
  await Promise.resolve(); await Promise.resolve()
  f.owner.publish({})
  ui = f.render()
  assert.equal(ui.selectedId, null)
  assert.equal(ui.screen.type, 'camera')
})

test('deletePage keeps the pre-delete neighbor even when native publishes removal before the promise resolves', async () => {
  const f = uiFixture()
  f.owner.publish({ a: appPage('a'), b: appPage('b'), c: appPage('c') })
  f.render().select('b')
  let ui = f.render()
  assert.equal(ui.selectedId, 'b')
  const originalRemove = f.owner.native.removePage
  let resolveRemove
  f.owner.native.removePage = (id) => new Promise((resolve) => {
    void originalRemove(id)
    // Native publishes the removal and React reconciles selection to the first remaining page ('a') before resolve.
    f.owner.publish({ a: appPage('a'), c: appPage('c') })
    const mid = f.render()
    assert.equal(mid.selectedId, 'a')
    resolveRemove = resolve
  })
  ui.deletePage('b')
  resolveRemove()
  await Promise.resolve(); await Promise.resolve()
  ui = f.render()
  assert.equal(ui.selectedId, 'c')
})

test('React scan UI keeps crop drafts native and persists saved filter and shadow edits', async () => {
  const f = uiFixture(); f.owner.publish({ p: appPage('p') }); f.render()
  f.render().reviewCapture('p')
  f.render().startCrop(); f.render().cancelCrop()
  assert.deepEqual(f.owner.calls, [])
  let submissions = 0
  f.render().startCrop(); f.render().submitCrop({ submit: async () => { submissions++ } })
  await Promise.resolve()
  assert.equal(submissions, 1)
  assert.deepEqual(f.owner.calls, [])
  await new Promise(setImmediate)
  f.render().setFilter('grayscale'); await Promise.resolve(); await Promise.resolve()
  f.render().setShadowRemoval(false)
  assert.deepEqual(f.owner.calls, [['filter', 'p', 'grayscale'], ['shadow', 'p', false]])
  await Promise.resolve(); await Promise.resolve()
  f.render().navigate('camera')
  assert.equal(f.render().screen.type, 'camera')
})

test('React export UX lock rejects immediate overlap and unlocks after failure', async () => {
  const f = uiFixture(); let finish
  const first = f.render().run(() => new Promise(resolve => { finish = resolve }))
  let overlap = false
  await f.render().run(async () => { overlap = true })
  assert.equal(overlap, false); assert.equal(f.render().working, true)
  f.render().reset(); assert.equal(f.resets, 0)
  finish(); await first
  await assert.rejects(f.render().run(async () => { throw Error('failed') }))
  assert.equal(f.render().working, false)
  f.render().reset(); assert.equal(f.resets, 1)
})

const nodes = (tree) => !tree || typeof tree !== 'object' ? [] :
  [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)]
const jsx = (type, props) => ({ type, props })
test('saved camera modes migrate while other settings survive', () => {
  let saved
  class File {
    get exists() { return true }
    textSync() { return JSON.stringify(saved) }
  }
  const { loadSettings } = load('example/lib/settings.ts', { 'expo-file-system': { File, Paths: { document: '' } } })
  for (const [oldMode, mode] of [['scanner', 'document'], ['camera', 'photo'], ['document', 'document'], ['photo', 'photo'], ['unknown', 'document'], [5, 'document']]) {
    saved = { mode: oldMode, lowQualityControl: false, highResolutionPhoto: true }
    assert.deepEqual(loadSettings({ mode: 'document', lowQualityControl: true, highResolutionPhoto: false }),
      { mode, lowQualityControl: false, highResolutionPhoto: true })
  }
  saved = { squareFrame: true, adaptiveDetection: true, squareAspectRatio: false, qualityGate: false }
  assert.deepEqual(loadSettings({ squareAspectRatio: false, inferenceThrottling: false, lowQualityControl: true }),
    { squareAspectRatio: false, inferenceThrottling: true, lowQualityControl: false })
})

test('camera options require confirmed support for ZSL and low light boost', () => {
  const { OptionsPanel, DEFAULT_TUNING } = load('example/components/OptionsPanel.tsx', {
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-native': { Alert: {}, Platform: { OS: 'android' }, Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View' },
    'react-native-document-scanner': {},
    '../lib/errorMessage': { errorMessage: String },
    '../styles': { styles: {} },
    './PrimaryButton': { PrimaryButton: 'PrimaryButton' },
  })
  for (const support of [undefined, false, true]) {
    const cameraFeatures = support === undefined ? undefined :
      { zeroShutterLagSupported: support, lowLightBoostSupported: support }
    let tuning = { ...DEFAULT_TUNING, captureMode: 'quality' }
    const grid = nodes(OptionsPanel({
      cameraFeatures, tuning, onChange: update => { tuning = update(tuning) },
    })).find(node => node.type?.name === 'OptionGrid')
    const options = grid.props.options
    options.find(option => option.label === 'Capture').next()
    assert.equal(tuning.captureMode, support ? 'zsl' : 'latency')
    assert.equal(Boolean(options.find(option => option.label === 'Low light boost').disabled), !support)
  }
})

function reviewComponent({ platform = 'android', useState = initial => [initial, () => {}], usePhotoActions = () => ({}) } = {}) {
  return load('example/components/ReviewPanel.tsx', {
    '../lib/errorMessage': { errorMessage: () => 'error' },
    '../lib/diagnostics': { cyclePhotoMark: () => {}, diagnosticsAvailable: false, photoMark: () => undefined },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'react': {
      memo: (component) => component,
      useState,
      useRef: (initial) => ({ current: initial ?? { setPreset: async () => {} } }),
      useCallback: (callback) => callback,
      useMemo: (fn) => fn(),
      useEffect: () => {},
      useLayoutEffect: (fn) => fn(),
    },
    'react-native': {
      Alert: { alert() {} },
      Animated: { Value: class { setValue() {} }, View: 'AnimatedView', timing: () => ({ start() {} }), parallel: () => ({ start() {} }) },
      Platform: { OS: platform },
      Pressable: 'Pressable',
      StyleSheet: { absoluteFill: {} },
      Text: 'Text',
      TextInput: 'TextInput',
      View: 'View',
    },
    'react-native-document-scanner': { CropEditor: 'CropEditor', ImagePager: 'ImagePager' },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    '../lib/scanSession': appModel,
    '../styles': { styles: {}, colors: {} }, '../hooks/usePhotoActions': { usePhotoActions },
    '../hooks/usePageTextSearch': {
      usePageTextSearch: () => ({
        open: false, query: '', submittedQuery: '', scanning: false, progress: 0, scanBand: undefined,
        matches: [], matchIndex: 0, activeMatch: undefined, setQuery: () => {}, openSearch: () => {},
        closeSearch: () => {}, runSearch: () => {}, jumpToMatch: () => {},
      }),
    },
    './PageSearchOverlay': { PageSearchOverlay: 'PageSearchOverlay' },
    './SheetModal': { SheetModal: 'SheetModal' }, './ExportSheet': { ExportSheet: 'ExportSheet' },
    './PageStrip': { PageStrip: 'PageStrip' }, './ActionButton': { ActionButton: 'ActionButton' },
    './PrimaryButton': { PrimaryButton: 'PrimaryButton' },
  }).ReviewPanel
}
test('iOS keeps the export presenter mounted until the admitted native action settles', async () => {
  for (const platform of ['ios', 'android']) {
    const ui = uiFixture()
    ui.owner.publish({ p: appPage('p') })
    ui.render().navigate('summary')
    const state = []
    let cursor = 0
    let finish
    const nativeShare = new Promise(resolve => { finish = resolve })
    let pending
    let shares = 0
    const ReviewPanel = reviewComponent({
      platform,
      useState(initial) {
        const index = cursor++
        state[index] ??= initial
        return [state[index], value => { state[index] = value }]
      },
      usePhotoActions: (_, run) => ({
        sharePdf: () => {
          pending = run(() => {
            shares++
            return nativeShare
          })
        },
      }),
    })
    const render = () => {
      cursor = 0
      const preview = ReviewPanel({ visible: true, session: ui.render() }).props.children[0]
      return nodes(preview.type(preview.props))
    }
    const exportModal = () => render().find(node => node.type === 'SheetModal' && node.props.children?.type === 'ExportSheet')
    const openExport = render().find(node => node.type === 'ActionButton' && node.props.label === 'Export')
    assert.equal(openExport.props.disabled, false)
    openExport.props.onPress()
    const openModal = exportModal()
    assert.equal(openModal.props.visible, true)
    const share = openModal.props.children.props.onSharePdf
    share({})
    const admitted = pending
    share({})
    assert.equal(shares, 1)
    await pending
    const busyModal = exportModal()
    assert.equal(busyModal.props.visible, platform === 'ios')
    assert.equal(busyModal.props.children.props.disabled, true)
    busyModal.props.onClose()
    assert.equal(exportModal().props.visible, platform === 'ios')
    finish()
    await admitted
    assert.equal(exportModal().props.visible, false)
    assert.equal(ui.render().working, false)
  }
})
test('photo sessions select rectangle crop and document sessions do not', () => {
  const ReviewPanel = reviewComponent()
  const session = { native: {}, screen: { type: 'review', pageId: 'p', cropping: true } }
  const props = { visible: true, session, sampling: false }
  const crop = (rectangle) => ReviewPanel({ ...props, rectangle }).props.children[1]
  assert.equal(crop(true).props.rectangle, true)
  assert.equal(crop(false).props.rectangle, false)
})
test('review retains its ID pager under crop, uses page IDs and native crop presets without preview handoff state', () => {
  const ReviewPanel = reviewComponent()
  const review = { type: 'review', pageId: 'p', origin: 'capture', cropping: false }
  const page = { ...appPage('p'), ready: false, analyzing: true }
  let submitted
  const session = { screen: review, native: {}, page, selectedId: 'p', pageIds: ['p'], select() {},
    cancelCrop: () => { submitted = false }, submitCrop: () => { submitted = true }, run: async fn => fn() }
  const props = { visible: true, session, sampling: true, rectangle: false }
  const render = () => {
    const preview = ReviewPanel(props).props.children[0]
    return preview.type(preview.props)
  }
  const immediatelyVisible = render(true)
  assert.equal(immediatelyVisible.props.pointerEvents, 'auto')
  assert.equal(nodes(immediatelyVisible).find(n => n.type === 'ImagePager').props.selectedPageId, 'p')
  const inFlight = nodes(render(false))
  assert.equal(inFlight.find(n => n.props?.label === 'Export').props.disabled, true)
  for (const label of ['Shadow', 'Crop', 'Filter · Original']) {
    assert.equal(inFlight.find(n => n.props?.label === label).props.disabled, false, `${label} accepts pending native work`)
  }
  assert.equal(inFlight.find(n => n.props?.label === 'Sample'), undefined, 'sampling belongs to the crop screen')
  page.ready = true
  assert.equal(nodes(render(false)).find(n => n.props?.label === 'Export').props.disabled, false)
  const hidden = ReviewPanel({ ...props, visible: false })
  assert.equal(hidden.props.pointerEvents, 'none')
  const retained = hidden.props.children[0]
  assert.equal(nodes(retained.type(retained.props)).find(n => n.type === 'ImagePager').props.pageIds, undefined)
  review.cropping = true
  const automatic = { ...FULL_SESSION_CORNERS, topLeft: { x: .1, y: .1 } }
  page.analysis = { candidate: { corners: automatic } }
  const crop = ReviewPanel(props)
  assert.equal(crop.props.children[0].type, retained.type)
  assert.equal(crop.props.children[0].props.visible, false)
  const cropScreen = () => crop.props.children[1].type(crop.props.children[1].props)
  assert.equal(nodes(cropScreen()).find(n => n.props?.label === 'Sample').props.disabled, true)
  page.analyzing = false
  const editor = cropScreen()
  assert.equal(nodes(editor).find(n => n.props?.label === 'Sample').props.disabled, false,
    'sampling waits for analysis, not rendering')
  assert.equal(nodes(editor).find(n => n.type === 'CropEditor').props.pageId, 'p')
  nodes(editor).find(n => n.props?.label === 'No crop').props.onPress()
  assert.equal('corners' in nodes(editor).find(n => n.type === 'CropEditor').props, false)
  nodes(editor).find(n => n.props?.label === 'Auto crop').props.onPress()
  assert.equal('onCornersChange' in nodes(editor).find(n => n.type === 'CropEditor').props, false)
  nodes(editor).find(n => n.props?.label === 'Cancel').props.onPress()
  assert.equal(submitted, false)
  nodes(editor).find(n => n.props?.label === 'Submit').props.onPress()
  assert.equal(submitted, true)
})

test('gallery and share use session ID exports, preserve order, and report permission/storage/share failures', async () => {
  let permission = { granted: true }; let failure; let alert
  const calls = []
  const session = {
    exportImages: async (dir) => { calls.push(['images', dir]); if (failure === 'export') throw Error('storage'); return ['file:///b.png', 'file:///a.jpg'] },
    createPdf: async (options) => { calls.push(['pdf', options]); return 'file:///scan.pdf' },
  }
  const { usePhotoActions } = load('example/hooks/usePhotoActions.ts', {
    'react-native': { Alert: { alert: (...args) => { alert = args } } },
    'expo-media-library': { usePermissions: () => [permission, async () => permission],
      Asset: { create: async (uri) => { calls.push(['gallery', uri]); if (failure === 'gallery') throw Error('gallery') } } },
    'expo-sharing': { shareAsync: async (...args) => { calls.push(['share', ...args]); if (failure === 'share') throw Error('share') } },
    '../lib/errorMessage': { errorMessage: (error) => error.message },
    '../lib/pdfExports': { newImageExport: () => ({ uri: 'file:///exports/images-unique' }), newPdfExport: () => ({ uri: 'file:///exports/scan-unique.pdf' }) },
  })
  const f = uiFixture(); f.store = { run: f.render().run, getSession: f.render, stop() {} }
  let actions = usePhotoActions(session, f.store.run)
  await actions.saveAll()
  assert.deepEqual(calls.slice(0, 3), [['images', 'file:///exports/images-unique'], ['gallery', 'file:///b.png'], ['gallery', 'file:///a.jpg']])
  assert.equal(f.store.getSession().working, false)
  await actions.sharePdf({ imageFit: 'contain' })
  assert.deepEqual(calls[3], ['pdf', { imageFit: 'contain', outputPath: 'file:///exports/scan-unique.pdf' }])
  assert.equal(calls[4][0], 'share')
  failure = 'share'; await actions.sharePdf({})
  assert.equal(alert[0], 'Could not export the PDF.')
  for (failure of ['export', 'gallery']) {
    await actions.saveAll(); assert.equal(alert[0], 'Could not save the pages.')
    assert.equal(f.store.getSession().working, false)
  }
  permission = { granted: false }; actions = usePhotoActions(session, f.store.run)
  const before = calls.length
  await actions.saveAll()
  assert.equal(alert[0], 'Photo library access needed')
  assert.equal(calls.length, before)
  f.store.stop()
})

test('scanner creates only after commit, replaces sessions on New scan and closes on unmount/replay', () => {
  const slots = []; const refs = []; const effects = []; const owners = []; let cursor = 0; let refCursor = 0
  const Scanner = load('example/app/index.tsx', {
    react: {
      useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
        return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }] },
      useRef(initial) { const i = refCursor++; refs[i] ??= { current: initial }; return refs[i] },
      useCallback(fn) { return fn },
      useMemo(fn) { return fn() },
      useLayoutEffect(effect) { effects.push(effect) },
      useEffect(effect) { effects.push(effect) },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx }, 'react-native': { View: 'View' },
    'react-native-safe-area-context': {},
    'react-native-document-scanner': { DocumentScanner: { createSession() {
      const owner = appSession(); owners.push(owner); return owner.native
    } } },
    '../components/OptionsPanel': { DEFAULT_TUNING: {} }, '../components/PrimaryButton': {},
    '../components/ReviewPanel': {}, '../components/SheetModal': {}, '../components/ShutterButton': {},
    '../components/ActionButton': {}, '../components/TextScanPanel': {}, '../hooks/useScanReview': {}, '../lib/errorMessage': {},
    '../lib/diagnostics': { diagnosticsAvailable: false, shareDiagnostics() {} },
    '../lib/labels': load('example/lib/labels.ts'),
    '../lib/pdfExports': { removeOldPdfExports() {} }, '../lib/settings': { loadSettings: d => d, saveSettings() {} }, '../lib/scanSession': appModel, '../styles': { styles: {} },
  }).default
  const render = () => { cursor = 0; refCursor = 0; effects.length = 0; return Scanner() }
  assert.equal(render().type, 'View'); assert.equal(owners.length, 0)
  const cleanup = effects[0]()
  let view = render(); assert.equal(view.props.native, owners[0].native)
  view.props.setRemoveShadows(false); view.props.onReset()
  assert.deepEqual(owners[0].calls, [['close']])
  view = render(); assert.equal(view.props.native, owners[1].native)
  assert.equal(view.props.removeShadows, false)
  cleanup(); assert.deepEqual(owners[1].calls, [['close']])
  const replayCleanup = effects[0]()
  assert.equal(render().props.native, owners[2].native)
  replayCleanup(); assert.deepEqual(owners[2].calls, [['close']])
})

test('camera forwards model preparation and failures to native without React loading state', () => {
  const received = []
  const fixture = sessionFixture()
  const session = fixture.create()
  const { Camera } = load('src/DocumentScanner.tsx', {
    'react': {
      forwardRef: (render) => render,
      useLayoutEffect: () => {},
      useMemo: (create) => create(),
      useRef: (value) => ({ current: value }),
      useState: (value) => [value, () => {}],
      useImperativeHandle: () => {},
    },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    'react-native': { processColor: () => 0 },
    'react-native-nitro-modules': { callback: (fn) => fn, getHostComponent: () => 'NativeCamera' },
    '../nitrogen/generated/shared/json/DocumentScannerCameraViewConfig.json': {},
    './ScannerError': errors,
    './ScanSession': sessionAdapter,
  })
  const view = Camera({ session, cornerDetectionModel: ' /models/page.tflite ', onError: (error) => received.push(error) }, null)
  assert.equal(view.props.cornerDetectionModel, ' /models/page.tflite ')
  assert.equal(view.props.active, true)
  assert.equal(view.props.guideLiveCorners, true)
  assert.equal(view.props.autoCrop, true)
  assert.equal(view.props.highResolutionPhoto, true)
  assert.equal(view.props.lowLightBoost, true)
  assert.equal(Object.hasOwn(view.props, 'jpegQuality'), false)
  assert.equal(view.props.session, fixture.native)
  const failure = { code: 'model/load-failed' }
  view.props.onError(failure)
  assert.equal(received.length, 1)
  assert.equal(received[0] instanceof errors.ScannerError, true)
  assert.equal(received[0].code, failure.code)
  // Native reports a missing or failed model; the camera never leaves document mode by itself.
  const modelless = Camera({ session }, null)
  assert.equal(modelless.props.cornerDetectionModel, '', 'the plugin default stays implicit')
  assert.equal(modelless.props.guideLiveCorners, true)
  assert.equal(modelless.props.autoCrop, true)
  const explicit = Camera({ session, cornerDetectionModel: 'asset:///corner-detection-model.tflite' }, null)
  assert.equal(explicit.props.cornerDetectionModel, 'asset:///corner-detection-model.tflite')
  assert.equal(Camera({ session, active: false }, null).props.active, false)
  const scannerSettings = { cornerDetectionModel: '/model', guideLiveCorners: true, autoCrop: true, inferenceThrottling: true, torch: 'on',
    minCornerScore: 0.6, guideTransitionDuration: 123, guideColor: 'red', onDocumentStateChange: () => received.push('document'),
    imageCorrection: { filter: 'enhance', removeShadows: true, simpleDewarp: true }, outputOptions: { width: 21, height: 29.7, dpi: 300 } }
  const camera = Camera({ session, ...scannerSettings, mode: 'photo', active: false }, null)
  assert.equal(camera.props.cornerDetectionModel, '', 'photo mode needs no model')
  assert.equal(camera.props.guideLiveCorners, false)
  assert.equal(camera.props.autoCrop, false)
  assert.equal(camera.props.inferenceThrottling, false)
  assert.equal(camera.props.highResolutionPhoto, false)
  assert.equal(camera.props.active, false)
  assert.equal(camera.props.torch, 'on')
  assert.equal(camera.props.minCornerScore, 0.95)
  assert.equal(camera.props.guideTransitionDuration, 80)
  camera.props.onDocumentStateChange('found')
  assert.equal(received.length, 1)
  assert.deepEqual(camera.props.imageCorrection, { filter: 'none', removeShadows: false, simpleDewarp: false })
  assert.equal(camera.props.outputOptions, scannerSettings.outputOptions)
  assert.deepEqual(Camera({ session, lowQualityControl: { enabled: false } }, null).props.lowQualityControl, { enabled: false })
  assert.deepEqual(Camera({ session, lowQualityControl: {} }, null).props.lowQualityControl, {})
  const control = { requireFocus: false, captureBlurPercent: 0.1 }
  assert.equal(Camera({ session, lowQualityControl: control }, null).props.lowQualityControl, control)
  assert.equal(Camera({ session, mode: 'photo', highResolutionPhoto: true }, null).props.highResolutionPhoto, true)
  const document = Camera({ session, ...scannerSettings, guideLiveCorners: false, autoCrop: false, highResolutionPhoto: false }, null)
  assert.equal(document.props.guideLiveCorners, false)
  assert.equal(document.props.autoCrop, false)
  assert.equal(document.props.highResolutionPhoto, false)
  assert.equal(document.props.inferenceThrottling, true)
  assert.equal(document.props.imageCorrection, scannerSettings.imageCorrection)
  const restored = Camera({ session, ...scannerSettings, minCornerScore: 0.8, mode: 'document' }, null)
  assert.equal(restored.props.minCornerScore, 0.8)
  assert.equal(restored.props.guideTransitionDuration, 123)
  assert.equal(restored.props.imageCorrection, scannerSettings.imageCorrection)
  assert.equal(scannerSettings.imageCorrection.filter, 'enhance')
  for (const host of [view, camera, document, restored]) {
    assert.equal(host.type, view.type)
    assert.equal(host.key, view.key)
    assert.equal(Object.hasOwn(host.props, 'mode'), false)
  }
})


const FULL_SESSION_CORNERS = {
  topLeft: { x: 0, y: 0 }, topRight: { x: 1, y: 0 },
  bottomRight: { x: 1, y: 1 }, bottomLeft: { x: 0, y: 1 },
}
function sessionPage(id, changes = {}) {
  return { id, revision: 1, readyRevision: 1, analyzing: false, rendering: false, ready: true,
    corners: FULL_SESSION_CORNERS, options: { filter: 'none', removeShadows: true }, ...changes }
}
function sourceSnapshot(sourceVersion, pages = {}, closed = false, pageIds = Object.keys(pages)) { return { sourceVersion, closed, pageIds, pages } }

function sessionFixture(initial = sourceSnapshot(0)) {
  let previous = structuredClone(initial)
  function change(next) {
    const result = { sourceVersion: next.sourceVersion, closed: next.closed,
      updatedPages: Object.fromEntries(Object.entries(next.pages).filter(([id, page]) => JSON.stringify(previous.pages[id]) !== JSON.stringify(page))),
      removedPageIds: Object.keys(previous.pages).filter(id => !Object.hasOwn(next.pages, id)) }
    if (JSON.stringify(previous.pageIds) !== JSON.stringify(next.pageIds)) result.pageIds = next.pageIds
    previous = structuredClone(next)
    return result
  }
  let current = structuredClone(initial)
  let callback
  let finish
  let reads = 0
  let removals = 0
  let closeCalls = 0
  let observeHook = () => {}
  let readHook
  let closeEvent = true
  const calls = []
  let nextFrame = 0
  const pendingFrames = new Map()
  const frames = {
    request(fn) { const id = ++nextFrame; pendingFrames.set(id, fn); return id },
    cancel(id) { pendingFrames.delete(id) },
    tick() {
      const pending = [...pendingFrames.entries()]
      pendingFrames.clear()
      for (const [, fn] of pending) fn()
    },
    get size() { return pendingFrames.size },
  }
  const command = async (kind, id, value) => {
    calls.push([kind, id, value])
    if (current.closed) return { code: 'processor/disposed' }
    return Object.hasOwn(current.pages, id) ? true : { code: 'input/invalid' }
  }
  const native = {
    observeResult(fn) {
      callback = fn
      const snapshot = structuredClone(current)
      observeHook()
      let active = true
      return { snapshot, unsubscribe() { if (active) { active = false; removals++ } } }
    },
    getSession() { reads++; return readHook ? readHook() : structuredClone(current) },
    setDocumentCropResult: (id, corners) => command('corners', id, corners),
    setFilterResult: (id, filter) => command('filter', id, filter),
    setShadowRemovalResult: (id, shadows) => command('shadows', id, shadows),
    removePageResult: (id) => command('remove', id),
    closeResult() {
      closeCalls++
      current = sourceSnapshot(current.sourceVersion + 1, {}, true)
      if (closeEvent) callback?.(change(current))
      return new Promise((resolve) => { finish = resolve })
    },
  }
  return {
    native, frames, calls,
    create: () => sessionAdapter.createScanSession(native, frames),
    emit(next) { current = structuredClone(next); callback?.(change(current)) },
    send(next) { callback?.(change(next)) },
    finishClose(result = true) { assert.equal(typeof finish, 'function'); finish(result) },
    onObserve(fn) { observeHook = fn },
    onRead(fn) { readHook = fn },
    suppressCloseEvent() { closeEvent = false },
    get current() { return current },
    get reads() { return reads },
    get removals() { return removals },
    get closeCalls() { return closeCalls },
  }
}

test('capture snapshots reconcile events in either order without an extra native read', () => {
  const page = sessionPage('p')
  const first = sourceSnapshot(1, { p: page })
  const later = sourceSnapshot(2, { p: sessionPage('p', { revision: 2 }) })
  const f = sessionFixture()
  const session = f.create()
  sessionAdapter.synchronizeSession(session, first)
  assert.ok(session.getSession().pages.p)
  assert.equal(f.reads, 0)
  f.send(later)
  sessionAdapter.synchronizeSession(session, first)
  assert.equal(session.getSession().pages.p.revision, 2)
  assert.equal(f.reads, 0)
  f.send(first)
  assert.equal(session.getSession().pages.p.revision, 2)
  assert.equal(f.frames.size, 0)
})

test('synchronize preserves unchanged page references on equal sourceVersion and skips already-flushed versions', () => {
  const f = sessionFixture(sourceSnapshot(0, { a: sessionPage('a'), b: sessionPage('b') }))
  const session = f.create()
  const initial = session.getSession()
  let notifications = 0
  session.subscribe(() => { notifications++ })
  // Receive delta for sourceVersion=1, then synchronize with the same sourceVersion before the frame ticks.
  const nextSnap = sourceSnapshot(1, { a: sessionPage('a', { revision: 2 }), b: sessionPage('b') })
  f.emit(nextSnap)
  sessionAdapter.synchronizeSession(session, structuredClone(nextSnap))
  const after = session.getSession()
  assert.equal(after.version, 1)
  assert.equal(after.pages.a.revision, 2)
  assert.equal(after.pages.b, initial.pages.b)
  assert.equal(notifications, 1)
  assert.equal(f.frames.size, 0)
  // Re-synchronizing an already-flushed sourceVersion must not bump version or notify again.
  sessionAdapter.synchronizeSession(session, structuredClone(nextSnap))
  assert.equal(session.getSession(), after)
  assert.equal(notifications, 1)
})

test('COW delta bursts preserve explicit order, add/remove/re-add, version gaps, pure removal, and close during publication', () => {
  // 1. Add, remove, re-add, and explicit pageIds reorder in a single frame burst without mutating published.
  const f = sessionFixture(sourceSnapshot(0, { a: sessionPage('a'), b: sessionPage('b') }))
  const session = f.create()
  const before = session.getSession()
  let notifications = 0
  session.subscribe(() => { notifications++ })
  // Delta 1: add c (no explicit pageIds)
  f.native.observeResult && null
  f.send(sourceSnapshot(1, { a: sessionPage('a'), b: sessionPage('b'), c: sessionPage('c') }))
  // Delta 2: remove b
  f.send(sourceSnapshot(2, { a: sessionPage('a'), c: sessionPage('c') }))
  // Delta 3: re-add b with revision 2
  f.send(sourceSnapshot(3, { a: sessionPage('a'), c: sessionPage('c'), b: sessionPage('b', { revision: 2 }) }))
  // Delta 4: explicit reorder to [b, a, c]
  const reordered = sourceSnapshot(4, { b: sessionPage('b', { revision: 2 }), a: sessionPage('a'), c: sessionPage('c') })
  f.emit(reordered)
  f.frames.tick()
  const after = session.getSession()
  assert.equal(notifications, 1)
  assert.deepEqual(before.pageIds, ['a', 'b'])
  assert.deepEqual(after.pageIds, ['b', 'a', 'c'])
  assert.equal(after.pages.a, before.pages.a)
  assert.equal(after.pages.b.revision, 2)
  assert.equal(after.pages.c.id, 'c')

  // 2. Pure removal (surviving pages unchanged) updates pages and pageIds without leaking the removed key.
  f.emit(sourceSnapshot(5, { b: sessionPage('b', { revision: 2 }), c: sessionPage('c') }))
  f.frames.tick()
  const afterRemove = session.getSession()
  assert.deepEqual(afterRemove.pageIds, ['b', 'c'])
  assert.equal('a' in afterRemove.pages, false)
  assert.equal(afterRemove.pages.b, after.pages.b)
  assert.equal(afterRemove.pages.c, after.pages.c)

  // 3. Version gap falls back to native.getSession().
  const gapSnap = sourceSnapshot(8, { b: sessionPage('b', { revision: 9 }) })
  f.emit(gapSnap)
  f.frames.tick()
  assert.equal(f.reads, 1)
  assert.deepEqual(session.getSession().pageIds, ['b'])
  assert.equal(session.getSession().pages.b.revision, 9)

  // 4. Close arriving during a pending burst supersedes earlier deltas and releases listeners.
  f.emit(sourceSnapshot(9, { b: sessionPage('b', { revision: 10 }) }))
  f.emit(sourceSnapshot(10, {}, true))
  f.frames.tick()
  assert.equal(session.getSession().closed, true)
  assert.deepEqual(session.getSession().pageIds, [])
  assert.equal(f.removals, 1)
})

test('awaited page mutations publish accepted state before resolving without waiting for a frame', async () => {
  const f = sessionFixture(sourceSnapshot(0, { p: sessionPage('p') }))
  const session = f.create()
  const native = sessionAdapter.getNativeScanSession(session)
  let notifications = 0
  session.subscribe(() => { notifications++ })
  native.setFilterResult = async () => {
    f.emit(sourceSnapshot(1, { p: sessionPage('p', { options: { filter: 'grayscale' }, revision: 2, ready: false, rendering: true }) }))
    return true
  }
  await session.setFilter('p', 'grayscale')
  assert.equal(session.getSession().pages.p.options.filter, 'grayscale')
  assert.equal(session.getSession().pages.p.rendering, true)
  assert.equal(notifications, 1)
  assert.equal(f.frames.size, 0)
  native.removePageResult = async () => { f.emit(sourceSnapshot(2)); return true }
  await session.removePage('p')
  assert.deepEqual(session.getSession().pageIds, [])
  assert.equal(notifications, 2)
})

test('image imports run in order, publish each admitted page and isolate failures', async () => {
  const f = sessionFixture()
  const session = f.create()
  const native = sessionAdapter.getNativeScanSession(session)
  const requests = []
  let active = 0
  native.importImageResult = async (uri, options) => {
    requests.push([uri, options])
    assert.equal(active++, 0, 'imports must not overlap')
    await Promise.resolve()
    active--
    if (uri.endsWith('bad.png')) return { code: 'image/load-failed' }
    const id = uri.slice(-5, -4)
    f.emit(sourceSnapshot(f.current.sourceVersion + 1, { ...f.current.pages, [id]: sessionPage(id, { analyzing: true, ready: false }) }))
    return id
  }
  const options = { outputOptions: { width: 21, height: 29.7, dpi: 200 } }
  const outcomes = await session.importImages(['file:///a.jpg', 'file:///bad.png', 'file:///b.jpg'], options)
  assert.deepEqual(requests.map(([uri]) => uri), ['file:///a.jpg', 'file:///bad.png', 'file:///b.jpg'])
  assert.ok(requests.every(([, sent]) => sent === options))
  assert.deepEqual(outcomes.map((outcome) => outcome.pageId), ['a', undefined, 'b'])
  assert.equal(outcomes[1].error.code, 'image/load-failed')
  assert.deepEqual(session.getSession().pageIds, ['a', 'b'])
  assert.equal(f.frames.size, 0)
  await assert.rejects(session.importImage('file:///bad.png'), (error) => error.code === 'image/load-failed')
})

test('library import forwards defaults and selection limit, then publishes admitted pages before resolving', async () => {
  const f = sessionFixture()
  const session = f.create()
  const native = sessionAdapter.getNativeScanSession(session)
  const calls = []
  native.importFromLibraryResult = async (options, maxCount) => {
    calls.push([options, maxCount])
    if (maxCount === 0) return []
    f.emit(sourceSnapshot(1, { a: sessionPage('a', { analyzing: true, ready: false }), b: sessionPage('b', { analyzing: true, ready: false }) }))
    return ['a', 'b']
  }
  const result = await session.importFromLibrary({ autoCrop: false, maxCount: 3 })
  assert.deepEqual(calls[0], [{ autoCrop: false }, 3])
  assert.deepEqual(result, ['a', 'b'], 'the admitted IDs native returns, in picked order')
  assert.deepEqual(session.getSession().pageIds, result, 'published before the call resolves')
  assert.deepEqual(await session.importFromLibrary(), [], 'cancelling or admitting none resolves []')
  assert.deepEqual(calls[1], [{}, 0])
  const imported = []
  native.importImageResult = async (uri, options) => { imported.push(options); return 'c' }
  await session.importFromLibrary({ maxCount: 0 })
  await session.importImage('file:///c.jpg')
  assert.deepEqual([calls[2][0], imported[0]], [{}, {}], 'imports never forward a model')
  native.importFromLibraryResult = async () => ({ code: 'storage/write-failed' })
  await assert.rejects(session.importFromLibrary(), (error) => error.code === 'storage/write-failed')
  native.importFromLibraryResult = async () => ({ code: 'capture/busy' })
  await assert.rejects(session.importFromLibrary(), (error) => error.code === 'capture/busy')
})

test('session snapshots are stable and pending frames never leak into reads or subscription', () => {
  const fixture = sessionFixture(sourceSnapshot(30, { a: sessionPage('a') }))
  const session = fixture.create()
  const initial = session.getSession()
  assert.equal(initial.version, 0)
  assert.equal('sourceVersion' in initial, false)
  assert.equal(session.getSession(), initial)
  let notifications = 0
  session.subscribe(() => { notifications++; assert.equal(session.getSession().version, 1) })
  fixture.emit(sourceSnapshot(31, { a: sessionPage('a', { revision: 2 }) }))
  assert.equal(fixture.frames.size, 1)
  assert.equal(session.getSession(), initial)
  const remove = session.subscribe(() => { notifications++ })
  assert.equal(session.getSession(), initial)
  assert.equal(fixture.reads, 0)
  assert.equal(notifications, 0)
  fixture.frames.tick()
  assert.equal(notifications, 2)
  assert.equal(session.getSession().version, 1)
  assert.equal(session.getSession().pages.a.revision, 2)
  assert.equal(session.getSession(), session.getSession())
  remove()
  remove()
})

test('session batches bursts, shares unchanged pages and freezes owned copies recursively', () => {
  const analysis = { sourceWidth: 640, sourceHeight: 480, duration: 3,
    candidate: { corners: FULL_SESSION_CORNERS, score: .9 } }
  const fixture = sessionFixture(sourceSnapshot(0, { a: sessionPage('a', { analysis }), b: sessionPage('b') }))
  const session = fixture.create()
  const before = session.getSession()
  let calls = 0
  session.subscribe(() => { calls++ })
  fixture.emit(sourceSnapshot(1, { a: sessionPage('a', { analysis, revision: 2 }), b: sessionPage('b', { rendering: true }) }))
  fixture.emit(sourceSnapshot(2, { a: sessionPage('a', { analysis, revision: 3 }), b: sessionPage('b') }))
  fixture.emit(sourceSnapshot(3, { a: sessionPage('a', { analysis, revision: 4 }), b: sessionPage('b') }))
  assert.equal(fixture.frames.size, 1)
  fixture.frames.tick()
  const after = session.getSession()
  assert.equal(calls, 1)
  assert.equal(after.version, 1)
  assert.notEqual(after.pages.a, before.pages.a)
  assert.equal(after.pages.b, before.pages.b)
  assert.equal(after.pages.a.revision, 4)
  for (const value of [after, after.pages, after.pages.a, after.pages.a.analysis,
    after.pages.a.analysis.candidate.corners.topLeft, after.pages.a.options]) assert.equal(Object.isFrozen(value), true)
  fixture.current.pages.a.analysis.sourceWidth = 999
  assert.equal(after.pages.a.analysis.sourceWidth, 640)
  assert.equal(before.pages.a.revision, 1)
})

test('production snapshots keep owned copies and stable identity without freezing', () => {
  const productionAdapter = load('src/ScanSession.ts', { './ScannerError': errors, './TextRecognition': textRecognition }, Date, false)
  const fixture = sessionFixture()
  const session = productionAdapter.createScanSession(fixture.native, fixture.frames)
  const source = structuredClone(sourceSnapshot(1, { a: sessionPage('a') }))
  productionAdapter.synchronizeSession(session, source)
  const snapshot = session.getSession()
  for (const value of [snapshot, snapshot.pageIds, snapshot.pages, snapshot.pages.a,
    snapshot.pages.a.corners, snapshot.pages.a.corners.topLeft, snapshot.pages.a.options]) {
    assert.equal(Object.isFrozen(value), false)
  }
  source.pageIds.push('borrowed')
  source.pages.a.corners.topLeft.x = 0.5
  source.pages.a.options.filter = 'grayscale'
  assert.deepEqual(snapshot.pageIds, ['a'])
  assert.equal(snapshot.pages.a.corners.topLeft.x, 0)
  assert.equal(snapshot.pages.a.options.filter, 'none')
  productionAdapter.synchronizeSession(session, structuredClone(sourceSnapshot(2, { a: sessionPage('a') })))
  assert.equal(session.getSession(), snapshot)
})

test('native-only versions and reverted metadata preserve public identity without notifying', () => {
  const fixture = sessionFixture(sourceSnapshot(50, { a: sessionPage('a') }))
  const session = fixture.create()
  const before = session.getSession()
  let calls = 0
  session.subscribe(() => { calls++ })
  fixture.emit(sourceSnapshot(51, { a: sessionPage('a', { analysis: undefined }) }))
  fixture.frames.tick()
  assert.equal(session.getSession(), before)
  fixture.emit(sourceSnapshot(52, { a: sessionPage('a', { rendering: true }) }))
  fixture.emit(sourceSnapshot(53, { a: sessionPage('a') }))
  fixture.frames.tick()
  assert.equal(session.getSession(), before)
  assert.equal(calls, 0)
  fixture.send(sourceSnapshot(52, {}))
  fixture.send(sourceSnapshot(53, {}))
  assert.equal(fixture.frames.size, 0)
})

test('session initialization buffers callbacks until its atomic snapshot is installed', () => {
  const fixture = sessionFixture(sourceSnapshot(5, { a: sessionPage('a') }))
  fixture.onObserve(() => {
    fixture.emit(sourceSnapshot(6, { a: sessionPage('a', { revision: 2 }) }))
    fixture.emit(sourceSnapshot(7, { a: sessionPage('a', { revision: 3 }) }))
  })
  const session = fixture.create()
  assert.equal(session.getSession().version, 0)
  assert.equal(session.getSession().pages.a.revision, 1)
  assert.equal(fixture.frames.size, 1)
  let calls = 0
  session.subscribe(() => { calls++ })
  fixture.frames.tick()
  assert.equal(session.getSession().pages.a.revision, 3)
  assert.equal(session.getSession().version, 1)
  assert.equal(calls, 1)
})

test('version gaps reconcile a full native snapshot and serialize callbacks during reconciliation', () => {
  const fixture = sessionFixture(sourceSnapshot(1, { a: sessionPage('a') }))
  const session = fixture.create()
  fixture.onRead(() => {
    fixture.emit(sourceSnapshot(8, { a: sessionPage('a', { revision: 8 }) }))
    return sourceSnapshot(7, { a: sessionPage('a', { revision: 7 }) })
  })
  fixture.send(sourceSnapshot(5, { a: sessionPage('a', { revision: 5 }) }))
  assert.equal(fixture.reads, 1)
  assert.equal(session.getSession().pages.a.revision, 1)
  fixture.frames.tick()
  assert.equal(session.getSession().version, 1)
  assert.equal(session.getSession().pages.a.revision, 8)
  fixture.send(sourceSnapshot(7, {}))
  assert.equal(fixture.frames.size, 0)
})

test('full reconciliation can remove pages and handles opaque IDs without object prototypes', () => {
  const pages = Object.fromEntries(['__proto__', 'constructor', 'a'].map((id) => [id, sessionPage(id)]))
  const fixture = sessionFixture(sourceSnapshot(0, pages))
  const session = fixture.create()
  const before = session.getSession()
  assert.equal(Object.keys(before.pages).length, 3)
  const remaining = Object.fromEntries([['__proto__', sessionPage('__proto__')]])
  fixture.onRead(() => sourceSnapshot(10, remaining))
  fixture.send(sourceSnapshot(3, pages))
  fixture.frames.tick()
  const after = session.getSession()
  assert.deepEqual(Object.keys(after.pages), ['__proto__'])
  assert.equal(after.pages.__proto__, before.pages.__proto__)
  assert.equal(after.pages.constructor, undefined)
})

test('listeners read one installed snapshot and removal/addition during notification is safe', () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  const seen = []
  let unsubscribeB
  let removeC
  const removeA = session.subscribe(() => {
    seen.push(['a', session.getSession()])
    unsubscribeB()
    if (!removeC) {
      removeC = session.subscribe(() => { seen.push(['c', session.getSession()]) })
      fixture.emit(sourceSnapshot(2, { a: sessionPage('a', { revision: 2 }) }))
    }
  })
  unsubscribeB = session.subscribe(() => { seen.push(['b', session.getSession()]) })
  fixture.emit(sourceSnapshot(1, { a: sessionPage('a') }))
  fixture.frames.tick()
  const first = session.getSession()
  assert.deepEqual(seen.map(([id]) => id), ['a'])
  assert.equal(seen[0][1], first)
  assert.equal(first.pages.a.revision, 1)
  assert.equal(fixture.frames.size, 1)
  fixture.frames.tick()
  assert.deepEqual(seen.map(([id]) => id), ['a', 'a', 'c'])
  assert.equal(seen[1][1], seen[2][1])
  assert.equal(seen[1][1].version, 2)
  removeA(); removeA(); removeC(); unsubscribeB()
  fixture.emit(sourceSnapshot(3, {}))
  fixture.frames.tick()
  assert.equal(seen.length, 3)
})

test('plain-store read-register-read reconciles a publication without eager delivery', () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  const before = session.getSession()
  fixture.emit(sourceSnapshot(1, { a: sessionPage('a') }))
  fixture.frames.tick() // A publication between the host's initial read and registration.
  let calls = 0
  session.subscribe(() => { calls++ })
  assert.equal(calls, 0)
  assert.notEqual(session.getSession(), before)
  assert.equal(session.getSession().version, 1)
})

test('close marks native immediately, caches its promise and releases only after terminal publication', async () => {
  const fixture = sessionFixture(sourceSnapshot(0, { a: sessionPage('a') }))
  const session = fixture.create()
  let calls = 0
  session.subscribe(() => { calls++; assert.equal(session.getSession().closed, true) })
  const closing = session.close()
  assert.equal(session.close(), closing)
  assert.equal(fixture.closeCalls, 1)
  assert.equal(fixture.current.closed, true)
  assert.equal(session.getSession().closed, false)
  assert.equal(fixture.removals, 0)
  fixture.frames.tick()
  const terminal = session.getSession()
  assert.equal(terminal.closed, true)
  assert.equal(calls, 1)
  assert.equal(fixture.removals, 1)
  fixture.send(sourceSnapshot(20, { late: sessionPage('late') }))
  assert.equal(fixture.frames.size, 0)
  assert.equal(session.getSession(), terminal)
  fixture.finishClose()
  assert.equal(await closing, undefined)
  assert.equal(session.close(), closing)
  await assert.rejects(session.setFilter('a', 'none'), (error) => error.code === 'processor/disposed')
  session.subscribe(() => { calls++ })()
  assert.equal(calls, 1)
})

test('close reconciles terminal state when the final bridge callback is absent', async () => {
  const fixture = sessionFixture()
  fixture.suppressCloseEvent()
  const session = fixture.create()
  const closing = session.close()
  fixture.finishClose()
  await closing
  assert.equal(session.getSession().closed, true)
  assert.equal(fixture.frames.size, 0)
  fixture.frames.tick()
  assert.equal(session.getSession().closed, true)
  assert.equal(fixture.removals, 1)
})

test('ignored close failures are logged while awaiting callers retain the original rejection', async () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  const warnings = []
  const warn = console.warn
  console.warn = (...args) => { warnings.push(args) }
  try {
    const closing = session.close()
    fixture.finishClose({ code: 'cache/delete-failed' })
    // Deliberately leave the returned rejection unawaited for a turn; the adapter owns its logger.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(warnings.length, 1)
    const failure = warnings[0][1]
    assert.equal(failure instanceof errors.ScannerError, true)
    await assert.rejects(closing, (error) => error === failure && error.code === 'cache/delete-failed')
    assert.equal(session.close(), closing)
    fixture.frames.tick()
    assert.equal(session.getSession().closed, true)
    assert.equal(fixture.removals, 1)
  } finally { console.warn = warn }
})

test('listener exceptions do not interrupt publication or other listeners', () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  const warn = console.warn
  const warnings = []
  console.warn = (...args) => { warnings.push(args) }
  try {
    let calls = 0
    session.subscribe(() => { throw new Error('listener') })
    session.subscribe(() => { calls++; assert.equal(session.getSession().version, calls) })
    fixture.emit(sourceSnapshot(1, { a: sessionPage('a') }))
    fixture.frames.tick()
    fixture.emit(sourceSnapshot(2, {}))
    fixture.frames.tick()
    assert.equal(calls, 2)
    assert.equal(warnings.length, 2)
  } finally { console.warn = warn }
})

test('the public session factory wraps admission, registration failure and stable store methods', async () => {
  const fixture = sessionFixture(sourceSnapshot(0, { a: sessionPage('a') }))
  let result = fixture.native
  const { DocumentScanner } = load('src/index.ts', {
    'react-native': { Platform: { OS: 'android' } },
    './Processor': { nativeProcessor: ({ createSessionResult: () => result }) },
    './TextRecognition': textRecognition, './ScannerError': errors,
    './ScanSession': { createScanSession: (native) => sessionAdapter.createScanSession(native, fixture.frames) },
    './DocumentScanner': {}, './DocumentCropEditor': {},
    './ImageViewer': {}, './ImagePager': {}, './PageThumbnail': {}, './CameraPermission': {}, './TextCamera': {}, './TextSelection': {}, './TextSession': {},
  })
  const session = DocumentScanner.createSession()
  const { getSession, subscribe, setDocumentCrop } = session
  assert.equal(getSession(), session.getSession())
  let calls = 0
  subscribe(() => { calls++ })
  assert.equal(calls, 0)
  assert.equal(await setDocumentCrop('a', FULL_SESSION_CORNERS), undefined)
  assert.equal(await session.setShadowRemoval('a', false), undefined)
  assert.equal(await session.removePage('a'), undefined)
  await assert.rejects(session.setFilter('missing', 'none'), (error) => error.code === 'input/invalid')
  assert.deepEqual(fixture.calls.slice(0, 2), [['corners', 'a', FULL_SESSION_CORNERS], ['shadows', 'a', false]])
  result = { code: 'processor/disposed' }
  assert.throws(() => DocumentScanner.createSession(), (error) => error instanceof errors.ScannerError && error.code === 'processor/disposed')
  let cleanup = 0
  result = { observeResult: () => ({ code: 'processor/disposed' }), closeResult: async () => { cleanup++; return true } }
  assert.throws(() => DocumentScanner.createSession(), (error) => error.code === 'processor/disposed')
  assert.equal(cleanup, 1)
  for (const code of ['processor/superseded', 'capture/busy', 'capture/not-ready']) {
    await assert.rejects(errors.scannerOperation(async () => ({ code }), 'capture/failed'), (error) => error.code === code)
  }
})

test('terminal publication cancels frames requested reentrantly and never replays late callbacks', async () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  let calls = 0
  session.subscribe(() => {
    calls++
    fixture.send(sourceSnapshot(100, { stale: sessionPage('stale') }))
    assert.equal(session.getSession().closed, true)
  })
  const closing = session.close()
  fixture.frames.tick()
  assert.equal(fixture.frames.size, 0)
  assert.equal(fixture.removals, 1)
  fixture.frames.tick()
  assert.equal(calls, 1)
  fixture.finishClose()
  await closing
})

test('a failed gap read retains consistent state and retries on the next event', () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  fixture.onRead(() => { throw new Error('bridge read') })
  const warn = console.warn
  const warnings = []
  console.warn = (...args) => { warnings.push(args) }
  try {
    fixture.send(sourceSnapshot(4, { a: sessionPage('a', { revision: 4 }) }))
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0][1] instanceof errors.ScannerError, true)
    fixture.frames.tick()
    assert.equal(session.getSession().pages.a, undefined)
    assert.equal(session.getSession().version, 0)
    fixture.onRead(() => sourceSnapshot(5, { a: sessionPage('a', { revision: 5 }) }))
    fixture.send(sourceSnapshot(5, { a: sessionPage('a', { revision: 5 }) }))
    fixture.frames.tick()
    assert.equal(session.getSession().pages.a.revision, 5)
  } finally { console.warn = warn }
})

test('initial registration absorbs older buffered events and releases an already terminal owner', () => {
  const fixture = sessionFixture(sourceSnapshot(9, {}, true))
  fixture.onObserve(() => { fixture.send(sourceSnapshot(8, { a: sessionPage('a') })) })
  const session = fixture.create()
  assert.equal(session.getSession().closed, true)
  assert.equal(session.getSession().version, 0)
  assert.equal(fixture.removals, 1)
  assert.equal(fixture.frames.size, 0)
  fixture.send(sourceSnapshot(10, {}))
  assert.equal(fixture.frames.size, 0)
})

test('camera keeps capture-state callback identity and forwards only committed handlers and ID results', async () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  const slots = []
  let cursor = 0
  let effects = []
  const ref = { current: null }
  const useMemo = (create, deps) => {
    const index = cursor++
    const old = slots[index]
    if (!old || deps.some((value, key) => !Object.is(value, old.deps[key]))) {
      slots[index] = { value: create(), deps }
    }
    return slots[index].value
  }
  const { Camera } = load('src/DocumentScanner.tsx', {
    'react': {
      forwardRef: (render) => render,
      useLayoutEffect: (effect) => { effects.push(effect) },
      useMemo,
      useRef: (value) => { const index = cursor++; return slots[index] ?? (slots[index] = { current: value }) },
      useState: (value) => {
        const slot = slots[cursor] ?? (slots[cursor] = { current: value })
        cursor++
        return [slot.current, (next) => { slot.current = next }]
      },
      useImperativeHandle: (target, create) => { target.current = create() },
    },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    'react-native': { processColor: () => 0 },
    'react-native-nitro-modules': { callback: (fn) => fn, getHostComponent: () => 'NativeCamera' },
    '../nitrogen/generated/shared/json/DocumentScannerCameraViewConfig.json': {},
    './ScannerError': errors, './ScanSession': sessionAdapter,
  })
  const seen = []
  const stages = []
  let imageCorrection
  const render = (handler) => {
    cursor = 0; effects = []
    return Camera({ session, imageCorrection, cornerDetectionModel: '/model', onCaptureStateChange: handler, onCaptureStage: (stage, reason) => stages.push([stage, reason]) }, ref)
  }
  const first = render((value) => seen.push(['first', value]))
  assert.deepEqual(first.props.imageCorrection, {})
  imageCorrection = { filter: 'grayscale', removeShadows: false }
  effects.forEach((effect) => effect())
  const oldCallback = first.props.onCaptureStateChange
  oldCallback('ready')
  const second = render((value) => seen.push(['second', value]))
  assert.equal(second.props.imageCorrection, imageCorrection)
  assert.equal(second.props.onCaptureStateChange, oldCallback)
  assert.equal(second.props.onCaptureStage, first.props.onCaptureStage)
  first.props.onCaptureStage('waiting', 'document')
  first.props.onCaptureStage('waiting', 'light')
  first.props.onCaptureStage('shooting')
  assert.deepEqual(stages, [['waiting', 'document'], ['waiting', 'light'], ['shooting', undefined]])
  oldCallback('waiting') // Render is not yet committed.
  effects.forEach((effect) => effect())
  oldCallback('saving')
  assert.deepEqual(seen, [['first', 'ready'], ['first', 'waiting'], ['second', 'saving']])
  const requests = []
  second.props.hybridRef({
    takePhotoResult: async (options) => { requests.push(options); const snapshot = sourceSnapshot(1, { 'native-page-id': sessionPage('native-page-id') }); fixture.emit(snapshot); return { pageId: 'native-page-id', snapshot } },
  })
  const options = { skipLowQualityControl: true }
  assert.equal(await ref.current.takePhoto(options), 'native-page-id')
  assert.deepEqual(requests, [options])
  assert.ok(session.getSession().pages['native-page-id'])
  assert.equal(fixture.frames.size, 0)
  second.props.hybridRef({ takePhotoResult: async () => { const snapshot = sourceSnapshot(2); fixture.emit(snapshot); return { pageId: 'native-page-id', snapshot } } })
  await assert.rejects(ref.current.takePhoto(), error => error.code === 'processor/superseded')
  second.props.hybridRef({ takePhotoResult: async () => ({ code: 'capture/busy' }) })
  await assert.rejects(ref.current.takePhoto(), (error) => error instanceof errors.ScannerError && error.code === 'capture/busy')
  const absent = render(undefined)
  effects.forEach((effect) => effect())
  assert.notEqual(absent.props.onCaptureStateChange, oldCallback)
  assert.throws(() => sessionAdapter.getNativeScanSession({}), (error) => error.code === 'input/invalid')
})


test('crop ref reads the native draft and applies presets without React geometry callbacks', async () => {
  const ref = { current: null }
  const { CropEditor } = load('src/DocumentCropEditor.tsx', {
    react: { forwardRef: fn => fn, useRef: value => ({ current: value }),
      useMemo: fn => fn(), useLayoutEffect: fn => fn(),
      useImperativeHandle: (target, fn) => { target.current = fn() } },
    'react/jsx-runtime': { jsx }, 'react-native-nitro-modules': { callback: fn => fn, getHostComponent: () => 'Editor' },
    'react-native': { processColor: color => (color === 'red' ? 0xffff0000 : null) },
    './ScanSession': sessionAdapter, './ScannerError': errors,
    '../nitrogen/generated/shared/json/DocumentCropEditorViewConfig.json': {},
  })
  const f = sessionFixture(sourceSnapshot(0, { p: sessionPage('p') }))
  const observedPresets = []
  const editor = CropEditor({ session: f.create(), pageId: 'p', onPresetChange: preset => observedPresets.push(preset) }, ref)
  // A removed optional prop must reach native as false, never as React's null.
  assert.equal(CropEditor({ session: f.create(), pageId: 'p', rectangle: true }, { current: null }).props.rectangle, true)
  assert.equal(editor.props.rectangle, false)
  // Edge colors reach native as ARGB numbers; unset or unsupported ones are left to the native defaults.
  assert.equal(editor.props.edgeColor, undefined)
  assert.equal(editor.props.activeEdgeColor, undefined)
  const colored = CropEditor({ session: f.create(), pageId: 'p', edgeColor: 'red', activeEdgeColor: 'nope' }, { current: null })
  assert.equal(colored.props.edgeColor, 0xffff0000)
  assert.equal(colored.props.activeEdgeColor, undefined)
  editor.props.onPresetChange('none')
  editor.props.onPresetChange('custom')
  assert.deepEqual(observedPresets, ['none', 'custom'])
  let draft = FULL_SESSION_CORNERS; const presets = []
  let submissions = 0
  editor.props.hybridRef({ getCornersResult: async () => draft,
    submitResult: async () => { submissions++; return true },
    setPresetResult: async preset => { presets.push(preset); return true } })
  assert.equal('corners' in editor.props, false)
  assert.equal('onCornersChange' in editor.props, false)
  await ref.current.setPreset('none')
  assert.deepEqual(presets, ['none'])
  assert.equal(await ref.current.getCorners(), draft)
  await ref.current.submit()
  assert.equal(submissions, 1)
  draft = { code: 'input/invalid' }
  await assert.rejects(ref.current.getCorners(), error => error.code === 'input/invalid')
  editor.props.hybridRef(null)
  await assert.rejects(ref.current.setPreset('auto'), error => error.code === 'input/invalid')
})

test('session views keep committed callbacks stable across page, direction and session changes', () => {
  for (const [file, exported, config] of [
    ['ImageViewer', 'ImageViewer', 'ImageViewerView'],
    ['ImagePager', 'ImagePager', 'ImagePagerView'],
    ['DocumentCropEditor', 'CropEditor', 'DocumentCropEditorView'],
  ]) {
    const firstFixture = sessionFixture()
    const secondFixture = sessionFixture()
    const firstSession = firstFixture.create()
    const secondSession = secondFixture.create()
    const slots = []
    let cursor = 0
    let effects = []
    const reactMock = {
      forwardRef: (render) => render,
      useLayoutEffect: (effect) => effects.push(effect),
      useMemo: (create, deps) => {
        const index = cursor++
        const old = slots[index]
        if (!old || deps.some((value, key) => !Object.is(value, old.deps[key]))) slots[index] = { value: create(), deps }
        return slots[index].value
      },
      useRef: (value) => { const index = cursor++; return slots[index] ?? (slots[index] = { current: value }) },
      useState: (value) => { const index = cursor++; return [(slots[index] ??= { state: value }).state, () => {}] },
      useImperativeHandle: () => {},
    }
    const jsxRuntime = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) }
    const nitroMock = { callback: (fn) => fn, getHostComponent: () => 'NativeView' }
    const overlayMock = { PageTextOverlay: 'PageTextOverlay', nextPageTextRead: (previous, next) => next, nativeTextReading: (v) => v }
    const usePageTextReadingMock = load('src/usePageTextReading.tsx', {
      'react': reactMock,
      'react/jsx-runtime': jsxRuntime,
      'react-native-nitro-modules': nitroMock,
      './PageTextOverlay': overlayMock,
      './TextRecognition': textRecognition,
    })
    const component = load(`src/${file}.tsx`, {
      'react': reactMock,
      'react/jsx-runtime': jsxRuntime,
      'react-native': { StyleSheet: { absoluteFill: {} }, View: 'View', processColor: () => null },
      'react-native-nitro-modules': nitroMock,
      [`../nitrogen/generated/shared/json/${config}Config.json`]: {},
      './TextRecognition': textRecognition, './ScannerError': errors, './ScanSession': sessionAdapter,
      './PageTextOverlay': overlayMock,
      './usePageTextReading': usePageTextReadingMock,
    })[exported]
    const seen = []
    // The viewer and the pager sit in a view of their own, with the native view first.
    const nativeOf = (element) => file === 'DocumentCropEditor' ? element : element.props.children[0]
    const render = (session, props, name) => {
      cursor = 0; effects = []
      return nativeOf(component({ session, pageId: 'page', pageIds: ['page'], selectedPageId: 'page',
        onLoad: (...args) => seen.push([name, ...args]),
        onError: (error) => seen.push([name, error.code]), ...props }, null))
    }
    const first = render(firstSession, {}, 'first')
    effects.forEach((effect) => effect())
    const second = render(secondSession, { direction: 'rtl', pageId: 'other', pageIds: ['other', 'page'] }, 'second')
    assert.equal(first.props.onLoad, second.props.onLoad)
    assert.equal(first.props.onError, second.props.onError)
    assert.notEqual(first.props.session, second.props.session)
    second.props.onLoad(...(file === 'DocumentCropEditor' ? [40, 30] : ['page']))
    effects.forEach((effect) => effect())
    second.props.onLoad(...(file === 'DocumentCropEditor' ? [80, 60] : ['other']))
    second.props.onError({ code: 'input/invalid' })
    assert.deepEqual(seen, file === 'DocumentCropEditor'
      ? [['first', 40, 30], ['second', 80, 60], ['second', 'input/invalid']]
      : [['first', 'page'], ['second', 'other'], ['second', 'input/invalid']])
    if (file === 'ImagePager') {
      assert.equal(first.props.direction, 'auto')
      assert.equal(second.props.direction, 'rtl')
      assert.deepEqual(second.props.pageIds, ['other', 'page'])
    } else assert.equal(second.props.pageId, 'other')
    assert.equal('uri' in second.props, false)
    assert.equal('originalUri' in second.props, false)
    assert.equal('uris' in second.props, false)
    assert.throws(() => render({}, {}, 'invalid'), (error) => error.code === 'input/invalid')
  }
})


test('page text overlay keeps the selection of a read while the page moves and its pixels stay', () => {
  const slots = []
  let cursor = 0
  const cleanups = []
  const { PageTextOverlay } = load('src/PageTextOverlay.tsx', {
    'react': {
      useState: (value) => {
        const index = cursor++
        if (!(index in slots)) slots[index] = value
        return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
      },
      useRef: (value) => {
        const index = cursor++
        if (!(index in slots)) slots[index] = { current: value }
        return slots[index]
      },
      useLayoutEffect: (fn, deps) => {
        const index = cursor++
        const prev = slots[index]
        if (!prev || !deps || deps.some((value, i) => !Object.is(value, prev.deps[i]))) {
          prev?.cleanup?.()
          const cleanup = fn()
          slots[index] = { deps, cleanup }
          if (cleanup) cleanups.push(cleanup)
        }
      },
      useEffect: () => {},
    },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    'react-native': { StyleSheet: { create: (styles) => styles, absoluteFill: {} }, View: 'View' },
    './TextSelection': { TextSelection: 'TextSelection' },
  })
  const box = { x: 0.1, y: 0.4, width: 0.8, height: 0.2 }
  const overlayGesture = { current: null }
  const render = (read) => { cursor = 0; return PageTextOverlay({ region: box, read, gestureRef: overlayGesture }) }
  render(undefined).props.onLayout({ nativeEvent: { layout: { width: 100, height: 200 } } })
  const selectionOf = (root) => {
    const clip = Array.isArray(root.props.children) ? root.props.children[0] : root.props.children
    return clip ? { clip, selection: clip.props.children } : undefined
  }
  const capture = (uri, region) => ({ uri, width: 10, height: 10, region, words: [] })
  const first = capture('a', { x: 0, y: 0.3, width: 1, height: 0.4 })
  let shown = selectionOf(render({ pageId: 'p', status: 'ready', capture: first }))
  assert.equal(shown.selection.props.capture, first)
  assert.equal(shown.selection.props.showImage, false)
  // Back-to-back drag phases reach TextSelection in order without React batching.
  const events = []
  shown.selection.props.gestureRef.current = {
    tap: (x, y) => { events.push(['tap', x, y]); return true },
    clear: () => { events.push(['clear']) },
    drag: (phase, x, y) => { events.push(['drag', phase, x, y]) },
  }
  overlayGesture.current.drag('start', 0.2, 0.5)
  overlayGesture.current.drag('move', 0.5, 0.5)
  assert.deepEqual(events, [['drag', 'start', 20, 40], ['drag', 'move', 50, 40]])
  // Overlay passes touches through to the page so drags and pinches scroll everywhere; taps and long-press drags arrive via gestureRef.
  assert.equal(shown.clip.props.pointerEvents, 'none')
  // Placed relative to the clip at the box: 10 points left of it, 20 above it.
  assert.deepEqual(shown.selection.props.style[1], { left: -10, top: -20, width: 100, height: 80 })
  // Moving hides it but keeps it mounted, so its selection stays; cancel still reaches TextSelection even while reading.
  shown = selectionOf(render({ pageId: 'p', status: 'reading' }))
  assert.equal(shown.selection.props.capture, first)
  assert.equal(shown.clip.props.pointerEvents, 'none')
  overlayGesture.current.drag('cancel', 0, 0)
  assert.deepEqual(events[events.length - 1], ['drag', 'cancel', 0, 0])
  // The same pixels placed anew keep the shown capture; new pixels replace it.
  shown = selectionOf(render({ pageId: 'p', status: 'ready', capture: capture('a', { x: 0, y: 0.2, width: 1, height: 0.4 }) }))
  assert.equal(shown.selection.props.capture, first)
  assert.equal(shown.selection.props.style[1].top, -40)
  const second = capture('b', { x: 0, y: 0.3, width: 1, height: 0.4 })
  shown = selectionOf(render({ pageId: 'p', status: 'ready', capture: second }))
  assert.equal(shown.selection.props.capture, second)
  assert.equal(selectionOf(render({ pageId: 'p', status: 'off' })), undefined)
  // Unmounting clears the imperative gesture handle so stale taps never reach an unmounted overlay.
  cleanups.forEach((fn) => fn())
  assert.equal(overlayGesture.current, null)
})

test('page text reading keeps the selected text on the session, also after close', async () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  assert.equal(session.getSelectedText(), '')
  let state
  let handle
  const reactMock = {
    forwardRef: (render) => render,
    useImperativeHandle: (ref, create) => { handle = create() },
    useLayoutEffect: () => {},
    useMemo: (create) => create(),
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, (next) => { state = next }],
  }
  const jsxRuntime = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) }
  const nitroMock = { callback: (fn) => fn, getHostComponent: () => 'NativeView' }
  const overlayModule = load('src/PageTextOverlay.tsx', {
    'react': { useState: (value) => [value, () => {}] },
    'react/jsx-runtime': jsxRuntime,
    'react-native': { StyleSheet: { create: (styles) => styles, absoluteFill: {} }, View: 'View' },
    './TextSelection': { TextSelection: 'TextSelection' },
  })
  const usePageTextReadingModule = load('src/usePageTextReading.tsx', {
    'react': reactMock,
    'react/jsx-runtime': jsxRuntime,
    'react-native-nitro-modules': nitroMock,
    './PageTextOverlay': overlayModule,
    './TextRecognition': textRecognition,
  })
  const { ImagePager } = load('src/ImagePager.tsx', {
    'react': reactMock,
    'react/jsx-runtime': jsxRuntime,
    'react-native': { StyleSheet: { absoluteFill: {} }, View: 'View' },
    'react-native-nitro-modules': nitroMock,
    '../nitrogen/generated/shared/json/ImagePagerViewConfig.json': {},
    './TextRecognition': textRecognition, './ScannerError': errors, './ScanSession': sessionAdapter,
    './PageTextOverlay': overlayModule,
    './usePageTextReading': usePageTextReadingModule,
  })
  const picked = []
  const region = { x: 0.1, y: 0.4, width: 0.8, height: 0.2 }
  const textReading = { region, longPress: false }
  const pager = ImagePager({ session, selectedPageId: 'page', textReading,
    onTextSelectionChange: (words, text) => picked.push(text) }, null)
  const [native, overlay] = pager.props.children
  assert.equal(native.props.textReading, textReading)
  assert.equal(overlay.props.region, region)
  // The ref reaches the native view once it exists, and is safe before.
  handle.startTextReading()
  const calls = []
  native.props.hybridRef({ startTextReading: () => calls.push('start'), stopTextReading: () => calls.push('stop') })
  handle.startTextReading()
  handle.stopTextReading()
  assert.deepEqual(calls, ['start', 'stop'])
  // Recognition options native cannot take are refused as for a text session.
  assert.throws(() => ImagePager({ session, selectedPageId: 'page',
    textReading: { region, recognition: { android: { script: 'arabic' } } } }, null), (error) => error.code === 'input/invalid')
  // Another page stopping leaves the shown page's reading; the shown page stopping ends it.
  const reading = { pageId: 'a', status: 'reading' }
  native.props.onTextRead(reading)
  assert.equal(state(undefined), reading)
  assert.equal(state(reading) === reading, true)
  native.props.onTextRead({ pageId: 'b', status: 'off' })
  assert.equal(state(reading), reading)
  native.props.onTextRead({ pageId: 'a', status: 'off' })
  assert.deepEqual(state(reading), { pageId: 'a', status: 'off' })
  overlay.props.onTextSelectionChange([], 'serial 42')
  assert.deepEqual(picked, ['serial 42'])
  assert.equal(session.getSelectedText(), 'serial 42')
  const closing = session.close()
  fixture.finishClose()
  await closing
  assert.equal(session.getSelectedText(), 'serial 42')
  session.setSelectedText('')
  assert.equal(session.getSelectedText(), '')
})

test('thumbnail tiles bind sessions directly while host style and interactions remain composable', () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  const { PageThumbnail } = load('src/PageThumbnail.tsx', {
    'react-native-nitro-modules': { getHostComponent: () => 'NativeThumbnail' },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    './ScanSession': sessionAdapter,
    '../nitrogen/generated/shared/json/PageThumbnailViewConfig.json': {},
  })
  const style = { width: 48, height: 64 }
  const tile = PageThumbnail({ session, pageId: 'a', style, accessibilityLabel: 'Page 1' })
  assert.equal(tile.props.resizeMode, 'cover')
  assert.equal(tile.props.style, style)
  assert.equal(tile.props.accessibilityLabel, 'Page 1')
  const next = PageThumbnail({ session, pageId: 'b', style, resizeMode: 'contain' })
  assert.equal(next.props.session, tile.props.session)
  assert.equal(next.props.pageId, 'b')
  assert.equal(next.props.resizeMode, 'contain')
  assert.deepEqual(Object.keys(next.props).sort(), ['pageId', 'resizeMode', 'session', 'style'])
  assert.equal(fixture.frames.size, 0)
  assert.throws(() => PageThumbnail({ session: {}, pageId: 'a' }), (error) => error.code === 'input/invalid')
})


test('session export facade forwards ordered IDs and options immediately and returns independent artifacts', async () => {
  const fixture = sessionFixture()
  const native = sessionAdapter.getNativeScanSession(fixture.create())
  const session = fixture.create()
  // Both stores wrap the same test transport; no published metadata is needed for native admission.
  const calls = []
  native.createPdfResult = (ids, options) => { calls.push(['pdf', [...ids], options]); return Promise.resolve('file:///exports/one.pdf') }
  native.exportImagesResult = (ids, directory) => { calls.push(['images', [...ids], directory]); return Promise.resolve(['file:///exports/a.png', 'file:///exports/b.jpg']) }
  native.saveCaptureSampleResult = (...args) => { calls.push(['sample', ...args]); return Promise.resolve('sample.jpg') }
  const options = { outputPath: 'file:///exports/one.pdf', targetDpi: 200, pageWidth: 595, pageHeight: 842 }
  const pdf = session.createPdf(['b', 'a', 'b'], options)
  assert.deepEqual(calls[0], ['pdf', ['b', 'a', 'b'], options])
  assert.equal(await pdf, 'file:///exports/one.pdf')
  assert.deepEqual(await session.exportImages(['a', 'b'], 'file:///exports'), ['file:///exports/a.png', 'file:///exports/b.jpg'])
  // Samples carry only the inference input and prediction; no page outline crosses the bridge.
  assert.equal(await session.saveCaptureSample('a'), 'sample.jpg')
  assert.deepEqual(calls.slice(1), [['images', ['a', 'b'], 'file:///exports'], ['sample', 'a']])
  native.createPdfResult = async () => ({ code: 'analysis/failed' })
  native.exportImagesResult = async () => ({ code: 'processor/disposed' })
  native.saveCaptureSampleResult = () => { throw new Error('bridge unavailable') }
  await assert.rejects(session.createPdf(['a'], options), (error) => error instanceof errors.ScannerError && error.code === 'analysis/failed')
  await assert.rejects(session.exportImages(['a'], '/exports'), (error) => error.code === 'processor/disposed')
  await assert.rejects(session.saveCaptureSample('a'), (error) => error.code === 'storage/write-failed' && error.cause.message === 'bridge unavailable')
  assert.equal(session.getSession().version, 0)
})


test('session order changes notify subscribers without replacing page metadata', () => {
  const f = sessionFixture(sourceSnapshot(0, { a: sessionPage('a'), b: sessionPage('b') }))
  const session = f.create()
  const before = session.getSession()
  let notifications = 0
  session.subscribe(() => notifications++)
  f.emit({ ...f.current, sourceVersion: 1, pageIds: ['b', 'a'] })
  f.frames.tick()
  assert.deepEqual(session.getSession().pageIds, ['b', 'a'])
  assert.equal(session.getSession().pages, before.pages)
  assert.equal(notifications, 1)
  f.emit({ ...f.current, sourceVersion: 2, pageIds: ['a', 'b'] })
  f.emit({ ...f.current, sourceVersion: 3, pageIds: ['b', 'a'] })
  f.frames.tick()
  assert.equal(notifications, 1)
})

test('exports omit page IDs when using native session order', async () => {
  const f = sessionFixture()
  const calls = []
  f.native.createPdfResult = async (...args) => { calls.push(args); return 'pdf' }
  f.native.exportImagesResult = async (...args) => { calls.push(args); return ['image'] }
  const session = f.create()
  await session.createPdf({ outputPath: '/external/out.pdf' })
  await session.exportImages('/external/images')
  assert.deepEqual(calls, [[undefined, { outputPath: '/external/out.pdf' }], [undefined, '/external/images']])
})


test('superseded operations reject as cancellation, separately from scanner failures', async () => {
  for (const code of ['processor/superseded', 'model/superseded']) {
    await assert.rejects(errors.scannerOperation(async () => ({ code }), 'capture/failed'), error =>
      error instanceof errors.ScannerCancellation && !(error instanceof errors.ScannerError) &&
      error.name === 'AbortError' && error.code === code)
  }
  await assert.rejects(errors.scannerOperation(async () => { throw new errors.ScannerCancellation('processor/superseded') }, 'capture/failed'),
    error => error instanceof errors.ScannerCancellation)
})

function loadTextCamera(processColor, refresh = () => {}) {
  return load('src/TextCamera.tsx', {
    'react': {
      useLayoutEffect: refresh,
      useMemo: (create) => create(),
      useRef: (value) => ({ current: value }),
    },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    'react-native': { processColor },
    'react-native-nitro-modules': { callback: (fn) => fn, getHostComponent: () => 'NativeTextCamera' },
    '../nitrogen/generated/shared/json/TextCameraViewConfig.json': {},
    './ScannerError': errors,
    './TextSession': { getNativeTextSession: (session) => session.native },
  })
}

test('text camera sends concrete defaults', async () => {
  let refreshHandlers = () => {}
  const { TextCamera, DEFAULT_TEXT_REGION } = loadTextCamera(
    (value) => (value === 'red' ? 0xffff0000 : null), (effect) => { refreshHandlers = effect })
  const session = { native: { id: 'native' } }
  const view = TextCamera({ session, guideColor: 'red' })
  refreshHandlers()
  assert.equal(view.type, 'NativeTextCamera')
  assert.equal(view.props.session, session.native)
  assert.equal(view.props.textRegion, DEFAULT_TEXT_REGION)
  assert.equal('guideColor' in view.props, false)
  assert.equal(view.props.guide.colors.ready, 0xffff0000)
  const styled = TextCamera({
    session,
    guide: { colors: { blurred: 'red', focusing: 'nope' }, labels: { ready: 'Hold' }, labelStyle: { color: 'red', fontSize: 16 } },
  })
  assert.equal(styled.props.guide.colors.blurred, 0xffff0000)
  assert.equal(styled.props.guide.colors.focusing, undefined)
  assert.deepEqual(styled.props.guide.labels, { ready: 'Hold' })
  assert.equal(styled.props.guide.labelStyle.color, 0xffff0000)
  assert.equal(styled.props.guide.labelStyle.fontSize, 16)
  assert.deepEqual(TextCamera({ session, guide: false }).props.guide, { hidden: true })
  const layouts = []
  const custom = TextCamera({ session, onGuideLayout: (layout) => layouts.push(layout) })
  refreshHandlers()
  custom.props.onGuideLayout({ box: { x: 1, y: 2, width: 3, height: 4 } })
  assert.deepEqual(layouts, [{ box: { x: 1, y: 2, width: 3, height: 4 } }])
  assert.equal(view.props.analysisFrameWidth, 1280)
  assert.equal(view.props.torch, 'off')
  assert.equal(view.props.focusLock, true)
  assert.equal(view.props.zoom, 1)
  for (const removed of ['textGuide', 'textHighlight', 'allowedCharacters', 'textPattern', 'minLength', 'recognitionRate', 'onTextChange', 'onTooCloseChange', 'onGuideStateChange', 'hybridRef', 'onCameraStateChange', 'onAutofocusChange', 'onBlurChange']) {
    assert.equal(removed in view.props, false, removed)
  }
})

/** A native text session: snapshots by version, observers called on demand, captures answered by [answer]. Each
 * delivery copies the capture, as the bridge builds a new object for every snapshot. */
function fakeTextSession(answer) {
  let snapshot = { version: 0, closed: false, status: 'off' }
  const observers = new Set()
  const delivered = () => (snapshot.capture ? { ...snapshot, capture: { ...snapshot.capture } } : { ...snapshot })
  const native = {
    waits: [],
    includeCharactersCalls: [],
    unsubscribed: 0,
    publish(change) {
      snapshot = { ...snapshot, ...change, version: snapshot.version + 1 }
      for (const observer of [...observers]) observer(delivered())
      return snapshot
    },
    observeResult(onChange) {
      observers.add(onChange)
      return { snapshot: delivered(), unsubscribe: () => { native.unsubscribed++; observers.delete(onChange) } }
    },
    getSnapshot: delivered,
    async captureResult(timeout, includeCharacters) {
      native.waits.push(timeout)
      native.includeCharactersCalls.push(includeCharacters)
      const next = answer()
      if ('code' in next) return next
      snapshot = { ...snapshot, capture: next, version: snapshot.version + 1 }
      // Its own snapshot, taken before the observers run, as native takes it under its lock.
      const own = delivered()
      for (const observer of [...observers]) observer(delivered())
      return own
    },
    clearCapture() { native.publish({ capture: undefined }) },
    async closeResult() { native.publish({ closed: true, capture: undefined, status: 'off' }); return true },
  }
  return native
}

test('text session publishes newer snapshots and captures into itself', async () => {
  const { createTextSession, getNativeTextSession } = load('src/TextSession.ts', { './ScannerError': errors })
  let next = { code: 'camera/unavailable' }
  const native = fakeTextSession(() => next)
  const session = createTextSession(native)
  assert.equal(getNativeTextSession(session), native)
  assert.throws(() => getNativeTextSession({}), (error) => error.code === 'input/invalid')
  const first = session.getSnapshot()
  assert.deepEqual(first, { version: 0, closed: false, status: 'off' })
  let notified = 0
  const unsubscribe = session.subscribe(() => { notified++ })
  native.publish({ status: 'blurred' })
  assert.equal(session.getSnapshot().status, 'blurred')
  assert.equal(notified, 1)
  await assert.rejects(session.capture(), (error) => error.code === 'camera/unavailable')
  next = { uri: 'data:image/jpeg;base64,', width: 10, height: 2, region: { x: 0, y: 0, width: 1, height: 1 }, words: [] }
  const captured = await session.capture({ timeout: 500 })
  assert.equal(captured, session.getSnapshot())
  assert.deepEqual(captured.capture, next)
  assert.deepEqual(native.waits, [2000, 500])
  assert.deepEqual(native.includeCharactersCalls, [false, false])
  // Requesting characters forwards includeCharacters and replaces a same-URI capture that lacked them.
  const wordBounds = { x: 0, y: 0, width: 0.5, height: 1 }
  const wordCorners = {
    topLeft: { x: 0, y: 0 }, topRight: { x: 0.5, y: 0 },
    bottomRight: { x: 0.5, y: 1 }, bottomLeft: { x: 0, y: 1 },
  }
  next = {
    ...next,
    words: [{ text: 'A', bounds: wordBounds, corners: wordCorners, line: 0, confidence: 0.9, characters: [{ text: 'A', bounds: wordBounds, corners: wordCorners, confidence: 0.9 }] }],
  }
  const withChars = await session.capture({ timeout: 250, includeCharacters: true })
  assert.deepEqual(native.includeCharactersCalls, [false, false, true])
  assert.equal(withChars.capture.words[0].characters.length, 1)
  // A status change brings a new copy of the same still; the published capture stays the same object, so a selection
  // over it stays.
  native.publish({ status: 'ready' })
  assert.equal(session.getSnapshot().status, 'ready')
  assert.equal(session.getSnapshot().capture, withChars.capture)
  session.clearCapture()
  assert.equal('capture' in session.getSnapshot(), false)
  unsubscribe()
  const seen = notified
  native.publish({ status: 'ready' })
  assert.equal(notified, seen)
  await session.close()
  assert.equal(session.getSnapshot().closed, true)
  assert.equal(native.unsubscribed, 1)
  assert.equal(session.close(), session.close())
})

test('text session capture resolves with its own capture when a listener clears it meanwhile', async () => {
  const { createTextSession } = load('src/TextSession.ts', { './ScannerError': errors })
  const still = { uri: 'file:///still.jpg', width: 10, height: 2, region: { x: 0, y: 0, width: 1, height: 1 }, words: [] }
  const native = fakeTextSession(() => still)
  const session = createTextSession(native)
  session.subscribe(() => { if (session.getSnapshot().capture) session.clearCapture() })
  const captured = await session.capture()
  assert.deepEqual(captured.capture, still)
  assert.equal('capture' in session.getSnapshot(), false)
  assert.ok(session.getSnapshot().version > captured.version)
})

test('text session ignores versions older than the one it published', () => {
  const { createTextSession } = load('src/TextSession.ts', { './ScannerError': errors })
  let deliver
  const native = {
    observeResult(onChange) { deliver = onChange; return { snapshot: { version: 3, closed: false, status: 'ready' }, unsubscribe() {} } },
  }
  const session = createTextSession(native)
  deliver({ version: 5, closed: false, status: 'capturing' })
  deliver({ version: 4, closed: false, status: 'focusing' })
  assert.equal(session.getSnapshot().version, 5)
  assert.equal(session.getSnapshot().status, 'capturing')
})

test('text selection joins words by line and picks boxes in reading order', () => {
  const selection = load('src/TextSelection.tsx', {
    'react': {}, 'react/jsx-runtime': {}, 'react-native': { StyleSheet: { create: (styles) => styles } },
    './TextSelectionGesture': selectionGesture,
  })
  const word = (text, line, x, y) => ({
    text, line, confidence: 1, bounds: { x, y, width: 0.2, height: 0.1 },
    corners: { topLeft: { x, y }, topRight: { x: x + 0.2, y }, bottomRight: { x: x + 0.2, y: y + 0.1 }, bottomLeft: { x, y: y + 0.1 } },
  })
  const words = [word('TITLE', 0, 0.1, 0.1), word('hello', 1, 0.1, 0.5), word('world', 1, 0.4, 0.5)]
  assert.equal(selection.selectedText(words), 'TITLE' + String.fromCharCode(10) + 'hello world')
  assert.equal(selection.selectedText([]), '')
  // The word under the finger, in a 100 by 100 view; a point between lines picks nothing.
  const fit = { left: 0, top: 0, width: 100, height: 100 }
  assert.equal(selection.wordAt(words, 50, 55, fit, 1.5)?.text, 'world')
  assert.equal(selection.wordAt(words, 50, 61, fit, 1.5)?.text, 'world')
  assert.equal(selection.wordAt(words, 20, 30, fit, 1.5), undefined)
  // A fast slide from left of 'hello' to right of 'world' crosses both, in travel order, each once.
  assert.deepEqual(selection.wordsAlong(words, { x: 5, y: 55 }, { x: 70, y: 55 }, fit, 1.5).map((w) => w.text), ['hello', 'world'])
  assert.deepEqual(selection.wordsAlong(words, { x: 70, y: 55 }, { x: 5, y: 55 }, fit, 1.5).map((w) => w.text), ['world', 'hello'])
  assert.deepEqual(selection.wordsAlong(words, { x: 5, y: 35 }, { x: 70, y: 35 }, fit, 1.5), [])
  // A slide starting on 'hello', within a wide slop of 'world', enters neither; one that never moves enters nothing.
  assert.deepEqual(selection.wordsAlong(words, { x: 29, y: 55 }, { x: 25, y: 55 }, fit, 12), [])
  assert.deepEqual(selection.wordsAlong(words, { x: 50, y: 55 }, { x: 50, y: 55 }, fit, 1.5), [])
  // Leaving 'hello' for 'world' enters only 'world'.
  assert.deepEqual(selection.wordsAlong(words, { x: 25, y: 55 }, { x: 50, y: 55 }, fit, 12).map((w) => w.text), ['world'])
  // A diagonal that clips only the top right corner of 'hello', between any two points 3 apart along it.
  assert.deepEqual(selection.wordsAlong(words, { x: 20.5, y: 41 }, { x: 40.5, y: 61 }, fit, 0).map((w) => w.text), ['hello'])
  // Beyond the corner, the hit area is rounded as wordAt measures it: within the slop of the corner hits, outside misses.
  assert.deepEqual(selection.wordsAlong(words, { x: 31.6, y: 47.6 }, { x: 30.5, y: 49 }, fit, 1.5).map((w) => w.text), ['hello'])
  assert.deepEqual(selection.wordsAlong(words, { x: 30.9, y: 48.1 }, { x: 31.9, y: 49.1 }, fit, 1.5), [])
  // A word slanted 45 degrees in a square image: its box runs along the slant around its centre.
  const slanted = { text: 'up', line: 0, confidence: 1, bounds: { x: 0, y: 0, width: 1, height: 1 },
    corners: { topLeft: { x: 0, y: 0 }, topRight: { x: 0.5, y: 0.5 }, bottomRight: { x: 0.4, y: 0.6 }, bottomLeft: { x: -0.1, y: 0.1 } } }
  const shape = selection.wordShape(slanted, 0, 0, 100, 100)
  assert.ok(Math.abs(shape.angle - Math.PI / 4) < 1e-9)
  assert.ok(Math.abs(shape.length - Math.hypot(50, 50)) < 1e-9)
  assert.ok(Math.abs(shape.thickness - Math.hypot(10, 10)) < 1e-9)
  assert.ok(Math.abs(shape.x - 20) < 1e-9 && Math.abs(shape.y - 30) < 1e-9)
})

/** A TextSelection over a 100 point square view showing 'hello' and 'world' side by side, with its gesture handlers
 * and every reported text. The view's origin is at page (100, 200). */
function driveTextSelection(clock = Date) {
  const driven = { config: undefined, reports: [] }
  let states = 0
  const selection = load('src/TextSelection.tsx', {
    // The first state is the view's size, so image fractions are points.
    'react': {
      useState: (value) => [states++ === 0 ? { width: 100, height: 100 } : value, () => {}],
      useRef: (value) => ({ current: value }),
      useMemo: (create) => create(),
      useLayoutEffect: (fn) => { fn() },
      useEffect: () => {},
    },
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' },
    'react-native': {
      StyleSheet: {
        create: (styles) => styles,
        absoluteFill: {},
        flatten: (style) => (Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style ?? {}),
      },
      PanResponder: { create: (handlers) => { driven.config = handlers; return { panHandlers: {} } } },
      Image: 'Image', View: 'View',
    },
    './TextSelectionGesture': selectionGesture,
  }, clock)
  const word = (text, x) => ({
    text, line: 0, confidence: 1, bounds: { x, y: 0.5, width: 0.2, height: 0.1 },
    corners: { topLeft: { x, y: 0.5 }, topRight: { x: x + 0.2, y: 0.5 }, bottomRight: { x: x + 0.2, y: 0.6 }, bottomLeft: { x, y: 0.6 } },
  })
  const capture = { uri: 'data:', width: 100, height: 100, words: [word('hello', 0.1), word('world', 0.4)] }
  selection.TextSelection({ capture, onSelectionChange: (words, text) => driven.reports.push(text) })
  const press = (x, y) => driven.config.onPanResponderGrant({ nativeEvent: { locationX: x, locationY: y, pageX: 100 + x, pageY: 200 + y } })
  const gesture = (from, to) => ({ x0: 100 + from.x, y0: 200 + from.y, dx: to.x - from.x, dy: to.y - from.y })
  driven.move = (from, to) => driven.config.onPanResponderMove({ nativeEvent: {} }, gesture(from, to))
  driven.lift = (from, to, last = to) =>
    driven.config.onPanResponderRelease({ nativeEvent: { pageX: 100 + to.x, pageY: 200 + to.y } }, gesture(from, last))
  driven.press = press
  return driven
}

test('text selection picks the word under the lift when it lies past the last move', () => {
  const driven = driveTextSelection()
  // Pressed in the gap left of 'hello'; the release keeps the last move's travel, and only its own page point
  // reaches 'world'.
  const from = { x: 5, y: 55 }
  driven.press(from.x, from.y)
  driven.move(from, { x: 15, y: 55 })
  driven.lift(from, { x: 55, y: 55 }, { x: 15, y: 55 })
  assert.deepEqual(driven.reports, ['hello world'])
})

test('text selection double tap fills or clears by the first tap, and restores on interruption', () => {
  let now = 0
  const driven = driveTextSelection({ now: () => now })
  const hello = { x: 15, y: 55 }
  const world = { x: 55, y: 55 }
  const tap = (at, point, lift = point) => {
    now = at
    driven.press(point.x, point.y)
    driven.lift(point, lift)
  }
  // On unselected 'hello': the first tap adds it, the second fills the selection.
  tap(0, hello)
  tap(200, hello)
  assert.deepEqual(driven.reports, ['hello', 'hello world'])
  // A slide that removes both words is interrupted: the reported selection comes back, so a tap removes 'world' alone.
  now = 1000
  driven.press(hello.x, hello.y)
  driven.move(hello, world)
  driven.config.onPanResponderTerminate()
  tap(1100, world)
  assert.deepEqual(driven.reports.slice(2), ['hello'])
  // On selected 'hello': the first tap removes it, the second clears everything, reported too.
  tap(1500, world)
  tap(2000, hello)
  tap(2200, hello)
  assert.deepEqual(driven.reports.slice(3), ['hello world', 'world', ''])
  // Too slow for a double tap: each tap toggles.
  tap(3000, hello)
  tap(3400, hello)
  assert.deepEqual(driven.reports.slice(6), ['hello', ''])
  // A press that lifts past a tap's travel, with no move reported, is a slide: the next tap only toggles.
  tap(4000, hello, { x: 27, y: 55 })
  tap(4100, hello)
  assert.deepEqual(driven.reports.slice(8), ['hello', ''])
})

test('text selection places its image anywhere in the view', () => {
  const selection = load('src/TextSelection.tsx', {
    'react': {}, 'react/jsx-runtime': {}, 'react-native': { StyleSheet: { create: (styles) => styles } },
    './TextSelectionGesture': selectionGesture,
  })
  // A full-screen view with its image at the bottom, above 100 points of controls.
  assert.deepEqual(selection.fitImage({ width: 400, height: 800 }, 1000, 200, { y: 1 }, { bottom: 100 }),
    { left: 0, top: 620, width: 400, height: 80 })
  assert.deepEqual(selection.fitImage({ width: 400, height: 800 }, 1000, 200),
    { left: 0, top: 360, width: 400, height: 80 })
})

test('createTextSession forwards options unchanged, validates enums and propagates failure messages', () => {
  const received = []
  let nextResult = fakeTextSession(() => ({ code: 'camera/unavailable' }))
  const textSessionModule = load('src/TextSession.ts', { './ScannerError': errors })
  const { DocumentScanner } = load('src/index.ts', {
    'react-native': { Platform: { OS: 'android' } },
    './Processor': {
      nativeProcessor: {
        createTextSessionResult: (options) => {
          received.push(options)
          return nextResult
        },
      },
    },
    './TextRecognition': textRecognition, './ScannerError': errors,
    './ScanSession': sessionAdapter,
    './DocumentScanner': {}, './DocumentCropEditor': {}, './ImageViewer': {}, './ImagePager': {}, './PageThumbnail': {}, './CameraPermission': {}, './TextCamera': {}, './TextSelection': {},
    './TextSession': textSessionModule,
  })

  DocumentScanner.createTextSession()
  const opts = {
    recognition: {
      android: { script: 'chinese' },
      ios: { languages: ['zh-Hans', 'en-US'], recognitionLevel: 'fast', languageCorrection: true },
    },
  }
  DocumentScanner.createTextSession(opts)
  assert.equal(received.length, 2)
  assert.equal(received[0], undefined)
  assert.strictEqual(received[1], opts)

  // Unknown or non-string enum values fail with input/invalid without calling native.
  assert.throws(
    () => DocumentScanner.createTextSession({ recognition: { android: { script: 'arabic' } } }),
    (error) => error instanceof errors.ScannerError && error.code === 'input/invalid',
  )
  assert.throws(
    () => DocumentScanner.createTextSession({ recognition: { android: { script: ['latin'] } } }),
    (error) => error instanceof errors.ScannerError && error.code === 'input/invalid',
  )
  assert.throws(
    () => DocumentScanner.createTextSession({ recognition: { ios: { recognitionLevel: 'turbo' } } }),
    (error) => error instanceof errors.ScannerError && error.code === 'input/invalid',
  )
  assert.throws(
    () => DocumentScanner.createTextSession({ recognition: { ios: { recognitionLevel: ['fast'] } } }),
    (error) => error instanceof errors.ScannerError && error.code === 'input/invalid',
  )
  assert.equal(received.length, 2)

  // Native input/unsupported failure preserves its diagnostic message.
  nextResult = { code: 'input/unsupported', message: "Android text recognition script 'chinese' is not bundled." }
  assert.throws(
    () => DocumentScanner.createTextSession({ recognition: { android: { script: 'chinese' } } }),
    (error) => error instanceof errors.ScannerError
      && error.code === 'input/unsupported'
      && error.message.includes('chinese'),
  )

  // Public export surface includes the new recognition option types.
  const indexSource = require('node:fs').readFileSync(path.join(__dirname, 'index.ts'), 'utf8')
  for (const symbol of ['TextSessionOptions', 'TextRecognitionOptions', 'TextScript']) {
    assert.match(indexSource, new RegExp(`export type \\{[^}]*\\b${symbol}\\b[^}]*\\}`), `src/index.ts must export ${symbol}`)
  }
})

test('text selection controller drives imperative tap, drag, cancel and capture replacement', () => {
  const word = (text, x) => ({
    text, line: 0, confidence: 1, bounds: { x, y: 0.5, width: 0.2, height: 0.1 },
    corners: { topLeft: { x, y: 0.5 }, topRight: { x: x + 0.2, y: 0.5 }, bottomRight: { x: x + 0.2, y: 0.6 }, bottomLeft: { x, y: 0.6 } },
  })
  const first = { uri: 'data:1', width: 100, height: 100, words: [word('hello', 0.1), word('world', 0.4)] }
  const second = { uri: 'data:2', width: 100, height: 100, words: [word('other', 0.1)] }
  const reports = []
  let latestSelected = new Set()
  const controller = new selectionGesture.TextSelectionController((next) => { latestSelected = next })
  const target = (capture) => ({
    capture,
    image: { left: 0, top: 0, width: 100, height: 100 },
    onSelectionChange: (_words, text) => reports.push(text),
  })

  // Tap selects a word; tapping empty space clears and reports empty.
  assert.equal(controller.tap({ x: 15, y: 55 }, target(first)), true)
  assert.deepEqual(reports, ['hello'])
  assert.equal(controller.tap({ x: 95, y: 5 }, target(first)), true)
  assert.deepEqual(reports, ['hello', ''])
  assert.equal(controller.tap({ x: 95, y: 5 }, target(first)), false)

  // Drag adds both words; a cancelled removal drag restores the reported selection.
  controller.begin({ x: 15, y: 55 }, target(first))
  controller.move({ x: 55, y: 55 }, target(first))
  controller.finish(target(first))
  assert.deepEqual(reports, ['hello', '', 'hello world'])

  controller.begin({ x: 15, y: 55 }, target(first))
  controller.move({ x: 55, y: 55 }, target(first))
  assert.equal(latestSelected.size, 0)
  controller.cancel(target(first))
  assert.equal(latestSelected.size, 2)
  assert.deepEqual(reports, ['hello', '', 'hello world'])

  // Capture replacement invalidates an active drag without reporting.
  controller.begin({ x: 15, y: 55 }, target(first))
  assert.equal(controller.move({ x: 55, y: 55 }, target(second)), false)
  assert.equal(controller.finish(target(second)), false)
  assert.deepEqual(reports, ['hello', '', 'hello world'])
})

test('session OCR cache evicts removed and superseded pages, guards late callbacks and clones cached words', async () => {
  const mkWord = (text) => ({
    text, line: 0, confidence: 0.9, bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
    corners: { topLeft: { x: 0.1, y: 0.2 }, topRight: { x: 0.4, y: 0.2 }, bottomRight: { x: 0.4, y: 0.25 }, bottomLeft: { x: 0.1, y: 0.25 } },
  })
  const page = (id, rev) => ({
    id, revision: rev, readyRevision: rev, analyzing: false, rendering: false, ready: true,
    corners: FULL_SESSION_CORNERS, options: { filter: 'none', removeShadows: true },
  })
  const fixture = sessionFixture(sourceSnapshot(1, { p1: page('p1', 1) }))
  const pendingScans = []
  fixture.native.readPageTextResult = (pageId, _options, onProgress) => {
    const scan = { pageId, onProgress, cancelled: false }
    pendingScans.push(scan)
    return { cancel: () => { scan.cancelled = true } }
  }
  const session = fixture.create()

  // First scan completes across two bands for revision 1; mutating an intermediate band's word before completion
  // must not corrupt the cached result.
  const firstEvents = []
  session.readPageText('p1', undefined, (event) => {
    firstEvents.push(event)
    if (!event.done && event.words.length > 0) {
      event.words[0].text = 'mutated-mid-scan'
      event.words[0].bounds.x = 0.99
    }
  })
  assert.equal(pendingScans.length, 1)
  pendingScans[0].onProgress({ pageId: 'p1', revision: 1, band: { y: 0, height: 0.5 }, progress: 0.5, words: [mkWord('serial')], done: false })
  pendingScans[0].onProgress({ pageId: 'p1', revision: 1, band: { y: 0.5, height: 0.5 }, progress: 1, words: [mkWord('42')], done: true })
  assert.equal(firstEvents.length, 2)

  // Mutating delivered final-band words must also not corrupt the cached replay.
  firstEvents[1].words[0].text = 'mutated-final'
  firstEvents[1].words.push(mkWord('extra'))
  const cachedEvents = []
  session.readPageText('p1', undefined, (event) => cachedEvents.push(event))
  assert.equal(pendingScans.length, 1)
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.equal(cachedEvents.length, 1)
  assert.deepEqual(cachedEvents[0].words.map((w) => w.text), ['serial', '42'])
  assert.equal(cachedEvents[0].words[0].bounds.x, 0.1)
  cachedEvents[0].words[0].text = 'mutated-again'
  const secondCached = []
  session.readPageText('p1', undefined, (event) => secondCached.push(event))
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.deepEqual(secondCached[0].words.map((w) => w.text), ['serial', '42'])

  // Superseding readyRevision evicts the cached entry; a late completion for revision 1 is not re-admitted.
  fixture.emit(sourceSnapshot(2, { p1: page('p1', 2) }))
  fixture.frames.tick()
  session.readPageText('p1', undefined, () => {})
  assert.equal(pendingScans.length, 2)
  pendingScans[1].onProgress({ pageId: 'p1', revision: 1, band: { y: 0, height: 1 }, progress: 1, words: [mkWord('stale')], done: true })
  session.readPageText('p1', undefined, () => {})
  assert.equal(pendingScans.length, 3)
  pendingScans[2].onProgress({ pageId: 'p1', revision: 2, band: { y: 0, height: 1 }, progress: 1, words: [mkWord('fresh')], done: true })

  // Removing the page evicts its cache entry and prevents late admission.
  fixture.emit(sourceSnapshot(3, {}))
  fixture.frames.tick()
  session.readPageText('p1', undefined, () => {})
  assert.equal(pendingScans.length, 4)
  pendingScans[3].onProgress({ pageId: 'p1', revision: 2, band: { y: 0, height: 1 }, progress: 1, words: [mkWord('ghost')], done: true })

  // Closing the session prevents late callbacks from repopulating the cache.
  fixture.emit(sourceSnapshot(4, { p2: page('p2', 1) }))
  fixture.frames.tick()
  session.readPageText('p2', undefined, () => {})
  assert.equal(pendingScans.length, 5)
  const closing = session.close()
  fixture.frames.tick()
  pendingScans[4].onProgress({ pageId: 'p2', revision: 1, band: { y: 0, height: 1 }, progress: 1, words: [mkWord('after-close')], done: true })
  fixture.finishClose()
  await closing
})

test('session findText reads pages in order, stops at the first match and reports failures and aborts', async () => {
  const mkWord = (text) => ({
    text, line: 0, confidence: 0.9, bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
    corners: { topLeft: { x: 0.1, y: 0.2 }, topRight: { x: 0.4, y: 0.2 }, bottomRight: { x: 0.4, y: 0.25 }, bottomLeft: { x: 0.1, y: 0.25 } },
  })
  const fixture = sessionFixture(sourceSnapshot(1, { p1: sessionPage('p1'), p2: sessionPage('p2'), p3: sessionPage('p3') }))
  const scans = []
  fixture.native.readPageTextResult = (pageId, options, onProgress) => {
    const scan = { pageId, options, onProgress, cancelled: false }
    scans.push(scan)
    return { cancel: () => { scan.cancelled = true } }
  }
  const session = fixture.create()
  const band = (scan, words, done, failure) => scan.onProgress({
    pageId: scan.pageId, revision: 1, band: { y: 0, height: 1 }, progress: done ? 1 : 0.5, words: words.map(mkWord), done, failure,
  })
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const matcher = (words, pageId) => words.find((word) => word.text === 'SN42') ? `${pageId}:SN42` : undefined

  const found = session.findText(['p1', 'p2', 'p3'], matcher, { includeCharacters: true })
  assert.equal(scans.length, 1)
  assert.equal(scans[0].pageId, 'p1')
  assert.equal(scans[0].options.includeCharacters, true)
  assert.equal('signal' in scans[0].options, false)
  band(scans[0], ['other'], false)
  band(scans[0], ['text'], true)
  assert.equal(scans.length, 2)
  assert.equal(scans[1].pageId, 'p2')
  band(scans[1], ['SN42'], false)
  assert.deepEqual(await found, { pageId: 'p2', revision: 1, match: 'p2:SN42' })
  assert.equal(scans[1].cancelled, true)
  assert.equal(scans.length, 2)

  // The completed first page replays from the cache; no page matching resolves undefined.
  const none = session.findText(['p1'], () => undefined, { includeCharacters: true })
  await settle()
  assert.equal(scans.length, 2)
  assert.equal(await none, undefined)
  assert.equal(await session.findText([], matcher), undefined)

  const failed = session.findText(['p3'], matcher)
  band(scans[2], [], true, { code: 'analysis/failed' })
  await assert.rejects(failed, (error) => error.name === 'ScannerError' && error.code === 'analysis/failed')

  const throwing = session.findText(['p3'], () => { throw new Error('matcher') })
  band(scans[3], ['x'], false)
  await assert.rejects(throwing, /matcher/)
  assert.equal(scans[3].cancelled, true)

  const controller = new AbortController()
  const aborted = session.findText(['p3'], matcher, { signal: controller.signal })
  controller.abort()
  await assert.rejects(aborted, (error) => error.name === 'AbortError')
  assert.equal(scans[4].cancelled, true)
  band(scans[4], ['SN42'], true)

  const preAborted = session.findText(['p3'], matcher, { signal: controller.signal })
  await assert.rejects(preAborted, (error) => error.name === 'AbortError')
  assert.equal(scans.length, 5)

  await assert.rejects(
    session.findText([], matcher, { recognition: { android: { script: 'bogus' } } }),
    (error) => error.name === 'ScannerError' && error.code === 'input/invalid',
  )

  const midController = new AbortController()
  const abortedInMatch = session.findText(['p2', 'p3'], () => {
    midController.abort()
    return undefined
  }, { signal: midController.signal })
  band(scans[5], ['x'], true)
  await assert.rejects(abortedInMatch, (error) => error.name === 'AbortError')
  assert.equal(scans.length, 6)

  const closedDuring = session.findText(['p3'], matcher)
  assert.equal(scans.length, 7)
  const closing = session.close()
  await assert.rejects(closedDuring, (error) => error.name === 'ScannerError' && error.code === 'processor/disposed')
  assert.equal(scans[6].cancelled, true)
  await assert.rejects(
    session.findText(['p1'], matcher),
    (error) => error.name === 'ScannerError' && error.code === 'processor/disposed',
  )
  fixture.finishClose()
  await closing
})

test('example search matches phrases, stops on first matching band and cancels when hidden', () => {
  const slots = []
  const effects = []
  let cursor = 0
  const searchModule = load('example/hooks/usePageTextSearch.ts', {
    'react': {
      useState: (initial) => {
        const index = cursor++
        if (!(index in slots)) slots[index] = initial
        return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
      },
      useRef: (initial) => {
        const index = cursor++
        if (!(index in slots)) slots[index] = { current: initial }
        return slots[index]
      },
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useLayoutEffect: (fn) => fn(),
      useEffect: (fn, deps) => {
        const index = cursor++
        const prev = slots[index]
        if (!prev || !deps || deps.some((value, i) => !Object.is(value, prev.deps[i]))) {
          effects.push(() => {
            prev?.cleanup?.()
            slots[index] = { deps, cleanup: fn() }
          })
        }
      },
    },
    'react-native': { Keyboard: { dismiss() {} } },
    'react-native-document-scanner': { ScannerError: errors.ScannerError },
  })

  const word = (text, line, x, y) => ({
    text, line, confidence: 1, bounds: { x, y, width: 0.25, height: 0.0625 },
    corners: { topLeft: { x, y }, topRight: { x: x + 0.25, y }, bottomRight: { x: x + 0.25, y: y + 0.0625 }, bottomLeft: { x, y: y + 0.0625 } },
  })
  const phraseMatches = searchModule.findPhraseMatches(
    [word('Serial', 0, 0.125, 0.125), word('No', 0, 0.375, 0.125), word('42', 0, 0.625, 0.125)],
    'serial no',
  )
  assert.equal(phraseMatches.length, 1)
  assert.equal(phraseMatches[0].text, 'Serial No')
  assert.deepEqual(phraseMatches[0].bounds, { x: 0.125, y: 0.125, width: 0.5, height: 0.0625 })

  const scans = []
  const focused = []
  const session = {
    readPageText: (pageId, _options, onProgress) => {
      const scan = { pageId, onProgress, cancelled: false }
      scans.push(scan)
      return { cancel: () => { scan.cancelled = true } }
    },
  }
  const render = (visible = true) => {
    cursor = 0
    const result = searchModule.usePageTextSearch({
      session, pageId: 'p1', readyRevision: 1, ready: true, visible,
      onFocusMatch: (bounds) => focused.push(bounds),
      onError: () => {},
    })
    while (effects.length > 0) effects.shift()()
    return result
  }

  let state = render(true)
  state.setQuery('serial no')
  state = render(true)
  state.runSearch()
  assert.equal(scans.length, 1)
  scans[0].onProgress({
    pageId: 'p1', revision: 1, band: { y: 0, height: 0.3 }, progress: 0.3,
    words: [word('Serial', 0, 0.1, 0.1), word('No', 0, 0.35, 0.1)], done: false,
  })
  assert.equal(scans[0].cancelled, true)
  assert.equal(focused.length, 1)
  state = render(true)
  assert.equal(state.matches.length, 1)

  // Closing and reopening search on the same page clears previous matches.
  state.closeSearch()
  state = render(true)
  state.openSearch()
  state = render(true)
  assert.equal(state.open, true)
  assert.equal(state.matches.length, 0)
  assert.equal(state.activeMatch, undefined)

  // Starting another scan and hiding the review cancels the active scan.
  state = render(true)
  state.setQuery('missing')
  state = render(true)
  state.runSearch()
  assert.equal(scans.length, 2)
  assert.equal(scans[1].cancelled, false)
  render(false)
  assert.equal(scans[1].cancelled, true)
})

test('disabling textReading cleans up imperative gesture handles so later taps do not alter selection', () => {
  const fixture = sessionFixture()
  const session = fixture.create()
  const makeReact = () => {
    const slots = []
    let cursor = 0
    const layoutCleanups = []
    return {
      begin: () => { cursor = 0 },
      unmount: () => { while (layoutCleanups.length > 0) layoutCleanups.pop()() },
      api: {
        forwardRef: (render) => render,
        useImperativeHandle: () => {},
        useState: (initial) => {
          const index = cursor++
          if (!(index in slots)) slots[index] = initial
          return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
        },
        useRef: (initial) => {
          const index = cursor++
          if (!(index in slots)) slots[index] = { current: initial }
          return slots[index]
        },
        useMemo: (create, deps) => {
          const index = cursor++
          const prev = slots[index]
          if (!prev || !deps || deps.some((value, i) => !Object.is(value, prev.deps[i]))) {
            slots[index] = { value: create(), deps }
          }
          return slots[index].value
        },
        useLayoutEffect: (fn, deps) => {
          const index = cursor++
          const prev = slots[index]
          if (!prev || !deps || deps.some((value, i) => !Object.is(value, prev.deps[i]))) {
            prev?.cleanup?.()
            const cleanup = fn()
            slots[index] = { deps, cleanup }
            if (cleanup) layoutCleanups.push(cleanup)
          }
        },
        useEffect: () => {},
      },
    }
  }

  const jsxRuntime = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) }
  const nitroMock = { callback: (fn) => fn, getHostComponent: () => 'NativeView' }
  const rnMock = {
    StyleSheet: {
      create: (styles) => styles,
      absoluteFill: {},
      flatten: (style) => (Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style ?? {}),
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Image: 'Image',
    View: 'View',
    processColor: () => null,
  }

  const selectionReact = makeReact()
  const { TextSelection } = load('src/TextSelection.tsx', {
    'react': selectionReact.api,
    'react/jsx-runtime': jsxRuntime,
    'react-native': rnMock,
    './TextSelectionGesture': selectionGesture,
  })
  const overlayReact = makeReact()
  const overlayModule = load('src/PageTextOverlay.tsx', {
    'react': overlayReact.api,
    'react/jsx-runtime': jsxRuntime,
    'react-native': rnMock,
    './TextSelection': { TextSelection },
  })
  const viewerReact = makeReact()
  const usePageTextReadingModule = load('src/usePageTextReading.tsx', {
    'react': viewerReact.api,
    'react/jsx-runtime': jsxRuntime,
    'react-native-nitro-modules': nitroMock,
    './PageTextOverlay': overlayModule,
    './TextRecognition': textRecognition,
  })
  const { ImageViewer } = load('src/ImageViewer.tsx', {
    'react': viewerReact.api,
    'react/jsx-runtime': jsxRuntime,
    'react-native': rnMock,
    'react-native-nitro-modules': nitroMock,
    '../nitrogen/generated/shared/json/ImageViewerViewConfig.json': {},
    './ScanSession': sessionAdapter,
    './ScannerError': errors,
    './usePageTextReading': usePageTextReadingModule,
  })

  const word = {
    text: 'serial', line: 0, confidence: 1, bounds: { x: 0.1, y: 0.2, width: 0.4, height: 0.4 },
    corners: { topLeft: { x: 0.1, y: 0.2 }, topRight: { x: 0.5, y: 0.2 }, bottomRight: { x: 0.5, y: 0.6 }, bottomLeft: { x: 0.1, y: 0.6 } },
  }
  const region = { x: 0, y: 0, width: 1, height: 1 }
  const capture = { uri: 'data:1', width: 100, height: 100, region, words: [word] }
  const picked = []

  const renderAll = (textReading) => {
    viewerReact.begin()
    const tree = ImageViewer({
      session,
      pageId: 'p1',
      textReading,
      onTextSelectionChange: (_words, text) => picked.push(text),
    }, null)
    const [nativeView, overlayEl] = tree.props.children
    if (!overlayEl) {
      overlayReact.unmount()
      selectionReact.unmount()
      return { nativeView }
    }
    overlayReact.begin()
    const overlayRoot = overlayModule.PageTextOverlay(overlayEl.props)
    const clip = overlayRoot.props.children
    if (clip) {
      selectionReact.begin()
      TextSelection(clip.props.children.props)
    } else {
      selectionReact.unmount()
    }
    return { nativeView, overlayRoot }
  }

  // Mount with textReading, lay out overlay, receive ready capture, and select word via native onTap.
  let rendered = renderAll({ region })
  rendered.overlayRoot.props.onLayout({ nativeEvent: { layout: { width: 100, height: 100 } } })
  rendered.nativeView.props.onTextRead({ pageId: 'p1', status: 'ready', capture, box: region })
  rendered = renderAll({ region })
  rendered.nativeView.props.onTap(0.3, 0.4)
  assert.deepEqual(picked, ['serial'])
  assert.equal(session.getSelectedText(), 'serial')

  // Disable textReading (unmounting overlay and selection); a subsequent native tap must not alter selection or session text.
  rendered = renderAll(undefined)
  rendered.nativeView.props.onTap(0.9, 0.9)
  rendered.nativeView.props.onTap(0.3, 0.4)
  assert.deepEqual(picked, ['serial'])
  assert.equal(session.getSelectedText(), 'serial')
})
