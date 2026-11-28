import { memo, useCallback, useEffect, useRef, type ComponentRef } from 'react'
import { Pressable, ScrollView, Text } from 'react-native'
import { PageThumbnail, type ScanSession } from 'react-native-document-scanner'
import { styles } from '../styles'

/** The same ordered pages as the preview pager, with the current page kept in view. */
export const PageStrip = memo(function PageStrip({ session, pageIds, index, disabled, onSelect }: {
  session: ScanSession; pageIds: readonly string[]; index: number; disabled: boolean; onSelect: (pageId: string) => void
}) {
  const strip = useRef<ComponentRef<typeof ScrollView>>(null)
  useEffect(() => {
    strip.current?.scrollTo({ x: Math.max(0, index - 1) * 60, animated: true })
  }, [index])
  return (
    <ScrollView ref={strip} horizontal showsHorizontalScrollIndicator={false}
      style={styles.pageStrip} contentContainerStyle={styles.pageStripContent}>
      {pageIds.map((id, position) => (
        <Tile key={id} session={session} pageId={id} position={position}
          selected={position === index} disabled={disabled} onSelect={onSelect} />
      ))}
    </ScrollView>
  )
})

const Tile = memo(function Tile({ session, pageId, position, selected, disabled, onSelect }: {
  session: ScanSession; pageId: string; position: number; selected: boolean; disabled: boolean
  onSelect: (pageId: string) => void
}) {
  const handlePress = useCallback(() => onSelect(pageId), [onSelect, pageId])
  return (
    <Pressable disabled={disabled} onPress={handlePress}
      accessibilityRole="button" accessibilityLabel={`Page ${position + 1}`}
      accessibilityState={{ selected, disabled }}
      style={selected ? styles.pageThumbnailSelectedCombined : styles.pageThumbnail}>
      <PageThumbnail session={session} pageId={pageId} resizeMode="cover" style={styles.pageTileImage} />
      <Text style={styles.pageTileLabel}>{position + 1}</Text>
    </Pressable>
  )
})
