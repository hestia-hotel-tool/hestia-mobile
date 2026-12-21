import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  // The `src/tw` ScrollView does not forward refs, and the transcript needs
  // `scrollToEnd`, so this one list stays on the RN component.
  ScrollView,
} from 'react-native';
import { SafeModal as Modal } from '@/components/ui/SafeModal';
import { SafeKeyboardAvoidingView as KeyboardAvoidingView } from '@/components/ui/SafeKeyboardAvoidingView';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter, type Href } from 'expo-router';

import { View, Text, Pressable } from '@/tw';
import { Icon } from '@/components/Icon';
import { colors } from '@/theme';
import { useDesignScale } from '@/hooks/useDesignScale';
import { useUser } from '@features/account/hooks/useUser';
import { useAssistant } from '../hooks/useAssistant';
import { useVoiceDictation } from '../hooks/useVoiceDictation';
import type { AssistantButton, AssistantScreen } from '../types';
import AssistantMessageRow from './AssistantMessageRow';
import AssistantComposer from './AssistantComposer';
import AssistantHistoryList from './AssistantHistoryList';

interface AIChatOverlayProps {
  visible: boolean;
  onClose: () => void;
  /** Asked as soon as the overlay is visible, once — see `useAIChatOverlay().open(question)`. */
  initialQuestion?: string | null;
  onInitialQuestionSent?: () => void;
}

/**
 * Questions worth offering when the sheet is empty.
 *
 * An assistant with a blank box gets asked nothing, because nobody knows what
 * it can do. These are the shape of question the tools can actually answer
 * well, so the first attempt succeeds rather than teaching the user it is
 * useless.
 */
/** Where an "Open …" button under an answer goes. */
const SCREEN_ROUTES: Record<AssistantScreen, Href> = {
  home: '/(tabs)/(home)',
  rooms: '/(tabs)/(rooms)',
  tickets: '/(tabs)/(tickets)',
  lost_and_found: '/(tabs)/(lost_and_found)',
  staff: '/(tabs)/(staff)',
  chat: '/(tabs)/(chats)',
};

const SUGGESTIONS = [
  'How many rooms are dirty?',
  'Which rooms are flagged?',
  'Any unsolved tickets?',
  "What's in lost and found?",
  'Make a report of all the rooms flagged within this month and the reasons they were flagged for',
];

/**
 * The Hestia assistant.
 *
 * ## Why this is no longer the card in Figma 3910:1496
 *
 * That frame draws a 330pt card with the assistant's mark, a three-dot
 * indicator and a microphone — and no text field, no close button and no
 * scrollback, because it specifies the **idle** state and nothing else. It
 * cannot host a conversation: three lines of visible transcript, no way to
 * type, and dismissal only by tapping the backdrop.
 *
 * Asked for a typed, streaming assistant, the honest thing is to say the frame
 * is for a different product than the one requested rather than cram an input
 * into 330pt. What is kept is its identity — the gradient stroke, the mark, the
 * title — so it still reads as the same component; what changes is that it is
 * now a full sheet. A stated deviation, not an oversight.
 */
export default function AIChatOverlay({ visible, onClose, initialQuestion, onInitialQuestionSent }: AIChatOverlayProps) {
  const { scaleX } = useDesignScale();
  const insets = useSafeAreaInsets();
  const s = useCallback((n: number) => n * scaleX, [scaleX]);

  const {
    messages,
    isStreaming,
    conversationId,
    isLoadingConversation,
    send,
    retry,
    cancel,
    newChat,
    openConversation,
    react,
  } = useAssistant();
  const { user } = useUser();
  const me = useMemo(() => ({ name: user.name, avatar: user.avatar }), [user.name, user.avatar]);
  const router = useRouter();
  const [draft, setDraft] = useState('');
  /** The conversation, or the list of past ones. */
  const [view, setView] = useState<'chat' | 'history'>('chat');
  const scrollRef = useRef<ScrollView>(null);

  const voice = useVoiceDictation({
    onText: (text) => setDraft(text),
    /*
     * Dictation ends by sending, not by leaving the words in the box. Someone
     * holding a phone one-handed in a corridor said the question out loud
     * because they did not want to touch the screen twice.
     */
    onFinal: (text) => {
      const question = text.trim();
      if (question) {
        send(question);
        setDraft('');
      }
    },
  });

  const scrollToEnd = useCallback(() => {
    requestAnimationFrame(() => scrollRef.current?.scrollToEnd({ animated: true }));
  }, []);

  const submit = useCallback(() => {
    const question = draft.trim();
    if (!question) return;
    send(question);
    setDraft('');
    scrollToEnd();
  }, [draft, send, scrollToEnd]);

  // A question handed in by whoever opened the overlay: sent once, then cleared.
  useEffect(() => {
    if (!visible || !initialQuestion) return;
    send(initialQuestion);
    onInitialQuestionSent?.();
    scrollToEnd();
  }, [visible, initialQuestion, send, onInitialQuestionSent, scrollToEnd]);

  const hasConversation = messages.length > 0;

  const onButton = useCallback(
    (button: AssistantButton) => {
      if (button.type === 'open') {
        // Close first, so the screen is what the person sees, not the sheet.
        onClose();
        router.navigate(SCREEN_ROUTES[button.screen]);
      } else {
        send(button.question);
        scrollToEnd();
      }
    },
    [onClose, router, send, scrollToEnd],
  );

  const startNewChat = useCallback(() => {
    newChat();
    setDraft('');
    setView('chat');
  }, [newChat]);

  const openFromHistory = useCallback(
    (id: string) => {
      setView('chat');
      void openConversation(id).then(scrollToEnd);
    },
    [openConversation, scrollToEnd],
  );

  const header = useMemo(
    () => (
      <View
        className="flex-row items-center bg-surface-primary"
        style={{
          paddingTop: insets.top + s(10),
          paddingBottom: s(12),
          paddingHorizontal: s(16),
          gap: s(10),
        }}
      >
        {/* Two-tone: no `color`, or Icon warns and the gradient is lost. */}
        <Icon name="ai-assistant-mark" size={s(34)} />
        <Text
          className="flex-1 font-hestia-primary font-bold text-ink-primary"
          style={{ fontSize: s(15) }}
          numberOfLines={1}
        >
          {view === 'history' ? 'Your conversations' : 'Hestia Hospitality Assistant'}
        </Text>

        {view === 'chat' ? (
          <>
            {/*
              Pills, well clear of ✕: side by side, a tap meant to close the
              assistant once wiped the conversation instead (tester feedback).
              Nothing is lost now — a new chat leaves this one in History.
            */}
            <HeaderPill label="History" onPress={() => setView('history')} scaleX={scaleX} />
            {hasConversation ? (
              <HeaderPill label="New" onPress={startNewChat} scaleX={scaleX} />
            ) : null}
            <View style={{ width: s(6) }} />
          </>
        ) : (
          <>
            <HeaderPill label="Back to chat" onPress={() => setView('chat')} scaleX={scaleX} />
            <View style={{ width: s(6) }} />
          </>
        )}

        <Pressable
          onPress={onClose}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel="Close assistant"
          className="items-center justify-center"
          style={{ width: s(30), height: s(30) }}
        >
          <Text className="text-ink-secondary" style={{ fontSize: s(22) }}>
            ✕
          </Text>
        </Pressable>
      </View>
    ),
    [insets.top, s, scaleX, view, hasConversation, startNewChat, onClose],
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      onRequestClose={onClose}
      statusBarTranslucent={Platform.OS === 'android'}
    >
      <View className="flex-1 bg-surface-primary">
        {/*
          The 1px gradient stroke from the frame (#FF4DD8 -> #3BC1F6), kept as
          the sheet's top edge. It is the component's signature and the one
          part of 3910:1496 that survives the change of shape intact.
        */}
        <LinearGradient
          colors={[colors.border.aiPanelStart, colors.border.aiPanelEnd]}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          style={{ height: s(3) }}
        />

        {header}

        {/*
          `style`, not `className`: KeyboardAvoidingView comes from react-native,
          and only the `src/tw` wrappers accept className. As a className this
          silently did nothing, the view collapsed to its content height, and
          the transcript got zero height — the composer ended up under the
          header with the suggestions nowhere.
        */}
        {view === 'history' ? (
          <View style={{ flex: 1, paddingBottom: insets.bottom }}>
            <AssistantHistoryList
              currentId={conversationId}
              onOpen={openFromHistory}
              onNewChat={startNewChat}
              onDeletedCurrent={newChat}
              scaleX={scaleX}
            />
          </View>
        ) : (
        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={0}
        >
          <ScrollView
            ref={scrollRef}
            style={{ flex: 1 }}
            contentContainerStyle={{
              padding: s(16),
              gap: s(22),
              flexGrow: 1,
              justifyContent: hasConversation || isLoadingConversation ? 'flex-start' : 'center',
            }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            showsVerticalScrollIndicator={false}
            onContentSizeChange={scrollToEnd}
          >
            {isLoadingConversation ? (
              <View style={{ paddingVertical: s(24) }}>
                <ActivityIndicator color={colors.primary.main} />
              </View>
            ) : hasConversation ? (
              messages.map((message) => (
                <AssistantMessageRow
                  key={message.id}
                  message={message}
                  me={me}
                  scaleX={scaleX}
                  busy={isStreaming}
                  onRetry={retry}
                  onButton={onButton}
                  onReact={react}
                />
              ))
            ) : (
              <View className="items-center" style={{ gap: s(10) }}>
                <Text
                  className="text-center font-hestia-primary text-ink-secondary"
                  style={{ fontSize: s(14), lineHeight: s(20), marginBottom: s(6) }}
                >
                  Ask about rooms, tickets, lost and found, or your team.
                  {'\n'}Answers come from live hotel data.
                </Text>
                {SUGGESTIONS.map((suggestion) => (
                  <Pressable
                    key={suggestion}
                    onPress={() => {
                      send(suggestion);
                      scrollToEnd();
                    }}
                    accessibilityRole="button"
                    className="rounded-full border border-border-light bg-surface-secondary"
                    style={{ paddingHorizontal: s(16), paddingVertical: s(10) }}
                  >
                    <Text
                      className="font-hestia-primary text-ink-primary"
                      style={{ fontSize: s(14) }}
                    >
                      {suggestion}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}
          </ScrollView>

          {voice.error ? (
            <Text
              className="bg-surface-secondary px-4 py-2 text-center font-hestia-primary text-ink-secondary"
              style={{ fontSize: s(12) }}
            >
              {voice.error}
            </Text>
          ) : null}

          <AssistantComposer
            value={draft}
            onChangeText={setDraft}
            onSend={submit}
            onMicPress={voice.toggle}
            isRecording={voice.isRecording}
            isStreaming={isStreaming}
            onStop={cancel}
            scaleX={scaleX}
          />
          <View style={{ height: insets.bottom }} className="bg-surface-primary" />
        </KeyboardAvoidingView>
        )}
      </View>
    </Modal>
  );
}

function HeaderPill({ label, onPress, scaleX }: { label: string; onPress: () => void; scaleX: number }) {
  const s = (n: number) => n * scaleX;
  return (
    <Pressable
      onPress={onPress}
      hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
      accessibilityRole="button"
      accessibilityLabel={label}
      className="rounded-full border border-border-medium"
      style={{ paddingHorizontal: s(12), paddingVertical: s(5) }}
    >
      <Text className="font-hestia-primary text-ink-accent" style={{ fontSize: s(13) }}>
        {label}
      </Text>
    </Pressable>
  );
}
