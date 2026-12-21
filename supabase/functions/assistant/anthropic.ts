/// <reference lib="deno.ns" />
/**
 * The Anthropic call, and nothing else.
 *
 * Kept apart from `index.ts` so the transport (auth, SSE framing, errors) can
 * be read without the model wire format tangled through it.
 *
 * ## Why the SDK, not a hand-written parser
 *
 * The previous version parsed Anthropic's SSE itself and kept only `text` and
 * `tool_use` blocks. The model thinks before it answers, and on a turn that
 * calls a tool those `thinking` blocks have to go back to the API unchanged
 * with the tool results — dropping them breaks the lookup loop. The SDK's
 * stream helper assembles the complete turn (`finalMessage()`), every block
 * as the API sent it, so the loop in `index.ts` can append it verbatim.
 */

import Anthropic from "npm:@anthropic-ai/sdk@1.23.0";

/**
 * Same price as Claude Sonnet 5 ($2 / $10 per million tokens), with cached
 * input at half Sonnet 5's rate — which is most of a saved conversation.
 */
export const ANTHROPIC_MODEL = "claude-sonnet-5-5";

/**
 * Room for a full analysis with cards. Thinking counts against this too, so
 * the old 1024 cut longer answers off mid-sentence. Still a bound on what a
 * runaway reply can cost: 8000 output tokens is $0.08 at most.
 */
export const MAX_TOKENS = 8000;

/**
 * `medium`: Anthropic's starting point for multistep tool use. A data question
 * here is exactly that — look up, maybe look up again, then answer. Sonnet 5.5
 * defaults to `high`, which thinks longer (and bills more) on every greeting.
 */
const EFFORT = "medium" as const;

/**
 * If the model declines in a category that another model may handle, the API
 * retries on that model inside the same call. Hotel questions should never
 * hit this; it is there so a false positive becomes an answer, not an error.
 */
const BETAS = ["server-side-fallback-2026-07-01"];

export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ContentBlock = Anthropic.Beta.BetaContentBlock;
export type ToolUseBlock = Anthropic.Beta.BetaToolUseBlock;
export type ToolResultBlock = Anthropic.Beta.BetaToolResultBlockParam;
export type ToolParam = Anthropic.Beta.BetaTool;
export type TextBlockParam = Anthropic.Beta.BetaTextBlockParam;

export class AnthropicError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** What the user should see. Never the upstream body, which can echo the prompt. */
    readonly userMessage: string,
  ) {
    super(message);
  }
}

/**
 * Translate an upstream failure into something a housekeeper can act on.
 *
 * The upstream body is deliberately not forwarded: Anthropic echoes parts of
 * the request in some errors, and the request contains the conversation.
 */
function describeFailure(status: number, message: string): string {
  if (status === 401 || status === 403) {
    return "The assistant is not configured correctly. Please tell an administrator.";
  }
  if (status === 400 && /credit balance/i.test(message)) {
    return "The assistant is out of credit. Please tell an administrator.";
  }
  if (status === 429) {
    return "The assistant is busy right now. Try again in a moment.";
  }
  if (status === 529 || status >= 500) {
    return "The assistant is temporarily unavailable. Try again shortly.";
  }
  return "The assistant could not answer that.";
}

/** One event from a model turn, reduced to what the handler acts on. */
export type TurnEvent =
  | { type: "text"; text: string }
  /**
   * The turn ended. `content` is the complete assistant turn — thinking,
   * text and tool calls exactly as sent — which the caller appends verbatim
   * before replying with tool results.
   */
  | { type: "stop"; stopReason: string | null; content: ContentBlock[] };

let client: Anthropic | null = null;
function anthropic(apiKey: string): Anthropic {
  // The SDK retries 429/5xx itself (twice by default), so no loop here.
  if (!client) client = new Anthropic({ apiKey, timeout: 120_000 });
  return client;
}

/**
 * Stream one model turn: text as it arrives, then the assembled turn.
 *
 * `system` is passed as blocks so the caller can mark the stable part for
 * caching; `cache_control` at the top level then caches the conversation up
 * to its last message, which is what makes resending a saved conversation
 * cheap (cached input is a tenth of the normal price).
 */
export async function* streamTurn(opts: {
  apiKey: string;
  system: TextBlockParam[];
  messages: MessageParam[];
  tools: ToolParam[];
  signal?: AbortSignal;
}): AsyncGenerator<TurnEvent> {
  let finalMessage: Anthropic.Beta.BetaMessage;
  try {
    const stream = anthropic(opts.apiKey).beta.messages.stream(
      {
        model: ANTHROPIC_MODEL,
        max_tokens: MAX_TOKENS,
        betas: BETAS,
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: EFFORT },
        cache_control: { type: "ephemeral" },
        system: opts.system,
        messages: opts.messages,
        ...(opts.tools.length > 0 ? { tools: opts.tools } : {}),
      },
      { signal: opts.signal },
    );

    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield { type: "text", text: event.delta.text };
      }
    }
    finalMessage = await stream.finalMessage();
  } catch (e) {
    if (e instanceof Anthropic.APIError) {
      const status = typeof e.status === "number" ? e.status : 502;
      throw new AnthropicError(
        status,
        `anthropic ${status}: ${e.message.slice(0, 500)}`,
        describeFailure(status, e.message),
      );
    }
    throw e;
  }

  yield {
    type: "stop",
    stopReason: finalMessage.stop_reason ?? null,
    content: finalMessage.content,
  };
}
