import { useEffect, useLayoutEffect, useRef } from 'react';
import { Animated, Text, TextInput, View } from 'react-native';
import type { ImageFrame } from 'react-native-document-scanner';
import type { PageTextSearch } from '../hooks/usePageTextSearch';
import { styles } from '../styles';
import { ActionButton } from './ActionButton';

interface PageSearchOverlayProps {
  visible: boolean;
  pageReady: boolean;
  search: PageTextSearch;
  getImageFrame: () => ImageFrame | undefined;
  onCopyMatch: (text: string) => void;
}

const MATCH_PADDING = 3;

export function PageSearchOverlay({
  visible,
  pageReady,
  search,
  getImageFrame,
  onCopyMatch,
}: PageSearchOverlayProps) {
  const bandLeft = useRef(new Animated.Value(0)).current;
  const bandWidth = useRef(new Animated.Value(0)).current;
  const bandTop = useRef(new Animated.Value(0)).current;
  const bandHeight = useRef(new Animated.Value(0)).current;

  const matchLeft = useRef(new Animated.Value(0)).current;
  const matchTop = useRef(new Animated.Value(0)).current;
  const matchWidth = useRef(new Animated.Value(0)).current;
  const matchHeight = useRef(new Animated.Value(0)).current;
  const matchOpacity = useRef(new Animated.Value(0)).current;

  const getFrameRef = useRef(getImageFrame);
  useLayoutEffect(() => {
    getFrameRef.current = getImageFrame;
  });

  useEffect(() => {
    if (!search.open || !search.scanning || !search.scanBand) return;
    const frame = getFrameRef.current();
    if (!frame || frame.width <= 0 || frame.height <= 0) return;
    bandLeft.setValue(frame.x);
    bandWidth.setValue(frame.width);
    const animation = Animated.parallel([
      Animated.timing(bandTop, { toValue: frame.y + search.scanBand.y * frame.height, duration: 140, useNativeDriver: false }),
      Animated.timing(bandHeight, { toValue: search.scanBand.height * frame.height, duration: 140, useNativeDriver: false }),
    ]);
    animation.start();
    return () => { animation.stop(); };
  }, [search.open, search.scanning, search.scanBand, bandLeft, bandWidth, bandTop, bandHeight]);

  // Continuously align the active match highlight while visible so manual pan and zoom stay locked to the word.
  const activeBounds = visible && search.open && !search.scanning ? search.activeMatch?.bounds : undefined;
  useEffect(() => {
    if (!activeBounds) {
      matchOpacity.setValue(0);
      return;
    }
    let frameId: number | undefined;
    let lastX = NaN;
    let lastY = NaN;
    let lastW = NaN;
    let lastH = NaN;
    const sync = () => {
      const frame = getFrameRef.current();
      if (frame && frame.width > 0 && frame.height > 0) {
        if (frame.x !== lastX || frame.y !== lastY || frame.width !== lastW || frame.height !== lastH) {
          lastX = frame.x;
          lastY = frame.y;
          lastW = frame.width;
          lastH = frame.height;
          matchLeft.setValue(frame.x + activeBounds.x * frame.width - MATCH_PADDING);
          matchTop.setValue(frame.y + activeBounds.y * frame.height - MATCH_PADDING);
          matchWidth.setValue(activeBounds.width * frame.width + MATCH_PADDING * 2);
          matchHeight.setValue(activeBounds.height * frame.height + MATCH_PADDING * 2);
          matchOpacity.setValue(1);
        }
      } else if (!Number.isNaN(lastX)) {
        lastX = NaN;
        matchOpacity.setValue(0);
      }
      if (typeof requestAnimationFrame === 'function') {
        frameId = requestAnimationFrame(sync);
      }
    };
    sync();
    return () => {
      if (frameId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
      }
    };
  }, [activeBounds, matchLeft, matchTop, matchWidth, matchHeight, matchOpacity]);

  if (!search.open) return null;

  return (
    <>
      {search.scanning && search.scanBand && (
        <Animated.View
          pointerEvents="none"
          style={[styles.scanBand, { left: bandLeft, width: bandWidth, top: bandTop, height: bandHeight }]}
        />
      )}
      {activeBounds && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.searchMatch,
            { left: matchLeft, top: matchTop, width: matchWidth, height: matchHeight, opacity: matchOpacity },
          ]}
        />
      )}
      {pageReady && (
        <View style={styles.searchBar}>
          <View style={styles.searchRow}>
            <TextInput
              style={styles.searchInput}
              value={search.query}
              onChangeText={search.setQuery}
              onSubmitEditing={search.runSearch}
              placeholder={search.scanning ? `Scanning ${Math.round(search.progress * 100)}%…` : 'Search text on page…'}
              placeholderTextColor="#8ea0ae"
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              returnKeyType="search"
            />
            <Text style={styles.searchCount}>
              {search.scanning
                ? `${Math.round(search.progress * 100)}%`
                : search.submittedQuery
                  ? `${search.matches.length > 0 ? (search.matchIndex % search.matches.length) + 1 : 0}/${search.matches.length}`
                  : ''}
            </Text>
          </View>
          <View style={styles.searchRow}>
            <ActionButton label="Find" disabled={!search.query.trim() || search.scanning} onPress={search.runSearch} />
            <ActionButton label="Prev" disabled={search.matches.length === 0} onPress={() => search.jumpToMatch(search.matchIndex - 1)} />
            <ActionButton label="Next" disabled={search.matches.length === 0} onPress={() => search.jumpToMatch(search.matchIndex + 1)} />
            {search.activeMatch && (
              <ActionButton
                label="Copy"
                onPress={() => onCopyMatch(search.activeMatch!.text)}
              />
            )}
            <ActionButton label="Close" onPress={search.closeSearch} />
          </View>
        </View>
      )}
    </>
  );
}
