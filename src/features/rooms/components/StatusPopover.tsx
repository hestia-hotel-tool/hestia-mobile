import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Dimensions,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { SafeModal as Modal } from '@/components/ui/SafeModal';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurBackdrop } from '@/components/ui/BlurBackdrop';
import { Icon } from '@/components/Icon';
import { scaleX } from '../constants/allRoomsStyles';

const { height: SCREEN_HEIGHT } = Dimensions.get('window');

/**
 * Figma 2365:49 — the card is 416 wide, inset 11px from the screen edge (the
 * room card itself is 426 at x=7). The checklist in 2584:1276 uses the same
 * box, 416 at x=12.
 *
 * Exported because AllRoomsScreen needs the same numbers to decide how far to
 * scroll so the card isn't clipped; it used to keep its own copies, which drifted.
 */
export const STATUS_MODAL_WIDTH = 416;
export const STATUS_MODAL_LEFT = 11;
/**
 * Gap between the status button and the card when it opens below it.
 *
 * The tail occupies the 13.54px directly above the sheet, so the clear space
 * between the pill and the tail's tip is this minus TAIL_HEIGHT — about 22px
 * here.
 *
 * A deliberate step away from the frame, at the user's request: Figma 406-1783
 * puts the pill's bottom at y=437 and the tail's tip at y=447.76, only ~10.8px
 * apart, which reads as the tail touching the button on a real device.
 */
export const STATUS_MODAL_SPACING = 36;

/**
 * Figma 406-1783 — the speech-bubble tail, a wide rounded triangle.
 *
 * Measured from the `Union` shape's own path (bases at x=404.573 and x=442.391,
 * apex at y=70.04 against a sheet top of y=83.57) rather than the layer's
 * bounding box, which is inflated by the drop-shadow filter. The old 51.619 x
 * 19.984 came from that bbox.
 */
const TAIL_WIDTH = 37.82;
const TAIL_HEIGHT = 13.54;

export type PopoverAnchor = { x: number; y: number; width: number; height: number } | null;

export type StatusPopoverProps = {
  visible: boolean;
  onClose: () => void;
  /** The measured status button, in window coordinates. Anchors card and tail. */
  buttonPosition?: PopoverAnchor;
  /** Screen header height in design px — the popover never opens above this. */
  headerHeight?: number;
  /**
   * Window y, in real px, where the blur starts. Everything above it stays
   * sharp.
   *
   * The design keeps the tapped card crisp and blurs only from its bottom edge
   * down (Figma 406-1783), so callers pass the card's measured bottom. Omitted,
   * the blur falls back to starting below the screen header.
   */
  blurTop?: number | null;
  showTriangle?: boolean;
  /**
   * Card width and left inset, in design px.
   *
   * Default to the room popover's 416 at x=11 (Figma 2365:49). The ticket
   * popover is a narrower 396 at x=21 (Figma 3129-1500, node 3129:1647), which
   * `TICKET_STATUS_POPOVER` already records — so the two flows share this shell
   * without one of them being drawn at the other's width.
   */
  width?: number;
  left?: number;
  /**
   * What sits behind the card.
   *
   * `'blur'` is the room flow (Figma 406-1783), which deliberately keeps the
   * tapped card sharp and blurs from its bottom edge down. `'clear'` is the
   * ticket flow (Figma 3129-1500), which draws the popover over completely
   * crisp content — no blur and no scrim — so the backdrop is only a
   * tap-to-dismiss target.
   */
  backdrop?: 'blur' | 'clear';
  /**
   * Distance from the anchor's bottom to the card's top, in design px.
   *
   * Defaults to the room flow's widened `STATUS_MODAL_SPACING` (36). The ticket
   * frame keeps the tail right under the pill: 3129-1500 puts the pill's bottom
   * at y=274, the notch's tip at y=278 and the panel's top at y=290.47 — a 4px
   * gap, so the tail reads as attached to the control it came from. At 36 the
   * tail floats ~24px clear of the pill and stops looking like it points at it.
   */
  spacing?: number;
  /**
   * Card height in design px. Only drives placement — whether the card opens
   * below the button or flips above it — so an estimate is fine.
   */
  contentHeight: number;
  /**
   * Cap the card at the space available and let its content scroll inside.
   *
   * Off by default: the status list is a fixed grid with nothing to scroll, and
   * capping it would clip an option rather than shrink the card. Turn it on for
   * content that can grow, like a checklist.
   */
  clampHeight?: boolean;
  /**
   * `'below'` always opens under the anchor, never above it: the card's top
   * sits `spacing` below the button, its height is capped to the room left
   * above the bottom inset, and anything taller scrolls inside the card. The
   * caller is expected to scroll the anchor up first so the cap rarely bites
   * (see useStatusPopoverAnchor). This is how platform menus behave — the menu
   * stays attached to the control and never jumps to the other side of it.
   *
   * `'auto'` (default) keeps the older behaviour: below if it fits, else above.
   */
  placement?: 'auto' | 'below';
  /**
   * The card's contents.
   *
   * Called with `dismiss`, which plays the close animation and *then* runs its
   * callback. Anything acting on a choice made in here should go through it,
   * so the card slides away instead of vanishing mid-gesture.
   */
  children: (dismiss: (after?: () => void) => void) => React.ReactNode;
};

/**
 * The anchored popover the room status flows open in — Figma 2365:49.
 *
 * Owns everything around the content: the modal, the blur that starts below the
 * screen header, tap-outside-to-close, the tail pointing back at the status
 * button, the slide-and-fade, and the decision to open below the button or flip
 * above it when there is no room.
 *
 * Extracted so a flow can swap what the card *says* without restating any of
 * that. The status list and the clean checklist are two contents of one
 * popover, not two modals that hand off to each other.
 */
export default function StatusPopover({
  visible,
  onClose,
  buttonPosition,
  headerHeight = 232,
  blurTop,
  showTriangle = true,
  width = STATUS_MODAL_WIDTH,
  left = STATUS_MODAL_LEFT,
  backdrop = 'blur',
  spacing: spacingProp = STATUS_MODAL_SPACING,
  contentHeight,
  clampHeight = false,
  placement = 'auto',
  children,
}: StatusPopoverProps) {
  const slideAnim = useRef(new Animated.Value(0)).current;
  const opacityAnim = useRef(new Animated.Value(0)).current;
  const insets = useSafeAreaInsets();
  /** Window y of the keyboard's top edge while it is up, else null. */
  const [keyboardTop, setKeyboardTop] = useState<number | null>(null);
  /** The card's rendered height, for keeping it clear of the keyboard. */
  const [cardHeight, setCardHeight] = useState(0);

  useEffect(() => {
    if (!visible) return;
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvt, (e) => setKeyboardTop(e.endCoordinates.screenY));
    const hide = Keyboard.addListener(hideEvt, () => setKeyboardTop(null));
    return () => {
      show.remove();
      hide.remove();
      setKeyboardTop(null);
    };
  }, [visible]);

  useEffect(() => {
    if (visible) {
      Animated.parallel([
        Animated.timing(slideAnim, { toValue: 1, duration: 300, useNativeDriver: true }),
        Animated.timing(opacityAnim, { toValue: 1, duration: 300, useNativeDriver: true }),
      ]).start();
    } else {
      slideAnim.setValue(0);
      opacityAnim.setValue(0);
    }
  }, [visible, slideAnim, opacityAnim]);

  const dismiss = (after?: () => void) => {
    Animated.parallel([
      Animated.timing(slideAnim, { toValue: 0, duration: 200, useNativeDriver: true }),
      Animated.timing(opacityAnim, { toValue: 0, duration: 200, useNativeDriver: true }),
    ]).start(() => {
      // Act first, then close — a handler that reads the screen's "room being
      // changed" state runs before the close clears it.
      after?.();
      onClose();
    });
  };

  const HEADER_HEIGHT = headerHeight * scaleX;
  const modalHeight = contentHeight * scaleX;
  /** The tallest the card may be here, so a long checklist scrolls instead of clipping. */
  const maxCardHeight = SCREEN_HEIGHT - HEADER_HEIGHT - insets.bottom - 24 * scaleX;

  /**
   * Where the blur begins. The popover is *not* positioned relative to this.
   *
   * It used to be: the card was a child of the backdrop, so every offset was
   * backdrop-relative and the blur's origin and the card's origin were the same
   * number. That cannot express the design, where the sheet's top (y=461) sits
   * *above* the card's bottom (y=545) where the blur starts — the popover
   * deliberately overlaps the card it belongs to. So the two are now
   * independent: the blur is a sibling with its own `top`, and everything below
   * is in plain window coordinates.
   */
  const blurRegionTop = blurTop != null && blurTop > 0 ? blurTop : HEADER_HEIGHT;

  let modalTopPosition: number;
  let modalLeft: number;
  let triangleLeft: number;
  const triangleTopOffset = -(TAIL_HEIGHT - 1) * scaleX; // Tail sits just above the card, overlapping 1px
  const triangleBottomOffset = modalHeight - 1 * scaleX;
  let trianglePlacement: 'top' | 'bottom' = 'top';

  /** Opening *below* the pill keeps the screen header clear. */
  const minTop = HEADER_HEIGHT;
  /**
   * Opening *above* it does not have to.
   *
   * The popover is a `Modal` — its own window, drawn over the whole screen — so
   * nothing stops it covering the header, and a flipped card that has to clear
   * the header usually cannot fit at all. Requiring that was why capped cards
   * misbehaved: an In Progress card carries a 73px status cap, which pushes its
   * pill ~73px further down, so the sheet no longer fits below it, and the
   * flip above was rejected for want of header clearance. Neither branch
   * qualified, placement fell through to the bottom clamp, and the tail was
   * left pointing at a pill the sheet had already covered.
   */
  const minTopAbove = insets.top + 8 * scaleX;
  let placementFloor = minTop;
  /** Set when `placement === 'below'`: the most the card may take before it scrolls. */
  let belowMaxHeight: number | null = null;
  /** The menu rose over its pill to fit: no tail. */
  let tailHidden = false;

  if (!showTriangle) {
    /*
     * No tail: this is a sheet hanging from the header (Room Detail), not a
     * menu pointing at a pill. Flush against the header's bottom edge, with no
     * gap — the `placement: 'below'` rule placed it `spacing` under the status
     * button instead, which on Room Detail left the blurred tabs showing
     * between header and card.
     */
    modalLeft = left * scaleX;
    modalTopPosition = minTop;
    triangleLeft = 0;
    belowMaxHeight = Math.max(160 * scaleX, SCREEN_HEIGHT - insets.bottom - 12 * scaleX - minTop);
  } else if (placement === 'below' && buttonPosition) {
    const spacing = spacingProp * scaleX;
    modalTopPosition = Math.max(minTop, buttonPosition.y + buttonPosition.height + spacing);
    trianglePlacement = 'top';
    /*
     * The whole menu, always (client, 2026-11-26: "this drop down should
     * always show everything at once"). When it cannot fit under the pill —
     * a low pill the list could not lift far enough — it rises until it does,
     * never above the header, and drops its tail (it would point at the pill
     * it now overlaps). Content that scrolls itself (`clampHeight`) is left as
     * it was.
     */
    const fitTop = SCREEN_HEIGHT - insets.bottom - 12 * scaleX - modalHeight;
    if (!clampHeight && modalTopPosition > fitTop) {
      modalTopPosition = Math.max(minTop, fitTop);
      tailHidden = true;
    }
    // Never less than a usable card, even if the anchor is very low.
    belowMaxHeight = Math.max(
      160 * scaleX,
      SCREEN_HEIGHT - insets.bottom - 12 * scaleX - modalTopPosition
    );
    modalLeft = left * scaleX;
    const buttonCenterX = buttonPosition.x + buttonPosition.width / 2;
    const rawTailLeft = buttonCenterX - modalLeft - (TAIL_WIDTH / 2) * scaleX;
    const tailInset = 12 * scaleX;
    const maxTailLeft = (width - TAIL_WIDTH) * scaleX - tailInset;
    triangleLeft = Math.min(Math.max(tailInset, rawTailLeft), Math.max(tailInset, maxTailLeft));
  } else if (showTriangle && buttonPosition) {
    const spacing = spacingProp * scaleX;
    const buttonBottom = buttonPosition.y + buttonPosition.height;

    // Prefer opening below; if it would overflow, flip above.
    const desiredBelowTop = buttonBottom + spacing;
    const desiredAboveTop = buttonPosition.y - spacing - modalHeight;
    const maxTop = Math.max(minTop, SCREEN_HEIGHT - modalHeight - insets.bottom - 12 * scaleX);

    if (desiredBelowTop <= maxTop) {
      modalTopPosition = desiredBelowTop;
      trianglePlacement = 'top';
    } else if (desiredAboveTop >= minTopAbove) {
      modalTopPosition = desiredAboveTop;
      trianglePlacement = 'bottom';
      placementFloor = minTopAbove;
    } else {
      modalTopPosition = Math.min(Math.max(minTop, desiredBelowTop), maxTop);
      trianglePlacement = 'top';
    }

    modalLeft = left * scaleX;

    // Tail centred on the button. One real-px value now — it used to be divided
    // by scaleX here and multiplied again in the style, a round trip that was
    // only ever correct by accident.
    const buttonCenterX = buttonPosition.x + buttonPosition.width / 2;
    const rawTailLeft = buttonCenterX - modalLeft - (TAIL_WIDTH / 2) * scaleX;
    // Keep it on the card: the card is horizontally fixed, so a pill near
    // either screen edge would otherwise push the tail off the corner radius.
    const tailInset = 12 * scaleX;
    const maxTailLeft = (width - TAIL_WIDTH) * scaleX - tailInset;
    triangleLeft = Math.min(Math.max(tailInset, rawTailLeft), Math.max(tailInset, maxTailLeft));
  } else {
    // Flush against the bottom of the header.
    modalLeft = left * scaleX;
    modalTopPosition = minTop;
    triangleLeft = 0;
  }

  modalTopPosition = Math.max(placementFloor, modalTopPosition);
  const cardMaxHeight = belowMaxHeight ?? (clampHeight ? maxCardHeight : undefined);
  /**
   * Content that does not scroll itself (the status grid) scrolls here when the
   * card is capped; content that does (the checklist, `clampHeight`) is left
   * alone so two vertical scrollers are never nested.
   */
  const scrollInside = belowMaxHeight != null && !clampHeight;
  const content = children(dismiss);

  /*
   * Typing in the card (the flag reason) raises the keyboard over its lower
   * half. Lift the card by exactly the overlap, never above the safe area, and
   * drop it back when the keyboard goes — the card stays attached to its pill
   * the rest of the time.
   */
  const keyboardLift =
    keyboardTop != null && cardHeight > 0
      ? Math.min(
          Math.max(0, modalTopPosition + cardHeight + 12 * scaleX - keyboardTop),
          Math.max(0, modalTopPosition - (insets.top + 8 * scaleX))
        )
      : 0;

  const translateY = slideAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [modalHeight + 50, 0],
  });

  return (
    <Modal
      transparent
      visible={visible}
      animationType="none"
      onRequestClose={() => dismiss()}
      statusBarTranslucent={Platform.OS === 'android'}
    >
      <Animated.View style={{ flex: 1, opacity: opacityAnim }}>
        {/* The sharp region: the screen header, the list above the tapped card,
            and the card itself. Nothing is drawn over it — it only has to stay
            crisp and still dismiss on tap, the way FilterModalOverlay's own
            strip above `blurTop` does. */}
        <Pressable
          style={[styles.sharpRegion, { height: blurRegionTop }]}
          onPress={() => dismiss()}
          accessibilityRole="button"
          accessibilityLabel="Close status options"
        />

        {backdrop === 'blur' ? (
          /* Lighter than the app's usual wash — the card is a menu over content
             the user is still reading, not a lightbox. */
          <BlurBackdrop
            top={blurRegionTop}
            intensity={20}
            onPress={() => dismiss()}
            accessibilityLabel="Close status options"
          />
        ) : (
          /* Nothing drawn at all — just somewhere to tap. */
          <Pressable
            style={[styles.sharpRegion, { top: blurRegionTop, bottom: 0, height: undefined }]}
            onPress={() => dismiss()}
            accessibilityRole="button"
            accessibilityLabel="Close status options"
          />
        )}

        {/* A sibling of the blur, not a child: see `blurRegionTop` above. */}
        <Animated.View
          style={[
            styles.modalWrapper,
            { top: modalTopPosition - keyboardLift, left: modalLeft, transform: [{ translateY }] },
          ]}
          pointerEvents="box-none"
        >
          {showTriangle && !tailHidden && (
            <View
              style={[
                styles.trianglePointer,
                {
                  left: triangleLeft,
                  top: trianglePlacement === 'top' ? triangleTopOffset : triangleBottomOffset,
                  transform: [{ rotate: trianglePlacement === 'top' ? '0deg' : '180deg' }],
                },
              ]}
              pointerEvents="none"
            >
              {/* Both dimensions pinned. The registered glyph's own aspect is
                  2.583 against the design tail's 2.793, so deriving the width
                  from the height would draw it ~3px narrow. */}
              <Icon
                name="action-tooltip-tail"
                width={TAIL_WIDTH * scaleX}
                height={TAIL_HEIGHT * scaleX}
                color="#ffffff"
              />
            </View>
          )}

          <Pressable
            style={[
              styles.modalContainer,
              { width: width * scaleX },
              cardMaxHeight != null && { maxHeight: cardMaxHeight },
              scrollInside && styles.modalContainerScrolling,
              !showTriangle && styles.modalContainerNoGap,
            ]}
            onPress={() => {}}
            onStartShouldSetResponder={() => true}
            onLayout={(e) => setCardHeight(e.nativeEvent.layout.height)}
          >
            {scrollInside ? (
              <ScrollView
                style={styles.scroll}
                contentContainerStyle={styles.scrollContent}
                showsVerticalScrollIndicator={false}
                bounces={false}
                /*
                 * Without this, the first tap while the keyboard is up only
                 * dismisses it — the flag reason's send button and the @
                 * suggestions needed two taps and read as broken.
                 */
                keyboardShouldPersistTaps="handled"
              >
                {content}
              </ScrollView>
            ) : (
              content
            )}
          </Pressable>
        </Animated.View>
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sharpRegion: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    // Height is set inline — the card's measured bottom, or the header height.
    backgroundColor: 'transparent',
  },
  modalWrapper: {
    position: 'absolute',
    zIndex: 1000,
    overflow: 'visible', // the tail sits outside the card
  },
  trianglePointer: {
    position: 'absolute',
    zIndex: 1001,
  },
  modalContainer: {
    width: '100%',
    backgroundColor: '#ffffff',
    // 9, not 12: the sheet path's corner arcs run exactly 9px
    // (x 477.1 -> 486.1 against y 83.57 -> 92.57).
    borderRadius: 9 * scaleX,
    // 24: the title's box starts at x=35 against a sheet left edge of x=11.
    padding: 24 * scaleX,
    paddingBottom: 24 * scaleX,
    shadowColor: 'rgba(100, 131, 176, 0.4)',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 1,
    shadowRadius: 35 * scaleX,
    elevation: 10,
  },
  /** The ScrollView carries the padding instead, so the scroll runs edge to edge. */
  modalContainerScrolling: {
    padding: 0,
    paddingBottom: 0,
  },
  scroll: {
    flexGrow: 0,
  },
  scrollContent: {
    padding: 24 * scaleX,
  },
  modalContainerNoGap: {
    borderTopLeftRadius: 0,
    borderTopRightRadius: 0,
    marginTop: 0,
    paddingTop: 24 * scaleX,
  },
});
