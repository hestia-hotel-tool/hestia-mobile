-- Hestia Hospitality Assistant: saved conversations.
--
-- A person can leave the assistant and come back to the same conversation
-- with its context: the `assistant` Edge Function loads the earlier turns from
-- here instead of the app sending the whole transcript up on every question.
--
-- Private to the person who had the conversation. Nobody else reads it, not a
-- manager and not settings admins: questions can quote guest names and room
-- numbers, and the assistant's answers were scoped to what that one person may
-- see. Every policy is "own rows, in your own hotel".
--
-- Written by the Edge Function as the caller (it binds a client to the user's
-- JWT), so these policies are also what the function is held to.

CREATE TABLE IF NOT EXISTS public.assistant_conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE CASCADE,
  hotel_id   uuid NOT NULL REFERENCES public.hotels (id) ON DELETE CASCADE,
  -- The first question, trimmed: no model call is spent naming a conversation.
  title      text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Bumped by the trigger below on every new message; the history list sorts by it.
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS assistant_conversations_user_recent
  ON public.assistant_conversations (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.assistant_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.assistant_conversations (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  content         text NOT NULL DEFAULT '' CHECK (char_length(content) <= 40000),
  -- User turns only, never shown: the time and on-screen figures the model was
  -- given with this question. Replayed with it when the conversation
  -- continues, so the model sees each turn exactly as before (and the cached
  -- copy of the conversation still matches, which keeps resending it cheap).
  context         text CHECK (char_length(context) <= 20000),
  -- What the answer showed besides its text: figure tiles, a chart, a
  -- checklist, buttons. Rendered again when the conversation is reopened.
  cards           jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(cards) = 'array'),
  -- 👍 / 👎 on an answer. The only column a person can change afterwards.
  reaction        text CHECK (reaction IN ('up', 'down')),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS assistant_messages_conversation_order
  ON public.assistant_messages (conversation_id, created_at);

ALTER TABLE public.assistant_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Own assistant conversations" ON public.assistant_conversations;
CREATE POLICY "Own assistant conversations" ON public.assistant_conversations
  FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid()) AND hotel_id = (SELECT public.auth_hotel_id()))
  WITH CHECK (user_id = (SELECT auth.uid()) AND hotel_id = (SELECT public.auth_hotel_id()));

-- A message belongs to its author and must sit in one of their conversations,
-- so nobody can append to (or read through) someone else's.
DROP POLICY IF EXISTS "Own assistant messages" ON public.assistant_messages;
CREATE POLICY "Own assistant messages" ON public.assistant_messages
  FOR ALL TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.assistant_conversations c
      WHERE c.id = conversation_id
        AND c.user_id = (SELECT auth.uid())
        AND c.hotel_id = (SELECT public.auth_hotel_id())
    )
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.assistant_conversations c
      WHERE c.id = conversation_id
        AND c.user_id = (SELECT auth.uid())
        AND c.hotel_id = (SELECT public.auth_hotel_id())
    )
  );

-- Column grants narrow UPDATE further than the policy can: a saved question or
-- answer is never rewritten, only renamed (conversation) or reacted to (message).
REVOKE ALL ON public.assistant_conversations FROM anon, authenticated;
REVOKE ALL ON public.assistant_messages FROM anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.assistant_conversations TO authenticated;
GRANT UPDATE (title) ON public.assistant_conversations TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.assistant_messages TO authenticated;
GRANT UPDATE (reaction) ON public.assistant_messages TO authenticated;

-- Keep the history list in "last used" order. SECURITY DEFINER because the
-- author may not update `updated_at` themselves (see the grants above); it
-- touches only the conversation the new message was inserted into, which the
-- insert policy has already confirmed is theirs.
CREATE OR REPLACE FUNCTION public._assistant_touch_conversation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.assistant_conversations
     SET updated_at = now()
   WHERE id = NEW.conversation_id;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._assistant_touch_conversation() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS assistant_messages_touch_conversation ON public.assistant_messages;
CREATE TRIGGER assistant_messages_touch_conversation
  AFTER INSERT ON public.assistant_messages
  FOR EACH ROW EXECUTE FUNCTION public._assistant_touch_conversation();
