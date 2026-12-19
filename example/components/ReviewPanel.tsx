import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  CropEditor,
  DocumentScanner,
  ImagePager,
  ScannerError,
  type DocumentFilter,
  type CropEditorRef,
  type ImagePagerRef,
  type TextReadingOptions,
  type TextRegion,
} from 'react-native-document-scanner';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { ScanReview } from '../hooks/useScanReview';
import { usePageTextSearch } from '../hooks/usePageTextSearch';
import { usePhotoActions } from '../hooks/usePhotoActions';
import { cyclePhotoMark, diagnosticsAvailable, photoMark } from '../lib/diagnostics';
import { errorMessage } from '../lib/errorMessage';
import { MAX_PAGES, type PageReview } from '../lib/scanSession';
import { colors, styles } from '../styles';
import { ExportSheet } from './ExportSheet';
import { PageSearchOverlay } from './PageSearchOverlay';
import { PageStrip } from './PageStrip';
import { SheetModal } from './SheetModal';
import { PrimaryButton } from './PrimaryButton';
import { ActionButton } from './ActionButton';

const FILTERS: { value: DocumentFilter; label: string }[] = [
  { value: 'none', label: 'Original' },
  { value: 'enhance', label: 'Enhance' },
  { value: 'grayscale', label: 'Gray' },
  { value: 'blackWhite', label: 'B&W' },
];

/** Reading text from a wide line across the middle of the page view, started by a long press or Read text. */
const TEXT_READING: TextReadingOptions = { region: { x: 0.06, y: 0.42, width: 0.88, height: 0.16 } };

const FILTER_LABELS: Record<DocumentFilter, string> = {
  none: 'Original',
  enhance: 'Enhance',
  grayscale: 'Gray',
  blackWhite: 'B&W',
};

interface ReviewProps {
  visible: boolean;
  session: ScanReview;
  /** A sample folder is picked, so a new photo can be saved as a sample. */
  sampling: boolean;
  /** Photo sessions use upright rectangle cropping. */
  rectangle: boolean;
  onNewScan: () => void;
}

/** Retained above the camera: hiding preview or opening crop never unmounts its pager. */
export const ReviewPanel = memo(function ReviewPanel(props: ReviewProps) {
  const review = props.session.screen.type === 'review' ? props.session.screen : null;
  const cropping = review?.cropping ?? false;
  if (!props.session.native) return null;
  return (
    <View
      pointerEvents={props.visible ? 'auto' : 'none'}
      accessibilityElementsHidden={!props.visible}
      importantForAccessibility={props.visible ? 'auto' : 'no-hide-descendants'}
      style={[StyleSheet.absoluteFill, !props.visible && styles.hiddenOverlay]}>
      <PreviewMode {...props} visible={props.visible && !cropping} review={review} cropping={cropping} />
      {props.visible && review && cropping && (
        <CropMode pageId={review.pageId} session={props.session} sampling={props.sampling}
          rectangle={props.rectangle} />
      )}
    </View>
  );
});

function PreviewMode({
  visible,
  session,
  sampling,
  onNewScan,
  review,
  cropping,
}: ReviewProps & { review: PageReview | null; cropping: boolean }) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  // Reading text: whether a page reads, and the words picked from it, also kept on the session.
  const [reading, setReading] = useState(false);
  const [picked, setPicked] = useState('');
  const pager = useRef<ImagePagerRef>(null);
  const { pageIds, page, working } = session;
  // Marks live outside React; read on each render so the label follows the selected page, and bumped after a tap.
  const [, bumpMarks] = useState(0);
  const mark = page ? photoMark(page.id) : undefined;
  const closeExport = useCallback(() => {
    if (!working) setExportOpen(false);
  }, [working]);
  const actions = usePhotoActions(session.native, (operation) => session.run(async () => {
    // iOS presents native dialogs from the current controller. Keep the sheet mounted until they settle.
    if (Platform.OS !== 'ios') closeExport();
    try {
      await operation();
    } finally {
      if (Platform.OS === 'ios') setExportOpen(false);
    }
  }));
  const newPhoto = review?.origin === 'capture';
  const selectedId = session.selectedId;
  const index = session.selectedIndex ?? pageIds.indexOf(selectedId ?? '');
  const editBlocked = working || !page;
  const blocked = working || !page?.ready;
  const canNavigate = visible && !working && !cropping;
  const canNavigateRef = useRef(canNavigate);
  useLayoutEffect(() => {
    canNavigateRef.current = canNavigate;
  });
  const filter = page?.options.filter ?? 'none';
  const shadow = page?.options.removeShadows ?? true;
  const selectPage = useCallback(
    (pageId: string) => {
      if (canNavigateRef.current) session.select(pageId);
    },
    [session.select],
  );
  const failure = page?.renderFailure ?? page?.analysisFailure;
  const failureMessage = useMemo(
    () => (failure ? errorMessage(new ScannerError(failure.code), '') : ''),
    [failure?.code],
  );
  const focusRegion = useCallback((bounds: TextRegion) => {
    pager.current?.focusRegion(bounds);
  }, []);
  const getImageFrame = useCallback(() => pager.current?.getImageFrame(), []);
  const reportSearchError = useCallback((error: unknown) => {
    Alert.alert('Search', errorMessage(error, 'Could not scan page text.'));
  }, []);
  const search = usePageTextSearch({
    session: session.native,
    pageId: page?.id,
    readyRevision: page?.readyRevision,
    ready: Boolean(page?.ready),
    visible,
    onFocusMatch: focusRegion,
    onError: reportSearchError,
  });
  const copyText = useCallback((text: string) => {
    try {
      DocumentScanner.copyText(text);
    } catch (error) {
      Alert.alert('Copy', errorMessage(error, 'Could not copy the text.'));
    }
  }, []);
  const confirmDelete = () => {
    Alert.alert(newPhoto ? 'Delete this photo?' : `Delete page ${index + 1}?`, undefined, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          if (newPhoto) session.dismissReview();
          else if (page) session.deletePage(page.id);
        },
      },
    ]);
  };

  return (
    <SafeAreaView
      pointerEvents={!visible ? 'none' : 'auto'}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
      style={[
        StyleSheet.absoluteFill,
        styles.reviewScreen,
        (!visible) && styles.hiddenOverlay,
      ]}>
      <View style={styles.reviewHeader}>
        <ActionButton label="New scan" style={styles.headerButton} disabled={working} onPress={onNewScan} />
        <Text style={styles.pageCounter}>
          {index + 1} / {pageIds.length}
        </Text>
        {/* Export keeps a new photo: it leaves its review for the pages, where back no longer discards it. */}
        <ActionButton
          label="Export"
          style={styles.headerButton}
          disabled={blocked}
          onPress={() => {
            if (review != null) session.navigate('summary');
            setExportOpen(true);
          }}
        />
      </View>
      <View style={styles.imageEditor}>
        <ImagePager
          ref={pager}
          session={session.native}
          selectedPageId={selectedId ?? ''}
          swipeEnabled={canNavigate}
          onPageChange={session.select}
          onError={(error) => {
            Alert.alert('Page preview', errorMessage(error, 'The page could not be shown.'));
          }}
          textReading={TEXT_READING}
          onTextRead={(read) => {
            setReading(read.status !== 'off');
            if (read.status === 'off') setPicked('');
          }}
          onTextSelectionChange={(_, text) => setPicked(text)}
          style={StyleSheet.absoluteFill}
        />
        <PageSearchOverlay
          visible={visible}
          pageReady={Boolean(page?.ready)}
          search={search}
          getImageFrame={getImageFrame}
          onCopyMatch={copyText}
        />
        {page?.ready && !search.open && (
          <View style={styles.pickedText} pointerEvents="box-none">
            <Text style={styles.pickedTextValue} numberOfLines={2}>
              {!reading ? 'Long press text, or zoom in and read' : picked || 'Select words in the box'}
            </Text>
            {reading && !!picked && (
              <ActionButton label="Copy" onPress={() => copyText(picked)} />
            )}
            {!reading && (
              <ActionButton label="Search" onPress={search.openSearch} />
            )}
            <ActionButton
              label={reading ? 'Done' : 'Read text'}
              onPress={() => (reading ? pager.current?.stopTextReading() : pager.current?.startTextReading())}
            />
          </View>
        )}
        {page?.analyzing && <Text style={styles.imageHint}>Finding the page…</Text>}
        {page?.rendering && <Text style={styles.imageHint}>Updating…</Text>}
        {page?.capture?.soft === true && (
          <Text style={styles.imageHint} accessibilityLiveRegion="polite">
            This photo looks blurry. Retake it if the text is hard to read.
          </Text>
        )}
        {failure && <Text style={styles.imageHint}>{failureMessage}</Text>}
      </View>
      <PageStrip
        session={session.native}
        pageIds={pageIds}
        index={index}
        disabled={!canNavigate}
        onSelect={selectPage}
      />
      <View style={styles.actions}>
        <View style={styles.reviewTools}>
          <ActionButton
            label={`Filter · ${FILTER_LABELS[filter]}`}
            style={styles.reviewTool}
            disabled={editBlocked}
            onPress={() => setFiltersOpen(true)}
          />
          <Toggle
            label="Shadow"
            checked={shadow}
            disabled={editBlocked}
            onPress={() => session.setShadowRemoval(!shadow)}
          />
        </View>
        <View style={styles.reviewTools}>
          {diagnosticsAvailable && page?.capture && (
            <ActionButton
              label={`Photo · ${mark === 'blurry' ? 'Blurry' : mark === 'sharp' ? 'Sharp' : 'Unmarked'}`}
              style={styles.reviewTool}
              onPress={() => {
                cyclePhotoMark(page.id);
                bumpMarks((n) => n + 1);
              }}
            />
          )}
          <ActionButton label="Delete" style={styles.reviewTool} disabled={working} onPress={confirmDelete} />
          <ActionButton
            label="Crop"
            style={styles.reviewTool}
            disabled={editBlocked}
            onPress={session.startCrop}
          />
          <ActionButton
            label="Add page"
            style={styles.reviewTool}
            disabled={blocked || pageIds.length >= MAX_PAGES}
            onPress={() => session.navigate('camera')}
          />
        </View>
      </View>
      <SheetModal visible={filtersOpen} onClose={() => setFiltersOpen(false)}>
        <FilterSheetContent
          filter={filter}
          disabled={editBlocked}
          onSelect={(value) => {
            session.setFilter(value);
            setFiltersOpen(false);
          }}
          onClose={() => setFiltersOpen(false)}
        />
      </SheetModal>
      <SheetModal visible={exportOpen} onClose={closeExport}>
        <ExportSheet
          pageCount={pageIds.length}
          disabled={working}
          onCancel={closeExport}
          onSharePdf={(settings) => { void actions.sharePdf(settings); }}
          onSaveImages={() => { void actions.saveAll(); }}
        />
      </SheetModal>
    </SafeAreaView>
  );
}

function FilterSheetContent({
  filter,
  disabled,
  onSelect,
  onClose,
}: {
  filter: DocumentFilter;
  disabled: boolean;
  onSelect: (value: DocumentFilter) => void;
  onClose: () => void;
}) {
  return (
    <View style={styles.sheet}>
      <Text style={styles.sessionTitle}>Filter</Text>
      {FILTERS.map((item) => (
        <Pressable
          key={item.value}
          accessibilityRole="radio"
          accessibilityState={{ checked: filter === item.value, disabled }}
          disabled={disabled}
          style={[styles.filterChoice, filter === item.value && styles.activeTool]}
          onPress={() => onSelect(item.value)}>
          <Text style={styles.tuningLabel}>{item.label}</Text>
        </Pressable>
      ))}
      <PrimaryButton label="Close" variant="secondary" onPress={onClose} />
    </View>
  );
}

function Toggle({
  label,
  checked,
  disabled,
  onPress,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.tuningSwitch,
        styles.reviewTool,
        checked && styles.activeTool,
        disabled && styles.buttonDisabled,
      ]}>
      <Text style={[styles.tuningLabel, styles.centeredLabel]} numberOfLines={1} adjustsFontSizeToFit>
        {label}
      </Text>
    </Pressable>
  );
}

/** Moves the outline over the whole original photo; Submit re-renders the page with it, Cancel keeps the old one. */
function CropMode({
  pageId,
  session,
  sampling,
  rectangle,
}: {
  pageId: string;
  session: ScanReview;
  sampling: boolean;
  rectangle: boolean;
}) {
  const editor = useRef<CropEditorRef>(null);
  const page = session.page;
  // A sample keeps the original photo, the model's analysis and the live outline, not this editor's corners.
  const saveSample = () => {
    if (!page || !session.native) return;
    void session.run(async () => {
      try {
        const name = await session.native.saveCaptureSample(page.id);
        Alert.alert('Sample saved', name);
      } catch (error) {
        Alert.alert('Sample', errorMessage(error, 'Could not save the sample.'));
      }
    });
  };
  const autoCrop = session.page?.analysis?.candidate != null;
  const setPreset = (preset: 'none' | 'auto') => {
    void session.run(async () => {
      try { await editor.current?.setPreset(preset) }
      catch (error) { Alert.alert('Crop editor', errorMessage(error, 'Could not update the crop.')) }
    });
  };
  return (
    <SafeAreaView style={[StyleSheet.absoluteFill, styles.reviewScreen]}>
      <View style={styles.imageEditor}>
        <CropEditor
          session={session.native}
          pageId={pageId}
          rectangle={rectangle}
          edgeColor={colors.cropEdge}
          activeEdgeColor={colors.cropActiveEdge}
          ref={editor}
          onError={(error) =>
            Alert.alert(
              'Crop editor',
              errorMessage(error, 'The editor could not update the photo.'),
            )
          }
          style={StyleSheet.absoluteFill}
        />
      </View>
      <Text style={styles.diagnostics}>{rectangle ? 'Drag the corners to crop.' : "Drag the corners onto the page's edges."}</Text>
      <View style={styles.actions}>
        <View style={styles.reviewTools}>
          <ActionButton
            label="No crop"
            style={styles.reviewTool}
            onPress={() => setPreset('none')}
          />
          <ActionButton
            label="Auto crop"
            style={styles.reviewTool}
            disabled={!autoCrop || session.working}
            onPress={() => {
              setPreset('auto');
            }}
          />
          {sampling && (
            <ActionButton
              label="Sample"
              style={styles.reviewTool}
              disabled={session.working || !page || page.analyzing}
              onPress={saveSample}
            />
          )}
        </View>
        <View style={styles.actionRow}>
          <PrimaryButton
            disabled={session.working}
            label="Cancel"
            variant="secondary"
            style={styles.actionButton}
            onPress={() => session.cancelCrop()}
          />
          <PrimaryButton
            disabled={session.working}
            label="Submit"
            style={styles.actionButton}
            onPress={() => editor.current && session.submitCrop(editor.current)}
          />
        </View>
      </View>
    </SafeAreaView>
  );
}

