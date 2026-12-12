import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Keyboard } from 'react-native';
import {
  ScannerError,
  type PageTextBand,
  type ScanSession,
  type TextRegion,
  type TextWord,
} from 'react-native-document-scanner';

export interface SearchMatch {
  text: string;
  bounds: TextRegion;
}

/** Finds single-word and multi-word phrase matches across consecutive words on the same line. */
export function findPhraseMatches(words: readonly TextWord[], rawQuery: string): SearchMatch[] {
  const needle = rawQuery.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!needle) return [];
  const byLine = new Map<number, TextWord[]>();
  for (const word of words) {
    const group = byLine.get(word.line);
    if (group) group.push(word);
    else byLine.set(word.line, [word]);
  }
  const results: SearchMatch[] = [];
  for (const lineWords of byLine.values()) {
    const spans: { word: TextWord; start: number; end: number }[] = [];
    let joined = '';
    for (const word of lineWords) {
      if (joined.length > 0) joined += ' ';
      const start = joined.length;
      joined += word.text;
      spans.push({ word, start, end: joined.length });
    }
    const lower = joined.toLowerCase();
    let from = 0;
    while (from <= lower.length - needle.length) {
      const hit = lower.indexOf(needle, from);
      if (hit < 0) break;
      const hitEnd = hit + needle.length;
      const covered = spans.filter((s) => s.end > hit && s.start < hitEnd);
      if (covered.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const { word } of covered) {
          minX = Math.min(minX, word.bounds.x);
          minY = Math.min(minY, word.bounds.y);
          maxX = Math.max(maxX, word.bounds.x + word.bounds.width);
          maxY = Math.max(maxY, word.bounds.y + word.bounds.height);
        }
        results.push({
          text: joined.slice(covered[0]!.start, covered[covered.length - 1]!.end),
          bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
        });
      }
      from = hit + 1;
    }
  }
  return results;
}

export interface PageTextSearchOptions {
  session: ScanSession | undefined;
  pageId: string | undefined;
  readyRevision: number | undefined;
  ready: boolean;
  visible: boolean;
  onFocusMatch: (bounds: TextRegion) => void;
  onError: (error: unknown) => void;
  /** Stop scanning after the first band containing a match; cached full scans still return every match. */
  stopOnFirst?: boolean;
}

export interface PageTextSearch {
  open: boolean;
  query: string;
  submittedQuery: string;
  scanning: boolean;
  progress: number;
  scanBand: PageTextBand | undefined;
  matches: readonly SearchMatch[];
  matchIndex: number;
  activeMatch: SearchMatch | undefined;
  setQuery: (value: string) => void;
  openSearch: () => void;
  closeSearch: () => void;
  runSearch: () => void;
  jumpToMatch: (nextIndex: number) => void;
}

export function usePageTextSearch({
  session,
  pageId,
  readyRevision,
  ready,
  visible,
  onFocusMatch,
  onError,
  stopOnFirst = true,
}: PageTextSearchOptions): PageTextSearch {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [scanBand, setScanBand] = useState<PageTextBand | undefined>(undefined);
  const [matchIndex, setMatchIndex] = useState(0);
  const scanHandleRef = useRef<{ cancel: () => void } | undefined>(undefined);
  const callbacksRef = useRef({ onFocusMatch, onError });
  useLayoutEffect(() => {
    callbacksRef.current = { onFocusMatch, onError };
  });

  const cancelScan = useCallback(() => {
    scanHandleRef.current?.cancel();
    scanHandleRef.current = undefined;
    setScanning(false);
    setScanBand(undefined);
  }, []);

  const pageKey = ready && pageId ? `${pageId}:${readyRevision ?? ''}` : null;
  useEffect(() => {
    cancelScan();
    setProgress(0);
    setMatches([]);
    setSubmittedQuery('');
    setMatchIndex(0);
  }, [pageKey, cancelScan]);

  useEffect(() => {
    if (!visible) cancelScan();
  }, [visible, cancelScan]);

  useEffect(() => () => {
    scanHandleRef.current?.cancel();
    scanHandleRef.current = undefined;
  }, []);

  const activeMatch = matches.length > 0 ? matches[matchIndex % matches.length] : undefined;

  const jumpToMatch = useCallback((nextIndex: number) => {
    if (matches.length === 0) return;
    const wrapped = ((nextIndex % matches.length) + matches.length) % matches.length;
    setMatchIndex(wrapped);
    const target = matches[wrapped];
    if (target) callbacksRef.current.onFocusMatch(target.bounds);
  }, [matches]);

  const runSearch = useCallback(() => {
    const trimmed = query.trim();
    if (!trimmed || !ready || !pageId || !session) return;
    Keyboard?.dismiss?.();
    cancelScan();
    setSubmittedQuery(trimmed);
    setMatchIndex(0);
    setMatches([]);
    setScanning(true);
    setProgress(0);
    setScanBand(undefined);

    const collectedMatches: SearchMatch[] = [];
    let stopped = false;
    let handle: { cancel: () => void } | undefined;
    try {
      handle = session.readPageText(pageId, undefined, (event) => {
        if (stopped) return;
        if (!event.done) setScanBand(event.band);
        if (event.words.length > 0) {
          const bandMatches = findPhraseMatches(event.words, trimmed);
          if (bandMatches.length > 0) {
            const firstMatch = collectedMatches.length === 0;
            collectedMatches.push(...bandMatches);
            setMatches([...collectedMatches]);
            if (firstMatch) {
              if (stopOnFirst && !event.done) {
                stopped = true;
                handle?.cancel();
                scanHandleRef.current = undefined;
                setScanning(false);
                setScanBand(undefined);
                callbacksRef.current.onFocusMatch(bandMatches[0]!.bounds);
                return;
              }
              callbacksRef.current.onFocusMatch(bandMatches[0]!.bounds);
            }
          }
        }
        setProgress(event.progress);
        if (event.done) {
          scanHandleRef.current = undefined;
          setScanning(false);
          setScanBand(undefined);
          if (event.failure) {
            callbacksRef.current.onError(new ScannerError(event.failure.code));
          }
        }
      });
      if (stopped) handle.cancel();
      else scanHandleRef.current = handle;
    } catch (error) {
      setScanning(false);
      setScanBand(undefined);
      callbacksRef.current.onError(error);
    }
  }, [query, ready, pageId, session, stopOnFirst, cancelScan]);

  const openSearch = useCallback(() => {
    setOpen(true);
  }, []);

  const closeSearch = useCallback(() => {
    cancelScan();
    setOpen(false);
    setQuery('');
    setSubmittedQuery('');
    setMatches([]);
    setMatchIndex(0);
    setProgress(0);
  }, [cancelScan]);

  return {
    open,
    query,
    submittedQuery,
    scanning,
    progress,
    scanBand,
    matches,
    matchIndex,
    activeMatch,
    setQuery,
    openSearch,
    closeSearch,
    runSearch,
    jumpToMatch,
  };
}
