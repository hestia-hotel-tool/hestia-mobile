/// <reference lib="deno.ns" />
/**
 * Cards: what an answer can show besides its text.
 *
 * The model writes its answer as text and, when the question calls for it,
 * calls one of the `show_*` tools below. Those tools look nothing up — the
 * handler turns the call into a `card` event for the app and tells the model
 * "shown". Every card is rebuilt here from the model's input with types
 * checked and lengths capped, so the app only ever renders the shapes in
 * `src/features/ai-agent/types.ts`, never raw model output.
 *
 * Kinds (the patterns in the design reference):
 *   report    — figure tiles (value, label, ▲/▼ change) and/or a line chart
 *               comparing two periods
 *   checklist — a review: each step done ✓, an issue with a count, or pending
 *   actions   — buttons that open a screen or ask a follow-up question
 *
 * Nothing here changes data. "Open Rooms" navigates; "Ask: …" sends a
 * question. The assistant stays read-only.
 */

import type { ToolParam } from "./anthropic.ts";

/** Screens an "open" button may go to. The app maps each to its route. */
export const SCREENS = ["home", "rooms", "tickets", "lost_and_found", "staff", "chat"] as const;
export type Screen = (typeof SCREENS)[number];

export interface Figure {
  label: string;
  value: string;
  note?: string;
  change?: { direction: "up" | "down"; text: string; good: boolean };
}

export interface ChartSeries {
  name: string;
  values: number[];
  /** The current period is solid with a fill; the comparison is dashed. */
  style: "solid" | "dashed";
}

export interface Chart {
  title?: string;
  xLabel?: string;
  yLabel?: string;
  labels: string[];
  series: ChartSeries[];
}

export type ChecklistState = "done" | "issue" | "pending";

export type Card =
  | { kind: "report"; title?: string; figures: Figure[]; chart?: Chart }
  | {
      kind: "checklist";
      title?: string;
      items: { label: string; state: ChecklistState; count?: number; detail?: string }[];
    }
  | {
      kind: "actions";
      buttons: ({ label: string; type: "open"; screen: Screen } | { label: string; type: "ask"; question: string })[];
    };

export const DISPLAY_TOOL_NAMES = new Set(["show_report", "show_checklist", "show_actions"]);

export const DISPLAY_TOOLS: ToolParam[] = [
  {
    name: "show_report",
    description:
      "Show figures, and optionally a chart, under your answer. Use for questions about how things are going, totals, or what changed — e.g. 'how many rooms were cleaned this week vs last'. 2–4 figures: the headline numbers, each with a short label and, where you compared periods, the change. Add a chart only when you have a value per day or per period from a lookup (count_by_day); give the current period as a solid series and the comparison as a dashed one. Only real numbers from your lookups — never estimates. Do not repeat every figure in your text; the text gives the conclusion.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Optional, a few words, e.g. 'Tickets this week'." },
        figures: {
          type: "array",
          description: "2 to 4 headline figures.",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "e.g. 'Rooms cleaned'." },
              value: { type: "string", description: "As displayed, e.g. '42', '87%', '3.5/day'." },
              note: { type: "string", description: "Optional small print, e.g. 'this week'." },
              change: {
                type: "object",
                description: "Optional change versus the previous period.",
                properties: {
                  direction: { type: "string", enum: ["up", "down"] },
                  text: { type: "string", description: "e.g. '23%' or '4 rooms'." },
                  good: { type: "boolean", description: "Whether this change is good news (green) or bad (red)." },
                },
                required: ["direction", "text", "good"],
              },
            },
            required: ["label", "value"],
          },
        },
        chart: {
          type: "object",
          description: "Optional line chart.",
          properties: {
            title: { type: "string" },
            x_label: { type: "string", description: "e.g. 'Day of week'." },
            y_label: { type: "string", description: "e.g. 'Tickets'." },
            labels: { type: "array", items: { type: "string" }, description: "X-axis labels, e.g. ['Mon','Tue',…]. At most 14." },
            series: {
              type: "array",
              description: "1 or 2 series, each with one value per label.",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", description: "e.g. 'This week'." },
                  values: { type: "array", items: { type: "number" } },
                  style: { type: "string", enum: ["solid", "dashed"] },
                },
                required: ["name", "values", "style"],
              },
            },
          },
          required: ["labels", "series"],
        },
      },
      required: ["figures"],
    },
  },
  {
    name: "show_checklist",
    description:
      "Show a review as a checklist under your answer: each thing you checked, marked done, an issue (with how many), or pending. Use when asked to check, review or go through something — e.g. 'check today's rooms and flag anything off'. 3–7 items, in the order you checked them. Mark something an issue only when your lookups showed a problem, and say what it is in your text.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Optional, e.g. 'End-of-shift check'." },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "e.g. 'Dirty rooms assigned'." },
              state: { type: "string", enum: ["done", "issue", "pending"] },
              count: { type: "integer", description: "For an issue: how many, e.g. 3." },
              detail: { type: "string", description: "Optional, a few words, e.g. 'rooms 204, 311'." },
            },
            required: ["label", "state"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "show_actions",
    description:
      "Show up to 3 buttons under your answer: open the screen where the person can act on it, or ask a natural follow-up question. Use when there is an obvious next step — e.g. after listing flagged rooms, 'Open Rooms'; after a weekly summary, 'Compare with last month'. Buttons never change anything; you remain read-only. Call it last, after any other card.",
    input_schema: {
      type: "object",
      properties: {
        buttons: {
          type: "array",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "2–4 words, e.g. 'Open Rooms'." },
              type: { type: "string", enum: ["open", "ask"] },
              screen: { type: "string", enum: [...SCREENS], description: "For type 'open'." },
              question: { type: "string", description: "For type 'ask': the question to send, written as the person would ask it." },
            },
            required: ["label", "type"],
          },
        },
      },
      required: ["buttons"],
    },
  },
];

// ---------------------------------------------------------------------------
// Cleaning. Anything malformed is dropped, not repaired into something wrong.

const str = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return s ? s.slice(0, max) : undefined;
};

function cleanFigure(raw: unknown): Figure | null {
  const f = raw as Record<string, unknown> | null;
  const label = str(f?.label, 40);
  const value = str(f?.value, 24) ?? (typeof f?.value === "number" ? String(f.value) : undefined);
  if (!label || !value) return null;
  const figure: Figure = { label, value };
  const note = str(f?.note, 40);
  if (note) figure.note = note;
  const c = f?.change as Record<string, unknown> | undefined;
  const text = str(c?.text, 16);
  if (c && text && (c.direction === "up" || c.direction === "down")) {
    figure.change = { direction: c.direction, text, good: c.good === true };
  }
  return figure;
}

function cleanChart(raw: unknown): Chart | undefined {
  const c = raw as Record<string, unknown> | null;
  if (!c || !Array.isArray(c.labels) || !Array.isArray(c.series)) return undefined;
  const labels = c.labels.slice(0, 14).map((l) => str(l, 12) ?? "");
  if (labels.length < 2) return undefined;
  const series = c.series
    .slice(0, 2)
    .map((s): ChartSeries | null => {
      const r = s as Record<string, unknown> | null;
      const name = str(r?.name, 30);
      if (!name || !Array.isArray(r?.values)) return null;
      const values = labels.map((_, i) => {
        const n = Number((r!.values as unknown[])[i]);
        return Number.isFinite(n) ? n : 0;
      });
      return { name, values, style: r?.style === "dashed" ? "dashed" : "solid" };
    })
    .filter((s): s is ChartSeries => s !== null);
  if (series.length === 0) return undefined;
  const chart: Chart = { labels, series };
  const title = str(c.title, 50);
  const xLabel = str(c.x_label, 30);
  const yLabel = str(c.y_label, 20);
  if (title) chart.title = title;
  if (xLabel) chart.xLabel = xLabel;
  if (yLabel) chart.yLabel = yLabel;
  return chart;
}

/** Turn a display-tool call into a card, or null if nothing usable came in. */
export function cardFromTool(name: string, input: unknown): Card | null {
  const i = (input ?? {}) as Record<string, unknown>;

  if (name === "show_report") {
    const figures = (Array.isArray(i.figures) ? i.figures : [])
      .slice(0, 4)
      .map(cleanFigure)
      .filter((f): f is Figure => f !== null);
    const chart = cleanChart(i.chart);
    if (figures.length === 0 && !chart) return null;
    const card: Card = { kind: "report", figures };
    const title = str(i.title, 50);
    if (title) card.title = title;
    if (chart) card.chart = chart;
    return card;
  }

  if (name === "show_checklist") {
    const items = (Array.isArray(i.items) ? i.items : [])
      .slice(0, 8)
      .map((raw) => {
        const r = raw as Record<string, unknown> | null;
        const label = str(r?.label, 60);
        const state = r?.state;
        if (!label || (state !== "done" && state !== "issue" && state !== "pending")) return null;
        const item: { label: string; state: ChecklistState; count?: number; detail?: string } = { label, state };
        const count = Number(r?.count);
        if (state === "issue" && Number.isInteger(count) && count > 0) item.count = Math.min(count, 999);
        const detail = str(r?.detail, 80);
        if (detail) item.detail = detail;
        return item;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (items.length === 0) return null;
    const card: Card = { kind: "checklist", items };
    const title = str(i.title, 50);
    if (title) card.title = title;
    return card;
  }

  if (name === "show_actions") {
    const buttons = (Array.isArray(i.buttons) ? i.buttons : [])
      .slice(0, 3)
      .map((raw) => {
        const r = raw as Record<string, unknown> | null;
        const label = str(r?.label, 28);
        if (!label) return null;
        if (r?.type === "open" && (SCREENS as readonly string[]).includes(String(r.screen))) {
          return { label, type: "open" as const, screen: r.screen as Screen };
        }
        const question = str(r?.question, 300);
        if (r?.type === "ask" && question) return { label, type: "ask" as const, question };
        return null;
      })
      .filter((b): b is NonNullable<typeof b> => b !== null);
    return buttons.length > 0 ? { kind: "actions", buttons } : null;
  }

  return null;
}

/**
 * A card as text, for replaying a saved answer to the model.
 *
 * When a conversation continues, the model has to know what it showed — "the
 * second figure" or "why is Tuesday so high?" refer to the cards — but the
 * card JSON is not worth its tokens. This is the readable gist.
 */
export function cardsAsText(cards: Card[]): string {
  const lines: string[] = [];
  for (const card of cards) {
    if (card.kind === "report") {
      const figs = card.figures
        .map((f) => `${f.label} ${f.value}${f.change ? ` (${f.change.direction === "up" ? "up" : "down"} ${f.change.text})` : ""}`)
        .join("; ");
      lines.push(`[Shown: ${card.title ? `${card.title} — ` : ""}${figs}]`);
      if (card.chart) {
        for (const s of card.chart.series) {
          lines.push(`[Chart ${s.name}: ${card.chart.labels.map((l, i) => `${l} ${s.values[i]}`).join(", ")}]`);
        }
      }
    } else if (card.kind === "checklist") {
      const items = card.items
        .map((it) => `${it.label}: ${it.state}${it.count ? ` (${it.count})` : ""}`)
        .join("; ");
      lines.push(`[Checklist${card.title ? ` ${card.title}` : ""}: ${items}]`);
    } else if (card.kind === "actions") {
      lines.push(`[Buttons: ${card.buttons.map((b) => b.label).join(", ")}]`);
    }
  }
  return lines.join("\n");
}

/** Sample cards for `probe` mode, so the app's rendering can be tested without the model. */
export const PROBE_CARDS: Card[] = [
  {
    kind: "report",
    title: "Rooms cleaned",
    figures: [
      { label: "Cleaned", value: "184", note: "this week", change: { direction: "up", text: "12%", good: true } },
      { label: "Per day", value: "26/day", change: { direction: "up", text: "23%", good: true } },
      { label: "Re-cleans", value: "6", change: { direction: "down", text: "8%", good: true } },
      { label: "Open tickets", value: "11", note: "updated today" },
    ],
    chart: {
      xLabel: "Day of week",
      yLabel: "Rooms",
      labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
      series: [
        { name: "This week", values: [22, 25, 31, 40, 27, 24, 15], style: "solid" },
        { name: "Last week", values: [18, 20, 22, 26, 21, 19, 14], style: "dashed" },
      ],
    },
  },
  {
    kind: "checklist",
    title: "End-of-shift check",
    items: [
      { label: "Rooms assigned", state: "done" },
      { label: "Inspections done", state: "done" },
      { label: "Rooms still dirty", state: "issue", count: 3, detail: "204, 311, 412" },
      { label: "Flags followed up", state: "done" },
      { label: "Ready for handover", state: "pending" },
    ],
  },
  {
    kind: "actions",
    buttons: [
      { label: "Open Rooms", type: "open", screen: "rooms" },
      { label: "Compare with last month", type: "ask", question: "How does this compare with last month?" },
    ],
  },
];
