/// <reference lib="deno.ns" />
/**
 * The Hestia assistant.
 *
 * Proxies the app's questions to Anthropic and answers them from live hotel
 * data. The app never holds the Anthropic key — it is a Supabase secret read
 * here — and never decides what it is allowed to read.
 *
 * ## Why this does not use the service role
 *
 * `notify/index.ts` runs with `SUPABASE_SERVICE_ROLE_KEY` and `verify_jwt =
 * false`, which is right for a trusted server-to-server webhook whose payload
 * it controls. It would be wrong here, twice over:
 *
 *   1. The caller is a person, and the answer must be scoped to what that
 *      person may see. Service role bypasses RLS, so a housekeeper at one
 *      hotel could ask about another hotel's guests and get an answer.
 *   2. The question is free text handed to a model. Any query the model can
 *      compose runs with whatever authority this function has. That authority
 *      should therefore be the caller's, and nothing more.
 *
 * So: `verify_jwt = true` (see config.toml), and every read goes through a
 * client bound to the caller's token. RLS and `hotel_id` are the control, and
 * they are the same ones the app already relies on.
 *
 * ## Stage
 *
 * A1 — auth and identity. Verified: 401 without a token, 401 on a bad one,
 * 400 on a bad body, and a caller resolved from the database as themselves.
 *
 * A2/A3 — Anthropic, streamed. The reply is sent as Server-Sent Events so the
 * app can render words as they arrive instead of staring at a spinner for
 * several seconds.
 *
 * The app-facing event protocol is **ours**, not a passthrough of Anthropic's:
 *   event: delta   data: {"text":"..."}     a chunk of the answer
 *   event: status  data: {"label":"..."}    looking something up
 *   event: done    data: {"stopReason":...} the answer is complete
 *   event: error   data: {"message":"..."}  give up and show this
 *
 * A4 — tools. One client request can now be several Anthropic calls: the model
 * asks for data, the data is fetched as the caller, the model continues. A raw
 * passthrough of Anthropic's stream would leak that structure at the client;
 * this protocol hides it behind `status`.
 *
 * A5 — cards and saved conversations.
 *   event: card    data: {"card":{...}}     a report, checklist or buttons
 *                                            (shapes in cards.ts)
 *   event: done    data: {"stopReason":..., "conversationId":..., "title":...,
 *                         "messageId":...}  saved; ask the next question with
 *                                            this conversationId to continue
 * The app sends one `question` and the `conversationId`; the earlier turns
 * come from the database (history.ts). The old shape — the whole transcript
 * in `messages`, nothing saved — is still accepted, so builds already on
 * phones keep working until they update.
 */

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import {
  createClient,
  type SupabaseClient,
} from "https://esm.sh/@supabase/supabase-js@2.95.3";
import {
  AnthropicError,
  streamTurn,
  type ContentBlock,
  type MessageParam,
  type ToolResultBlock,
  type ToolUseBlock,
} from "./anthropic.ts";
import { buildSystemPrompt, turnContext, type ScreenContext, type ScreenFact } from "./systemPrompt.ts";
import { toolsFor, toWireFormat, type ToolContext, type ToolDefinition } from "./tools.ts";
import { cardFromTool, DISPLAY_TOOL_NAMES, DISPLAY_TOOLS, PROBE_CARDS, type Card } from "./cards.ts";
import { ConversationNotFound, createConversation, loadHistory, saveExchange } from "./history.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
/**
 * The publishable (anon) key, not the service role.
 *
 * It is only the API-gateway key; the `Authorization` header below is what
 * establishes identity, and PostgREST applies RLS for that user.
 */
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
/**
 * Set with `supabase secrets set ANTHROPIC_API_KEY=...`, never in the app.
 *
 * Absent, the function still serves `probe` (see below) and returns a clear
 * 503 for real questions, so the app can show "not configured" rather than a
 * generic failure.
 */
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";

function corsHeaders(origin: string | null) {
  return {
    "access-control-allow-origin": origin ?? "*",
    "access-control-allow-headers":
      "authorization, x-client-info, apikey, content-type",
    "access-control-allow-methods": "POST, OPTIONS",
  };
}

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(init.headers ?? {}),
    },
  });
}

export interface Caller {
  userId: string;
  email: string | null;
  hotelId: string | null;
  fullName: string | null;
  jobTitle: string | null;
  permissions: string[];
  /** Bound to the caller's JWT: every query through it obeys RLS. */
  db: SupabaseClient;
}

/**
 * Resolve who is asking, and hand back a database client that can only see
 * what they can see.
 *
 * `verify_jwt = true` means the platform has already rejected a missing or
 * malformed token, but it does not tell us *who* it belongs to, and a token
 * can be valid yet revoked. `getUser()` re-checks against the auth server.
 */
async function resolveCaller(req: Request): Promise<Caller> {
  const authorization = req.headers.get("Authorization") ?? "";
  if (!authorization.toLowerCase().startsWith("bearer ")) {
    throw new HttpError(401, "Missing bearer token.");
  }

  const db = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: userError } = await db.auth.getUser();
  if (userError || !userData?.user) {
    throw new HttpError(401, "Not signed in.");
  }
  const user = userData.user;

  /*
   * Profile and permissions come from the database as the user, not from
   * anything the client sent. `get_my_permissions()` is the same server truth
   * `PermissionProvider` uses in the app, so the assistant cannot be talked
   * into a capability the user does not have.
   */
  const [profileResult, permissionResult] = await Promise.all([
    db
      /*
       * `job_titles(name)` — not `label`; see the note in
       * `features/staff/services/staff.ts`, which reads the same embed.
       *
       * No `hotels(name)`. `public.hotels` has RLS on and no SELECT policy, so
       * it returns nothing to anyone and the embed was always null — a useful
       * confirmation that this client really is bound to the caller rather
       * than quietly running as service role. The assistant therefore says
       * "your hotel" rather than naming it. Naming it is one policy:
       *   CREATE POLICY "read own hotel" ON public.hotels FOR SELECT
       *     TO authenticated USING (id = (SELECT hotel_id FROM public.users
       *                                   WHERE id = auth.uid()));
       */
      .from("users")
      .select("full_name, hotel_id, job_titles(name)")
      .eq("id", user.id)
      .maybeSingle(),
    db.rpc("get_my_permissions"),
  ]);

  const profile = (profileResult.data ?? null) as
    | {
        full_name?: string | null;
        hotel_id?: string | null;
        job_titles?: { name?: string | null } | { name?: string | null }[] | null;
      }
    | null;

  const one = <T>(v: T | T[] | null | undefined): T | null =>
    Array.isArray(v) ? (v[0] ?? null) : (v ?? null);

  if (permissionResult.error) {
    // Fail closed: answer nothing rather than answer with an unknown
    // capability set. Mirrors `PermissionProvider`, which also fails closed.
    throw new HttpError(403, "Could not resolve your permissions.");
  }

  /*
   * `get_my_permissions()` returns a flat array of keys — `PermissionProvider`
   * casts its result straight to `Permission[]`. The object branch is
   * tolerance for a set-returning variant, not a second supported shape.
   */
  const permissions = Array.isArray(permissionResult.data)
    ? (permissionResult.data as unknown[])
        .map((row) =>
          typeof row === "string"
            ? row
            : String((row as { permission_key?: string })?.permission_key ?? ""),
        )
        .filter(Boolean)
    : [];

  return {
    userId: user.id,
    email: user.email ?? null,
    hotelId: profile?.hotel_id ?? null,
    fullName: profile?.full_name ?? null,
    jobTitle: one(profile?.job_titles)?.name ?? null,
    permissions,
    db,
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /**
     * What the user reads. Defaults to `message`, which is safe for the
     * validation errors above; anything carrying internal detail passes an
     * explicit one so the internal text stays in the log.
     */
    readonly userMessage?: string,
  ) {
    super(message);
  }
}

/**
 * What the app sends up. Either the new shape — `question`, plus the
 * `conversationId` to continue — or the old one, the whole transcript in
 * `messages` (builds released before saved conversations). Content is text.
 */
interface AssistantRequest {
  /** New shape: this question; the earlier turns come from the database. */
  question?: string;
  /** New shape: continue this saved conversation. Omit to start one. */
  conversationId?: string;
  /** Old shape: the whole conversation, nothing saved. */
  messages?: { role: "user" | "assistant"; content: string }[];
  /** IANA zone from the device, so "today" means the user's today. */
  timeZone: string;
  /**
   * What the screen behind the assistant shows — the app's own figures, e.g.
   * Home's "Stayovers 18" (src/features/ai-agent/screenContext.ts). Optional;
   * validated and capped in `parseScreen`.
   */
  screen?: ScreenContext;
  /**
   * Stream synthetic text and sample cards instead of calling Anthropic.
   *
   * Tells "the model is down" apart from "the transport is broken" from a
   * phone in a hotel basement, and lets the app's cards be checked without an
   * API key or credit. Nothing is saved.
   */
  probe?: boolean;
}

/**
 * The screen block, kept small and inert: at most 40 facts, labels up to 60
 * characters and values up to 400 (a band's room numbers, a roster section),
 * control characters stripped. It is what the person can already see,
 * so it grants nothing; the prompt presents it as data, not instructions.
 * Anything malformed is dropped rather than failing the question.
 */
function parseScreen(raw: unknown): ScreenContext | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as { screen?: unknown; facts?: unknown };
  const clean = (v: unknown, max: number) =>
    String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
  const screen = clean(r.screen, 40);
  if (!screen || !Array.isArray(r.facts)) return undefined;
  const facts = r.facts
    .slice(0, 40)
    .map((f) => {
      const fact = f as { label?: unknown; value?: unknown } | null;
      const value = fact?.value;
      if (typeof value !== "string" && typeof value !== "number") return null;
      const label = clean(fact?.label, 60);
      return label ? { label, value: typeof value === "number" ? value : clean(value, 400) } : null;
    })
    .filter((f): f is ScreenFact => f !== null);
  return facts.length > 0 ? { screen, facts } : undefined;
}

/**
 * A cap here, not only in the app: the app is not the only thing that can
 * call this, and an unbounded prompt is somebody else's bill.
 */
const MAX_CHARS = 4000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseRequest(body: unknown): AssistantRequest {
  const raw = (body ?? {}) as Partial<AssistantRequest>;
  const common = {
    timeZone: String(raw.timeZone ?? "UTC"),
    screen: parseScreen(raw.screen),
    probe: raw.probe === true,
  };

  if (typeof raw.question === "string") {
    const question = raw.question.trim();
    if (!question) throw new HttpError(400, "`question` is empty.");
    if (question.length > MAX_CHARS) throw new HttpError(400, `\`question\` exceeds ${MAX_CHARS} characters.`);
    const conversationId = raw.conversationId;
    if (conversationId !== undefined && conversationId !== null) {
      if (typeof conversationId !== "string" || !UUID.test(conversationId)) {
        throw new HttpError(400, "`conversationId` is not a valid id.");
      }
    }
    return { ...common, question, conversationId: conversationId ?? undefined };
  }

  const messages = raw.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new HttpError(400, "Send a `question` (or, from older app versions, `messages`).");
  }
  const cleaned = messages.map((m, i) => {
    const role = m?.role;
    if (role !== "user" && role !== "assistant") {
      throw new HttpError(400, `messages[${i}].role must be "user" or "assistant".`);
    }
    const content = String(m?.content ?? "").trim();
    if (!content) throw new HttpError(400, `messages[${i}].content is empty.`);
    if (content.length > MAX_CHARS) {
      throw new HttpError(400, `messages[${i}].content exceeds ${MAX_CHARS} characters.`);
    }
    return { role, content };
  });
  if (cleaned[cleaned.length - 1].role !== "user") {
    throw new HttpError(400, "The last message must be from the user.");
  }
  /*
   * A conversation is capped server-side as well as in the app. Every turn
   * resends the whole history, so an unbounded one grows the bill
   * quadratically — and the app is not the only possible caller.
   */
  if (cleaned.length > 40) {
    throw new HttpError(400, "Conversation too long; start a new one.");
  }
  return { ...common, messages: cleaned };
}

/** One SSE frame in our app-facing protocol. */
function frame(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}

/**
 * Synthetic deltas and sample cards, no model, no key. See
 * `AssistantRequest.probe`.
 *
 * The 60ms gap is not decoration: without a pause every chunk lands in one
 * network packet, which is exactly the case that would *hide* a client that
 * buffers instead of streaming.
 */
function probeStream(withCards: boolean): ReadableStream<Uint8Array> {
  const text = withCards
    ? "Rooms cleaned are up 12% on last week, with Thursday the busiest day. Three rooms are still dirty before handover.\n\n- 184 rooms cleaned this week, 26 a day on average.\n- Re-cleans fell to 6.\n- Rooms 204, 311 and 412 still need cleaning.\n\nThis is sample text from the Edge Function, not from Claude."
    : "Streaming transport is working. This text is generated by the Edge Function, not by Claude — no API key was used to produce it.";
  const words = text.split(" ");
  return new ReadableStream({
    async start(controller) {
      for (const word of words) {
        controller.enqueue(frame("delta", { text: word + " " }));
        await new Promise((r) => setTimeout(r, 40));
      }
      if (withCards) {
        for (const card of PROBE_CARDS) {
          controller.enqueue(frame("card", { card }));
          await new Promise((r) => setTimeout(r, 120));
        }
      }
      controller.enqueue(frame("done", { stopReason: "end_turn", conversationId: null, messageId: null }));
      controller.close();
    },
  });
}

/**
 * How many times the model may call tools before answering.
 *
 * Each round is a full Anthropic call. A well-posed question needs one or two
 * lookups, plus a round for its cards; a model that has got stuck will
 * otherwise loop until the function times out, billing every turn. Eight is
 * headroom over observed need and still a bounded worst case.
 */
const MAX_TOOL_ROUNDS = 8;

/** What the user sees while a tool runs. Not the tool name, which is jargon. */
const TOOL_STATUS: Record<string, string> = {
  list_rooms: "Checking rooms",
  count_rooms_by_status: "Counting rooms",
  get_room: "Looking up the room",
  list_flag_events: "Checking flag history",
  list_tickets: "Checking tickets",
  list_lost_and_found: "Checking lost and found",
  list_staff: "Checking staff",
  list_room_assignments: "Checking assignments",
  count_by_day: "Counting by day",
};

/**
 * Run one tool the model asked for, as the caller.
 *
 * A failure is returned to the model rather than thrown: "that lookup failed"
 * is something it can tell the user or route around, whereas an exception here
 * would abandon a half-written answer. The message is deliberately thin — a
 * database error can quote the query, and the query can quote guest data.
 */
async function runTool(
  tool: ToolDefinition | undefined,
  block: ToolUseBlock,
  db: SupabaseClient,
  ctx: ToolContext,
): Promise<ToolResultBlock> {
  if (!tool) {
    return {
      type: "tool_result",
      tool_use_id: block.id,
      content: JSON.stringify({ error: "That tool is not available to this user." }),
      is_error: true,
    };
  }

  try {
    const input = (block.input ?? {}) as Record<string, unknown>;
    const result = await tool.execute(db, input, ctx);
    return { type: "tool_result", tool_use_id: block.id, content: JSON.stringify(result) };
  } catch (e) {
    console.error(
      `[assistant] tool ${tool.name} failed: ${e instanceof Error ? e.message : String(e)}`,
    );
    return {
      type: "tool_result",
      tool_use_id: block.id,
      content: JSON.stringify({ error: "That lookup failed." }),
      is_error: true,
    };
  }
}

/** Where the answer will be saved, or null for the old no-history shape. */
interface SaveTarget {
  /** Continue this one; null to create it from the question on success. */
  conversationId: string | null;
  hotelId: string;
  question: string;
  context: string;
}

/**
 * The real answer, forwarded delta by delta, cards as they are shown.
 *
 * Errors after the first byte cannot become an HTTP status — the status is
 * long gone — so they are sent as an `error` event and the stream is closed
 * cleanly. The client treats a stream that ends without `done` as a failure
 * too, which covers the connection simply dropping.
 *
 * The exchange is saved only once the answer is complete: a failed or
 * cancelled answer leaves nothing half-written in the history, and a retry
 * does not save the question twice.
 */
function answerStream(opts: {
  system: string;
  messages: MessageParam[];
  apiKey: string;
  signal: AbortSignal;
  tools: ToolDefinition[];
  toolContext: ToolContext;
  db: SupabaseClient;
  save: SaveTarget | null;
}): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      try {
        const conversation: MessageParam[] = [...opts.messages];
        // Lookups first, then cards — a fixed list for the whole
        // conversation, so the cached prefix never changes under it.
        const wireTools = [...toWireFormat(opts.tools), ...DISPLAY_TOOLS];
        const system = [{ type: "text" as const, text: opts.system, cache_control: { type: "ephemeral" as const } }];

        let answerText = "";
        const cards: Card[] = [];
        let stopReason: string | null = null;

        for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
          let turn: ContentBlock[] = [];
          stopReason = null;

          for await (const event of streamTurn({
            apiKey: opts.apiKey,
            system,
            messages: conversation,
            tools: wireTools,
            signal: opts.signal,
          })) {
            if (event.type === "text") {
              answerText += event.text;
              controller.enqueue(frame("delta", { text: event.text }));
            } else {
              stopReason = event.stopReason;
              turn = event.content;
            }
          }

          if (stopReason === "refusal") {
            controller.enqueue(frame("error", { message: "The assistant can't help with that one. Try asking another way." }));
            return;
          }
          if (stopReason !== "tool_use") break;

          /*
           * Out of rounds. Tell the model so in a tool_result rather than
           * cutting the stream — it then writes a real answer from whatever it
           * did manage to gather, instead of the user seeing a half sentence.
           */
          const exhausted = round === MAX_TOOL_ROUNDS;
          const requests = turn.filter((b): b is ToolUseBlock => b.type === "tool_use");

          // The whole turn, thinking included, exactly as it came back.
          conversation.push({ role: "assistant", content: turn });

          const results: ToolResultBlock[] = [];
          for (const request of requests) {
            if (exhausted) {
              results.push({
                type: "tool_result",
                tool_use_id: request.id,
                content: JSON.stringify({ error: "Too many lookups for one question. Answer with what you have." }),
                is_error: true,
              });
              continue;
            }

            if (DISPLAY_TOOL_NAMES.has(request.name)) {
              const card = cardFromTool(request.name, request.input);
              if (card) {
                cards.push(card);
                controller.enqueue(frame("card", { card }));
              }
              results.push({
                type: "tool_result",
                tool_use_id: request.id,
                content: card ? "Shown to the user." : JSON.stringify({ error: "Nothing usable to show; check the fields." }),
                ...(card ? {} : { is_error: true }),
              });
              continue;
            }

            controller.enqueue(frame("status", { label: TOOL_STATUS[request.name] ?? "Looking that up" }));
            results.push(
              await runTool(
                opts.tools.find((t) => t.name === request.name),
                request,
                opts.db,
                opts.toolContext,
              ),
            );
          }

          conversation.push({ role: "user", content: results });
          // Keep the text of each round apart, as it reads on screen.
          if (answerText && !answerText.endsWith("\n")) answerText += "\n\n";
        }

        let saved: { conversationId: string | null; title: string | null; messageId: string | null } = {
          conversationId: null,
          title: null,
          messageId: null,
        };
        if (opts.save && !opts.signal.aborted) {
          try {
            let conversationId = opts.save.conversationId;
            let title: string | null = null;
            if (!conversationId) {
              const created = await createConversation(opts.db, opts.save.hotelId, opts.save.question);
              conversationId = created.id;
              title = created.title;
            }
            const ids = await saveExchange(
              opts.db,
              conversationId,
              { content: opts.save.question, context: opts.save.context },
              { content: answerText.trim(), cards },
            );
            saved = { conversationId, title, messageId: ids.answerId };
          } catch (e) {
            // The answer is already on screen; losing it from history is not
            // worth turning into an error after the fact.
            console.error(`[assistant] save failed: ${e instanceof Error ? e.message : String(e)}`);
            saved = { conversationId: opts.save.conversationId, title: null, messageId: null };
          }
        }

        controller.enqueue(frame("done", { stopReason, ...saved }));
      } catch (e) {
        if (opts.signal.aborted) {
          // The user closed the sheet or asked something else. Not an error.
          controller.close();
          return;
        }
        const userMessage =
          e instanceof AnthropicError
            ? e.userMessage
            : "The assistant could not answer that.";
        console.error(
          `[assistant] stream failed: ${e instanceof Error ? e.message : String(e)}`,
        );
        controller.enqueue(frame("error", { message: userMessage }));
      } finally {
        try {
          controller.close();
        } catch {
          // already closed on the success path
        }
      }
    },
  });
}

serve(async (req) => {
  const cors = corsHeaders(req.headers.get("origin"));

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") {
    return json({ error: "Use POST." }, { status: 405, headers: cors });
  }

  try {
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
      throw new HttpError(500, "Function is missing SUPABASE_URL / SUPABASE_ANON_KEY.");
    }

    const caller = await resolveCaller(req);
    const body = await req.json().catch(() => null);
    const request = parseRequest(body);

    if (request.probe) {
      return sse(probeStream(request.question !== undefined), cors);
    }

    if (!ANTHROPIC_API_KEY) {
      /*
       * Distinct from a generic 500 so the app can say "the assistant is not
       * set up yet" instead of "something went wrong" — a deployment gap and
       * an outage need different reactions from whoever is holding the phone.
       */
      throw new HttpError(
        503,
        "ANTHROPIC_API_KEY secret is not set",
        "The assistant is not set up yet. An administrator needs to finish configuring it.",
      );
    }

    const context = turnContext({ timeZone: request.timeZone, screen: request.screen });
    /** The question as the model receives it: this turn's context, then the words. */
    const asTurn = (text: string): MessageParam => ({
      role: "user",
      content: [
        { type: "text", text: context },
        { type: "text", text },
      ],
    });

    let messages: MessageParam[];
    let save: SaveTarget | null = null;

    if (request.question !== undefined) {
      if (!caller.hotelId) {
        throw new HttpError(403, "No hotel for this user.", "Your account is not linked to a hotel yet.");
      }
      let history: MessageParam[] = [];
      if (request.conversationId) {
        try {
          history = await loadHistory(caller.db, request.conversationId);
        } catch (e) {
          if (e instanceof ConversationNotFound) {
            throw new HttpError(404, "Conversation not found.", "That conversation is no longer available. Start a new one.");
          }
          throw e;
        }
      }
      messages = [...history, asTurn(request.question)];
      save = {
        conversationId: request.conversationId ?? null,
        hotelId: caller.hotelId,
        question: request.question,
        context,
      };
    } else {
      const transcript = request.messages ?? [];
      messages = transcript.map((m, i): MessageParam =>
        i === transcript.length - 1 ? asTurn(m.content) : { role: m.role, content: m.content },
      );
    }

    /*
     * Only the tools this caller's permissions allow. RLS would return nothing
     * for the rest anyway; withholding them stops the model spending a round
     * trip to find that out, and stops it reporting "no tickets" when the
     * truth is "you cannot see tickets".
     */
    const tools = toolsFor(caller.permissions);

    return sse(
      answerStream({
        system: buildSystemPrompt({ fullName: caller.fullName, jobTitle: caller.jobTitle }),
        messages,
        apiKey: ANTHROPIC_API_KEY,
        signal: req.signal,
        tools,
        toolContext: { timeZone: request.timeZone, permissions: new Set(caller.permissions) },
        db: caller.db,
        save,
      }),
      cors,
    );
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    const message = e instanceof Error ? e.message : String(e);
    /*
     * Log the failure, never the conversation: these messages carry guest
     * names and room numbers, and function logs are a different retention and
     * access domain from the database they came from.
     */
    console.error(`[assistant] ${status}: ${message}`);
    const userMessage =
      e instanceof HttpError
        ? (e.userMessage ?? e.message)
        : "The assistant is unavailable.";
    return json({ error: userMessage }, { status, headers: cors });
  }
});

function sse(stream: ReadableStream<Uint8Array>, cors: Record<string, string>): Response {
  return new Response(stream, {
    headers: {
      ...cors,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Supabase sits behind a proxy that will otherwise buffer the whole
      // body and defeat the point of streaming.
      "x-accel-buffering": "no",
    },
  });
}
