import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Platform,
  Pressable as RNPressable,
  ScrollView,
  useWindowDimensions,
} from 'react-native';
import { SafeModal as Modal } from '@/components/ui/SafeModal';
import { BlurBackdrop } from '@/components/ui/BlurBackdrop';
import { View, Text } from '@/tw';
import { Icon } from '@/components/Icon';
import { typography } from '@/theme';
import { vipTierLabel, type VipTier } from '@/domain/vip';
import { useToast } from '@/contexts/ToastContext';
import { PhotoViewer } from '@/components/media/PhotoViewer';
import { choosePhotoSource, pickPhotos } from '@/components/media/photoPicker';
import {
  VIP_STANDARD_CATEGORIES,
  addVipStandardPhotos,
  canEditVipStandards,
  fetchVipStandards,
  removeVipStandardPhoto,
  type VipStandardCategory,
  type VipStandardPhoto,
} from '../../services/vipStandards';
import { ROOM_CARD, cardPx } from './roomCardLayout';
import { VipDisc } from './GuestRow';

/** Where the tapped VIP disc's ⓘ is on screen (`measureInWindow`). */
export type VipAnchor = { x: number; y: number; width: number; height: number };

export type VipInfoPopoverProps = {
  visible: boolean;
  onClose: () => void;
  anchor: VipAnchor | null;
  /** Window y of the tapped card's top: from there to the popover stays sharp, everything else blurs. */
  cropTop: number;
  /** Window y where the screen's header ends: the header is never blurred (client, 2026-11-06). */
  clearAbove: number;
  tier: VipTier;
  /** The guest's hotel code, for the disc's label. */
  vipCode: string;
  guestName: string;
  /** "These are the standards for Room 201 · V1". */
  roomNumber?: string;
};

/** The status popover's tail (StatusPopover), the same registered glyph. */
const TAIL = { width: cardPx(37.82), height: cardPx(13.54) };
/** Clear of the ⓘ above it. */
const GAP = cardPx(4);
const QUESTION = 'What are the VIP guest requirements?';

/**
 * A lighter backdrop than the status popover's (client, 2026-11-06): the list
 * behind stays readable as context. iOS blur 30 (the default is 80); Android,
 * which cannot blur behind a modal, a 55% wash instead of 88%.
 */
const LIGHT_BLUR = { intensity: 30, androidScrimOpacity: 0.55 } as const;

/** Panel padding left and right (Figma 4873:147: the grid 15 in from the panel). */
const PAD = cardPx(15);

/**
 * Room the popover needs under the ⓘ: the gap, the tail, the panel (Figma
 * 4873:147, 461 tall: 28 + header 44 + 25 + tabs 48 + 15 + two rows of photos
 * 270 + 30) and a margin above the tab bar. The list scrolls to make it
 * (useRevealBelow) so the popover always opens downward.
 */
export const VIP_POPOVER_SPACE = GAP + TAIL.height + cardPx(461) + cardPx(12);

/**
 * The VIP room standard — opened from a room card's VIP disc or its ⓘ
 * (Figma 4566:1769 / 4873:147, client 2026-12-02): how the room should look
 * once cleaned for this guest's tier.
 *
 * A card-wide panel hanging from the ⓘ, its tail pointing up at it — always
 * downward; the list scrolls first to make room (useRevealBelow):
 *
 *   Room Standard                         (V1)
 *   These are the standards for Room 201 · V1
 *   [ Bed ] Bathroom  Minibar  Extras
 *   ▢ ▢ ▢
 *   ▢ ▢ ▢                                 the tier's photos for that tab
 *
 * Photos are the hotel's, per tier (vip_room_standards). Stella and Henry —
 * the people the hotel names — also get an Upload tile and remove a photo
 * with a long press; everyone else, on a tab with no photos, is told to
 * prepare it to the usual standard they know.
 *
 * Everything behind is blurred except the screen's header and the tapped
 * card's strip above the panel, so it stays clear which guest this is about.
 * A tap anywhere outside closes it.
 */
export function VipInfoPopover({
  visible,
  onClose,
  anchor,
  cropTop,
  clearAbove,
  tier,
  vipCode,
  guestName,
  roomNumber,
}: VipInfoPopoverProps) {
  const { width: windowWidth } = useWindowDimensions();

  const left = ROOM_CARD.listGutter;
  const width = windowWidth - 2 * left;
  const anchorCentre = anchor ? anchor.x + anchor.width / 2 : windowWidth / 2;
  const tailTop = anchor ? anchor.y + anchor.height + GAP : 0;
  const panelTop = tailTop + TAIL.height - 1;
  const tailLeft = Math.min(
    Math.max(anchorCentre - TAIL.width / 2, left + cardPx(16)),
    left + width - TAIL.width - cardPx(16),
  );
  // The sharp strip: the card's top down to the panel, never below the ⓘ.
  const sharpTop = Math.max(0, Math.min(cropTop, tailTop));
  // The header stays sharp: the top blur runs from its bottom edge to the card.
  const headerEdge = Math.max(0, Math.min(clearAbove, sharpTop));

  return (
    <Modal
      transparent
      visible={visible && !!anchor}
      animationType="fade"
      onRequestClose={onClose}
      // Window coordinates (measureInWindow) include the status bar.
      statusBarTranslucent={Platform.OS === 'android'}
    >
      {/* The screen's header: sharp, but a tap on it still closes. */}
      {headerEdge > 0 ? (
        <RNPressable
          style={{ position: 'absolute', left: 0, right: 0, top: 0, height: headerEdge }}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close VIP details"
        />
      ) : null}
      {/* Blurred between the header and the card… */}
      {sharpTop > headerEdge ? (
        <BlurBackdrop
          {...LIGHT_BLUR}
          top={headerEdge}
          onPress={onClose}
          accessibilityLabel="Close VIP details"
          style={{ bottom: undefined, height: sharpTop - headerEdge }}
        />
      ) : null}
      {/* …sharp across the card's strip (still closes on a tap)… */}
      <RNPressable
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: sharpTop,
          height: Math.max(0, panelTop - sharpTop),
        }}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel="Close VIP details"
      />
      {/* …and blurred from the panel down. */}
      <BlurBackdrop {...LIGHT_BLUR} top={panelTop} onPress={onClose} accessibilityLabel="Close VIP details" />

      <View
        pointerEvents="none"
        style={{
          position: 'absolute',
          left: tailLeft,
          top: tailTop,
          zIndex: 2,
        }}
      >
        <Icon name="action-tooltip-tail" width={TAIL.width} height={TAIL.height} color="#ffffff" />
      </View>

      {/* A Pressable of its own, so taps inside do not fall through and close it. */}
      <RNPressable
        accessibilityViewIsModal
        style={{
          position: 'absolute',
          left,
          width,
          top: panelTop,
          paddingTop: cardPx(28),
          paddingBottom: cardPx(30),
          paddingHorizontal: PAD,
          backgroundColor: '#ffffff',
          borderRadius: cardPx(16),
          shadowColor: '#1e2a3a',
          shadowOpacity: 0.12,
          shadowRadius: 18,
          shadowOffset: { width: 0, height: 6 },
          elevation: 10,
        }}
      >
        <VipRoomStandard
          visible={visible}
          tier={tier}
          vipCode={vipCode}
          guestName={guestName}
          roomNumber={roomNumber}
          gridWidth={width - 2 * PAD}
        />
      </RNPressable>
    </Modal>
  );
}

/* ---------------------------------------------------------- the standard */

/** Figma 4873:147: photos 129 square, 5 apart across, 6 between rows. */
const GRID_GAP = cardPx(5);
const ROW_GAP = cardPx(6);
const BRAND = '#5a759d';

function VipRoomStandard({
  visible,
  tier,
  vipCode,
  guestName,
  roomNumber,
  gridWidth,
}: {
  visible: boolean;
  tier: VipTier;
  vipCode: string;
  guestName: string;
  roomNumber?: string;
  gridWidth: number;
}) {
  const toast = useToast();
  const level = tier.tier;
  const [category, setCategory] = useState<VipStandardCategory>('bed');
  // Loaded per tier; `loaded.tier` says which, so a different tier reads as loading.
  const [loaded, setLoaded] = useState<{ tier: number; photos: VipStandardPhoto[]; canEdit: boolean } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<{ start: number } | null>(null);

  // Back to Bed each time it opens.
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const openKey = visible ? `${level}` : null;
  if (openKey !== openedFor) {
    setOpenedFor(openKey);
    if (openKey) setCategory('bed');
  }

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    Promise.all([fetchVipStandards(level), canEditVipStandards()])
      .then(([photos, canEdit]) => {
        if (!cancelled) setLoaded({ tier: level, photos, canEdit });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setLoaded({ tier: level, photos: [], canEdit: false });
        toast.show(e instanceof Error ? e.message : 'Please try again.', { type: 'error', title: 'Standards not loaded' });
      });
    return () => {
      cancelled = true;
    };
  }, [visible, level, reloadKey, toast]);

  const ready = loaded?.tier === level;
  const canEdit = ready && loaded.canEdit;
  const photos = useMemo(
    () => (ready ? loaded.photos.filter((p) => p.category === category) : []),
    [ready, loaded, category]
  );
  const categoryLabel = VIP_STANDARD_CATEGORIES.find((c) => c.key === category)?.label ?? '';
  const tile = Math.floor((gridWidth - 2 * GRID_GAP) / 3);

  const upload = useCallback(() => {
    choosePhotoSource((source) => {
      void (async () => {
        const picked = await pickPhotos(source, 10);
        if ('error' in picked) {
          toast.show(picked.error, { type: 'error', title: 'No photo added' });
          return;
        }
        if (picked.uris.length === 0) return;
        setBusy(true);
        try {
          const last = photos.reduce((m, p) => Math.max(m, p.sortOrder), 0);
          await addVipStandardPhotos(level, category, picked.uris, last);
          toast.show(
            `${picked.uris.length === 1 ? 'Photo' : `${picked.uris.length} photos`} added to ${vipTierLabel(level)} · ${categoryLabel}.`,
            { type: 'success', title: 'Standard updated' }
          );
          setReloadKey((k) => k + 1);
        } catch (e) {
          toast.show(e instanceof Error ? e.message : 'Please try again.', { type: 'error', title: 'Not uploaded' });
        } finally {
          setBusy(false);
        }
      })();
    }, `Add to ${vipTierLabel(level)} · ${categoryLabel}`);
  }, [photos, level, category, categoryLabel, toast]);

  const remove = useCallback(
    (photo: VipStandardPhoto) => {
      Alert.alert('Remove this photo?', `It will no longer show as the ${vipTierLabel(level)} ${categoryLabel} standard.`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => {
            void removeVipStandardPhoto(photo.id)
              .then(() => setReloadKey((k) => k + 1))
              .catch((e: unknown) =>
                toast.show(e instanceof Error ? e.message : 'Please try again.', { type: 'error', title: 'Not removed' })
              );
          },
        },
      ]);
    },
    [level, categoryLabel, toast]
  );

  return (
    <View>
      {/* 4873:159 / 4873:169 / 4873:151 — the title, what it is for, the guest's VIP disc. */}
      <View className="flex-row items-start">
        <View style={{ flex: 1, paddingTop: cardPx(2) }}>
          <Text style={{ fontFamily: typography.fontFamily.primary, fontSize: cardPx(16), fontWeight: '700', color: '#000000' }}>
            Room Standard
          </Text>
          <Text
            numberOfLines={2}
            style={{
              marginTop: cardPx(10),
              fontFamily: typography.fontFamily.primary,
              fontSize: cardPx(14),
              fontWeight: '300',
              color: '#000000',
            }}
          >
            {roomNumber
              ? `These are the standards for Room ${roomNumber} · ${vipTierLabel(level)}`
              : `These are the standards for ${vipTierLabel(level)} rooms`}
          </Text>
        </View>
        <VipDisc code={vipCode} tier={tier} name={guestName} offset={{ left: cardPx(8), top: cardPx(10) }} />
      </View>

      {/* 4873:160 — the tabs in a pale bar; the chosen one filled. */}
      <View
        className="flex-row items-center"
        style={{
          marginTop: cardPx(25),
          height: cardPx(48),
          borderRadius: cardPx(24),
          backgroundColor: '#f1f6fc',
          paddingHorizontal: cardPx(8),
          justifyContent: 'space-between',
        }}
        accessibilityRole="tablist"
      >
        {VIP_STANDARD_CATEGORIES.map((c) => {
          const active = c.key === category;
          return (
            <RNPressable
              key={c.key}
              onPress={() => setCategory(c.key)}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              style={{
                height: cardPx(31),
                minWidth: cardPx(56),
                paddingHorizontal: cardPx(14),
                borderRadius: cardPx(16),
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: active ? BRAND : '#ffffff',
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  fontFamily: typography.fontFamily.primary,
                  fontSize: cardPx(13),
                  fontWeight: active ? '700' : '400',
                  color: active ? '#ffffff' : BRAND,
                }}
              >
                {c.label}
              </Text>
            </RNPressable>
          );
        })}
      </View>

      {/* 4873:170–175 — the photos, three across; two rows show, more scroll. */}
      <View style={{ marginTop: cardPx(15), height: 2 * tile + ROW_GAP }}>
        {!ready ? (
          <View className="flex-1 items-center justify-center">
            <ActivityIndicator color={BRAND} />
          </View>
        ) : photos.length === 0 && !canEdit ? (
          <View
            className="flex-1 items-center justify-center"
            style={{ borderRadius: cardPx(12), backgroundColor: '#f1f6fc', paddingHorizontal: cardPx(24) }}
          >
            <Icon name="action-info" size={cardPx(22)} color={BRAND} />
            <Text
              style={{
                marginTop: cardPx(10),
                textAlign: 'center',
                fontFamily: typography.fontFamily.primary,
                fontSize: cardPx(15),
                lineHeight: cardPx(21),
                color: '#1e1e1e',
              }}
            >
              No {categoryLabel.toLowerCase()} photos for {vipTierLabel(level)} yet.{'\n'}Prepare it to the usual {vipTierLabel(level)} standard you know.
            </Text>
          </View>
        ) : (
          <ScrollView showsVerticalScrollIndicator={false} nestedScrollEnabled>
            <View className="flex-row flex-wrap" style={{ columnGap: GRID_GAP, rowGap: ROW_GAP }}>
              {photos.map((photo, index) => (
                <RNPressable
                  key={photo.id}
                  onPress={() => setViewer({ start: index })}
                  onLongPress={canEdit ? () => remove(photo) : undefined}
                  delayLongPress={350}
                  accessibilityRole="imagebutton"
                  accessibilityLabel={`${categoryLabel} standard photo ${index + 1} of ${photos.length}`}
                  accessibilityHint={canEdit ? 'Long press to remove' : undefined}
                >
                  <Image
                    source={{ uri: photo.url }}
                    style={{ width: tile, height: tile, borderRadius: cardPx(4), backgroundColor: '#eef1f5' }}
                    resizeMode="cover"
                  />
                </RNPressable>
              ))}
              {canEdit ? (
                <RNPressable
                  onPress={upload}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={`Upload a ${categoryLabel} photo for ${vipTierLabel(level)}`}
                  style={({ pressed }) => ({
                    width: tile,
                    height: tile,
                    borderRadius: cardPx(8),
                    borderWidth: 1.5,
                    borderStyle: 'dashed',
                    borderColor: BRAND,
                    backgroundColor: '#f1f6fc',
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: pressed || busy ? 0.6 : 1,
                  })}
                >
                  {busy ? (
                    <ActivityIndicator color={BRAND} />
                  ) : (
                    <>
                      <Icon name="action-plus" size={cardPx(22)} color={BRAND} />
                      <Text
                        style={{
                          marginTop: cardPx(8),
                          fontFamily: typography.fontFamily.primary,
                          fontSize: cardPx(13),
                          fontWeight: '700',
                          color: BRAND,
                        }}
                      >
                        Upload photo
                      </Text>
                    </>
                  )}
                </RNPressable>
              ) : null}
            </View>
          </ScrollView>
        )}
      </View>

      {viewer ? (
        <PhotoViewer
          key={viewer.start}
          photos={photos.map((p) => p.url)}
          startIndex={viewer.start}
          visible
          onClose={() => setViewer(null)}
        />
      ) : null}
    </View>
  );
}

export default VipInfoPopover;
export { QUESTION as VIP_ASSISTANT_QUESTION };
