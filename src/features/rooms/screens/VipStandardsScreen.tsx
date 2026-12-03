import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Image,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { Stack, useFocusEffect } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SafeKeyboardAvoidingView } from '@/components/ui/SafeKeyboardAvoidingView';
import { useToast } from '@/contexts/ToastContext';
import { typography } from '@/theme';
import { PhotoViewer } from '@/components/media/PhotoViewer';
import { pickPhotos } from '@/components/media/photoPicker';
import { vipTierLabel, type VipTierLevel } from '@/domain/vip';
import { useVipTiers } from '@/store/vipTiers';
import { SETTINGS_COLORS as C } from '@features/account/components/SettingsList';
import { useAssistantScreen, type ScreenFact } from '@features/ai-agent/screenContext';
import {
  VIP_DESCRIPTION_MAX,
  VIP_STANDARD_CATEGORIES,
  addVipStandardPhotos,
  canEditVipStandards,
  fetchVipStandards,
  removeVipStandardPhoto,
  updateVipStandardDescription,
  type VipStandardCategory,
  type VipStandardPhoto,
} from '../services/vipStandards';

/** Photos being described: just picked (no id), or one already there being reworded. */
type Draft = { id?: string; uri: string; text: string };

const TIERS: readonly VipTierLevel[] = [1, 2, 3, 4, 5];
const BRAND = '#5a759d';
const GUTTER = 16;
const GAP = 8;
/** Photos taken or picked at once. */
const MAX_AT_ONCE = 10;

/**
 * Settings › VIP room standards (client, 2026-12-02: "a section in settings
 * where admin can upload the V1 to V5 photos — select from the device or take
 * a photo directly").
 *
 * The same photos the VIP popover shows on a room card (vip_room_standards,
 * migration 20261202120000): pick a tier, a tab, then Take photo or Choose
 * from library. Every photo needs a description — how to arrange what it shows
 * (client, 2026-12-03) — so nothing uploads until each has one; the pencil
 * rewords it and ✕ removes the photo. This is the only place they are managed.
 * Only the people the hotel names
 * (Stella and Henry) change them — the Settings row is theirs, and the
 * database refuses anyone else; someone else who opens it sees it read-only.
 */
export default function VipStandardsScreen() {
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const tiers = useVipTiers();
  const { width } = useWindowDimensions();
  const [tier, setTier] = useState<VipTierLevel>(1);
  const [category, setCategory] = useState<VipStandardCategory>('bed');
  const [data, setData] = useState<{ tier: VipTierLevel; photos: VipStandardPhoto[] } | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [viewer, setViewer] = useState<number | null>(null);

  const load = useCallback(
    async (which: VipTierLevel) => {
      try {
        const [photos, editor] = await Promise.all([fetchVipStandards(which), canEditVipStandards()]);
        setData({ tier: which, photos });
        setCanEdit(editor);
      } catch (e) {
        toast.show(e instanceof Error ? e.message : 'Please try again.', { type: 'error', title: 'Could not load' });
      } finally {
        setRefreshing(false);
      }
    },
    [toast]
  );

  useFocusEffect(
    useCallback(() => {
      void load(tier);
    }, [load, tier])
  );

  const ready = data?.tier === tier;
  const all = useMemo(() => (ready ? data.photos : []), [ready, data]);
  const photos = useMemo(() => all.filter((p) => p.category === category), [all, category]);
  const countFor = (c: VipStandardCategory) => all.filter((p) => p.category === c).length;
  const categoryLabel = VIP_STANDARD_CATEGORIES.find((c) => c.key === category)?.label ?? '';
  const tierName = tiers.find((t) => t.tier === tier)?.name;
  const tile = Math.floor((width - 2 * GUTTER - 2 * GAP) / 3);

  const assistantFacts = useMemo<ScreenFact[]>(
    () => [
      { label: 'Tier', value: vipTierLabel(tier) },
      ...VIP_STANDARD_CATEGORIES.map((c) => ({ label: `${c.label} photos`, value: all.filter((p) => p.category === c.key).length })),
    ],
    [tier, all]
  );
  useAssistantScreen('VIP room standards', assistantFacts);

  const add = async (source: 'camera' | 'library') => {
    const picked = await pickPhotos(source, MAX_AT_ONCE);
    if ('error' in picked) {
      toast.show(picked.error, { type: 'error', title: 'No photo added' });
      return;
    }
    if (picked.uris.length === 0) return;
    // Not uploaded yet: each needs its description first.
    setDrafts(picked.uris.map((uri) => ({ uri, text: '' })));
  };

  const save = async () => {
    if (!drafts || drafts.some((d) => !d.text.trim())) return;
    setBusy(true);
    try {
      const editing = drafts[0]?.id;
      if (editing) {
        await updateVipStandardDescription(editing, drafts[0].text);
        toast.show('Description saved.', { type: 'success' });
      } else {
        const last = photos.reduce((m, p) => Math.max(m, p.sortOrder), 0);
        await addVipStandardPhotos(
          tier,
          category,
          drafts.map((d) => ({ uri: d.uri, description: d.text })),
          last
        );
        toast.show(
          `${drafts.length === 1 ? 'Photo' : `${drafts.length} photos`} added to ${vipTierLabel(tier)} · ${categoryLabel}.`,
          { type: 'success', title: 'Standard updated' }
        );
      }
      setDrafts(null);
      await load(tier);
    } catch (e) {
      // The drafts stay, so nothing typed is lost.
      toast.show(e instanceof Error ? e.message : 'Please try again.', { type: 'error', title: 'Not saved' });
    } finally {
      setBusy(false);
    }
  };

  // Android's back button leaves the descriptions, not the screen.
  const describing = drafts != null;
  useEffect(() => {
    if (!describing) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!busy) setDrafts(null);
      return true;
    });
    return () => sub.remove();
  }, [describing, busy]);

  const remove = (photo: VipStandardPhoto) =>
    Alert.alert('Remove this photo?', `It will no longer show as the ${vipTierLabel(tier)} ${categoryLabel} standard.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () => {
          void removeVipStandardPhoto(photo.id)
            .then(() => load(tier))
            .catch((e: unknown) =>
              toast.show(e instanceof Error ? e.message : 'Please try again.', { type: 'error', title: 'Not removed' })
            );
        },
      },
    ]);

  if (drafts) {
    return (
      <DescribePhotos
        drafts={drafts}
        target={`${vipTierLabel(tier)} · ${categoryLabel}`}
        busy={busy}
        onChange={(i, text) => setDrafts((prev) => prev?.map((d, j) => (j === i ? { ...d, text } : d)) ?? null)}
        onCancel={() => setDrafts(null)}
        onSave={() => void save()}
      />
    );
  }

  return (
    <View style={styles.screen}>
      <Stack.Screen
        options={{
          headerShown: true,
          title: 'VIP room standards',
          gestureEnabled: true,
          headerBackVisible: true,
          headerBackButtonDisplayMode: 'minimal',
          headerTintColor: C.title,
          headerStyle: { backgroundColor: C.header },
          headerTitleStyle: { fontFamily: typography.fontFamily.primary, fontWeight: '700', fontSize: 18, color: C.title },
          headerShadowVisible: false,
        }}
      />
      <ScrollView
        contentContainerStyle={{ padding: GUTTER, paddingBottom: insets.bottom + 32 }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void load(tier);
            }}
          />
        }
      >
        <Text style={styles.intro}>
          How a room should look once cleaned, for each VIP tier. Staff see these photos when they tap a guest&apos;s VIP
          disc; V5 is the normal guest.
        </Text>

        {/* The tier. */}
        <Text style={styles.sectionTitle}>Tier</Text>
        <View style={styles.tierRow} accessibilityRole="tablist">
          {TIERS.map((t) => {
            const active = t === tier;
            return (
              <Pressable
                key={t}
                onPress={() => setTier(t)}
                style={[styles.tier, active && styles.tierActive]}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                accessibilityLabel={`${vipTierLabel(t)}${tiers.find((x) => x.tier === t)?.name ? `, ${tiers.find((x) => x.tier === t)?.name}` : ''}`}
              >
                <Text style={[styles.tierText, active && styles.tierTextActive]}>{vipTierLabel(t)}</Text>
              </Pressable>
            );
          })}
        </View>
        {tierName ? (
          <Text style={styles.tierName}>
            {vipTierLabel(tier)} · {tierName}
            {tier === 5 ? ' (normal guest)' : ''}
          </Text>
        ) : null}

        {/* The tab, with how many photos each holds. */}
        <View style={styles.tabs} accessibilityRole="tablist">
          {VIP_STANDARD_CATEGORIES.map((c) => {
            const active = c.key === category;
            const n = ready ? countFor(c.key) : null;
            return (
              <Pressable
                key={c.key}
                onPress={() => setCategory(c.key)}
                style={[styles.tab, active && styles.tabActive]}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
              >
                <Text style={[styles.tabText, active && styles.tabTextActive]} numberOfLines={1}>
                  {c.label}
                  {n != null ? ` ${n}` : ''}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {canEdit ? (
          <View style={styles.actions}>
            <Pressable
              onPress={() => void add('camera')}
              disabled={busy}
              style={({ pressed }) => [styles.action, (pressed || busy) && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel={`Take a ${categoryLabel} photo for ${vipTierLabel(tier)}`}
            >
              <Ionicons name="camera-outline" size={20} color="#ffffff" />
              <Text style={styles.actionText}>Take photo</Text>
            </Pressable>
            <Pressable
              onPress={() => void add('library')}
              disabled={busy}
              style={({ pressed }) => [styles.action, styles.actionSecondary, (pressed || busy) && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel={`Choose ${categoryLabel} photos for ${vipTierLabel(tier)} from the library`}
            >
              <Ionicons name="images-outline" size={20} color={BRAND} />
              <Text style={[styles.actionText, styles.actionTextSecondary]}>Choose from library</Text>
            </Pressable>
          </View>
        ) : ready ? (
          <View style={styles.readOnly}>
            <Ionicons name="lock-closed-outline" size={16} color={C.muted} />
            <Text style={styles.readOnlyText}>Only the hotel&apos;s named managers can change these photos.</Text>
          </View>
        ) : null}

        {/* The photos. */}
        {!ready ? (
          <ActivityIndicator color={BRAND} style={{ marginTop: 40 }} />
        ) : photos.length === 0 ? (
          <View style={styles.empty}>
            <Ionicons name="image-outline" size={28} color="#9aa7bd" />
            <Text style={styles.emptyText}>
              No {categoryLabel.toLowerCase()} photos for {vipTierLabel(tier)} yet.
              {canEdit ? ' Take one or choose from your library.' : ' Staff are told to use the usual standard they know.'}
            </Text>
          </View>
        ) : (
          <View style={styles.grid}>
            {photos.map((photo, index) => (
              <View key={photo.id} style={{ width: tile, height: tile }}>
                <Pressable
                  onPress={() => setViewer(index)}
                  accessibilityRole="imagebutton"
                  accessibilityLabel={`${categoryLabel} photo ${index + 1} of ${photos.length}`}
                >
                  <Image source={{ uri: photo.url }} style={[styles.photo, { width: tile, height: tile }]} resizeMode="cover" />
                </Pressable>
                {canEdit ? (
                  <Pressable
                    onPress={() => setDrafts([{ id: photo.id, uri: photo.url, text: photo.description }])}
                    hitSlop={6}
                    style={[styles.removeBadge, styles.editBadge]}
                    accessibilityRole="button"
                    accessibilityLabel={`Edit the description of ${categoryLabel} photo ${index + 1}`}
                  >
                    <Ionicons name="pencil" size={14} color="#ffffff" />
                  </Pressable>
                ) : null}
                {canEdit ? (
                  <Pressable
                    onPress={() => remove(photo)}
                    hitSlop={8}
                    style={styles.removeBadge}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${categoryLabel} photo ${index + 1}`}
                  >
                    <Ionicons name="close" size={16} color="#ffffff" />
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      {viewer != null ? (
        <PhotoViewer
          key={viewer}
          photos={photos.map((p) => p.url)}
          captions={photos.map((p) => p.description)}
          startIndex={viewer}
          visible
          onClose={() => setViewer(null)}
        />
      ) : null}
    </View>
  );
}

/**
 * The step between picking photos and uploading them: a description for each,
 * all required. Part of the screen rather than a Modal, which iOS may refuse to
 * present while the photo picker is still closing.
 */
function DescribePhotos({
  drafts,
  target,
  busy,
  onChange,
  onCancel,
  onSave,
}: {
  drafts: Draft[];
  target: string;
  busy: boolean;
  onChange: (index: number, text: string) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const insets = useSafeAreaInsets();
  const editing = !!drafts[0]?.id;
  const missing = drafts.filter((d) => !d.text.trim()).length;
  const { width } = useWindowDimensions();
  const photoHeight = Math.round((width - 2 * GUTTER) * 0.75);
  const scrollRef = useRef<ScrollView>(null);
  const cardTops = useRef<number[]>([]);
  /** The photo is tall: bring the text under it above the keyboard, once that is up. */
  const reveal = (i: number) =>
    setTimeout(
      () => scrollRef.current?.scrollTo({ y: Math.max(0, (cardTops.current[i] ?? 0) + photoHeight - 120), animated: true }),
      300
    );
  return (
    <SafeKeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={insets.top + 44}
    >
      <Stack.Screen
        options={{
          headerShown: true,
          title: editing ? 'Edit description' : `Add to ${target}`,
          // Cancel below is the way out, so a swipe does not lose what was typed.
          gestureEnabled: false,
          headerBackVisible: false,
          headerTintColor: C.title,
          headerStyle: { backgroundColor: C.header },
          headerTitleStyle: { fontFamily: typography.fontFamily.primary, fontWeight: '700', fontSize: 18, color: C.title },
          headerShadowVisible: false,
        }}
      />
      <ScrollView ref={scrollRef} contentContainerStyle={{ padding: GUTTER, gap: 14 }} keyboardShouldPersistTaps="handled">
        <Text style={styles.intro}>
          Describe how to arrange what the photo shows. Staff read it below the photo.
        </Text>
        {drafts.map((d, i) => (
          <View
            key={d.id ?? `${i}-${d.uri}`}
            style={styles.draft}
            onLayout={(e) => {
              cardTops.current[i] = e.nativeEvent.layout.y;
            }}
          >
            <Image source={{ uri: d.uri }} style={[styles.draftPhoto, { height: photoHeight }]} resizeMode="cover" />
            <TextInput
              value={d.text}
              onChangeText={(text) => onChange(i, text)}
              onFocus={() => reveal(i)}
              editable={!busy}
              multiline
              maxLength={VIP_DESCRIPTION_MAX}
              placeholder="e.g. Two cushions in front of the pillows, throw across the foot of the bed"
              placeholderTextColor="#9ca3af"
              style={styles.draftInput}
              accessibilityLabel={`Description of photo ${i + 1}, required`}
            />
          </View>
        ))}
      </ScrollView>
      <View style={[styles.draftFooter, { paddingBottom: insets.bottom + 12 }]}>
        {missing > 0 ? (
          <Text style={styles.draftMissing}>
            {drafts.length === 1 ? 'A description is required.' : `${missing} of ${drafts.length} photos still need a description.`}
          </Text>
        ) : null}
        <View style={styles.draftButtons}>
          <Pressable
            onPress={onCancel}
            disabled={busy}
            style={({ pressed }) => [styles.action, styles.actionSecondary, (pressed || busy) && styles.pressed]}
            accessibilityRole="button"
          >
            <Text style={[styles.actionText, styles.actionTextSecondary]}>Cancel</Text>
          </Pressable>
          <Pressable
            onPress={onSave}
            disabled={busy || missing > 0}
            style={({ pressed }) => [styles.action, (pressed || busy || missing > 0) && styles.pressed]}
            accessibilityRole="button"
          >
            {busy ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.actionText}>{editing ? 'Save' : 'Upload'}</Text>}
          </Pressable>
        </View>
      </View>
    </SafeKeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.screen },
  intro: { fontFamily: typography.fontFamily.primary, fontSize: 14, lineHeight: 20, color: C.muted, marginHorizontal: 4 },
  sectionTitle: {
    marginTop: 18,
    marginBottom: 8,
    marginHorizontal: 4,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '700',
    fontSize: 13,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    color: C.muted,
  },
  tierRow: { flexDirection: 'row', gap: 8 },
  tier: {
    flex: 1,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: C.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: C.divider,
  },
  tierActive: { backgroundColor: BRAND, borderColor: BRAND },
  tierText: { fontFamily: typography.fontFamily.primary, fontWeight: '700', fontSize: 15, color: BRAND },
  tierTextActive: { color: '#ffffff' },
  tierName: { marginTop: 8, marginHorizontal: 4, fontFamily: typography.fontFamily.primary, fontSize: 13, color: C.muted },
  tabs: {
    marginTop: 18,
    flexDirection: 'row',
    gap: 6,
    padding: 6,
    borderRadius: 24,
    backgroundColor: '#f1f6fc',
  },
  tab: { flex: 1, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: '#ffffff' },
  tabActive: { backgroundColor: BRAND },
  tabText: { fontFamily: typography.fontFamily.primary, fontSize: 13, color: BRAND },
  tabTextActive: { color: '#ffffff', fontWeight: '700' },
  actions: { marginTop: 16, flexDirection: 'row', gap: 10 },
  action: {
    flex: 1,
    height: 48,
    borderRadius: 24,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: BRAND,
  },
  actionSecondary: { backgroundColor: '#ffffff', borderWidth: 1, borderColor: BRAND },
  actionText: { fontFamily: typography.fontFamily.primary, fontWeight: '700', fontSize: 15, color: '#ffffff' },
  actionTextSecondary: { color: BRAND },
  pressed: { opacity: 0.6 },
  readOnly: { marginTop: 16, flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 4 },
  readOnlyText: { flex: 1, fontFamily: typography.fontFamily.primary, fontSize: 13, color: C.muted },
  grid: { marginTop: 16, flexDirection: 'row', flexWrap: 'wrap', gap: GAP },
  photo: { borderRadius: 8, backgroundColor: '#eef1f5' },
  removeBadge: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  editBadge: { top: undefined, bottom: 6 },
  draft: {
    borderRadius: 14,
    overflow: 'hidden',
    backgroundColor: C.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: C.divider,
  },
  draftPhoto: { width: '100%', backgroundColor: '#eef1f5' },
  draftInput: {
    minHeight: 110,
    padding: 14,
    paddingTop: 14,
    textAlignVertical: 'top',
    fontFamily: typography.fontFamily.primary,
    fontSize: 15,
    lineHeight: 21,
    color: C.ink,
  },
  draftFooter: {
    paddingTop: 12,
    paddingHorizontal: GUTTER,
    gap: 10,
    backgroundColor: C.card,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: C.divider,
  },
  draftMissing: { textAlign: 'center', fontFamily: typography.fontFamily.primary, fontSize: 13, color: C.muted },
  draftButtons: { flexDirection: 'row', gap: 10 },
  empty: {
    marginTop: 16,
    paddingVertical: 36,
    paddingHorizontal: 24,
    alignItems: 'center',
    gap: 10,
    borderRadius: 14,
    backgroundColor: C.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: C.divider,
  },
  emptyText: { textAlign: 'center', fontFamily: typography.fontFamily.primary, fontSize: 14, lineHeight: 20, color: C.muted },
});
