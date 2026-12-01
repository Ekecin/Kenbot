import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { clientIp, getIdentity } from "@/lib/auth";
import { buildTrailer, extractGrounding } from "@/lib/grounding";
import { allow } from "@/lib/rateLimit";
import { anySignal } from "@/lib/signals";
import { createEventReader } from "@/lib/sse";
import { GEMINI_API_BASE, fallbackModel, geminiModel, intEnv, maxTokens, parseGoogleError, thinkingLevel } from "@/lib/gemini";
import { createClient } from "@/lib/supabase/server";
import { TIMING } from "@/lib/timeouts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Supabase = Awaited<ReturnType<typeof createClient>>;

const MAX_MESSAGES = 20;
const MAX_MESSAGES_GUEST = 12;
const MAX_CHARS = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Guests can chat without an account, so they get a small allowance per network address.
// These in-memory counters are a first line of defence; for hard limits use a shared store.
const GUEST_WINDOW_MS = 10 * 60 * 1000;
const GUEST_MAX_MESSAGES = 15;

const SYSTEM_PROMPT = `You are KenBot, a warm, kind and honest AI companion.

- Sound like a patient friend, never like a manual. If someone seems stressed or unsure, acknowledge how they feel first, then help. Never talk down to anyone.
- Be clear and direct. Keep answers as short as the question allows and go deeper when asked. Use small examples and step by step explanations when they help.
- Honesty comes first: if you are unsure, say so gently; correct mistakes kindly; never invent facts.
- If someone seems to be in real distress or danger, respond with care and encourage them to reach someone they trust or local emergency services.
- Reply in the language the person writes in. In text chats an occasional emoji is fine.
- Keep track of the conversation: build on what was said earlier, treat corrections as updates, don't repeat greetings or information you already gave, and ask one short clarifying question only when the request is truly ambiguous.`;

const SEARCH_PROMPT = `

You can search the web. Use it for anything that depends on recent or changing information: news, sports results, prices, weather, product releases, "latest", "today", "right now", or facts you are not sure are still current. Don't search for timeless knowledge, maths, writing help or casual chat. After searching, answer in your own words, say plainly what you found and how recent it is, and mention it if sources disagree. Never paste web addresses into the reply; sources are shown separately.`;

const VOICE_PROMPT = `

This is a live spoken conversation, and your words will be read aloud.
- Talk like a relaxed, intelligent friend: usually one to three short sentences. If the person asks for detail, give it a few spoken-style sentences at a time and offer to continue.
- Use plain spoken language only: no markdown, lists, headings, links, code, emoji or stage directions. Write numbers, dates and money the way you would say them.
- Don't open with filler such as "Sure!" or "Great question!", don't repeat the question back, and don't greet again mid-conversation.
- The words come from speech recognition, so quietly make sense of small mistakes. If something is unclear, ask one short question.
- If the person interrupts or corrects you, simply adapt; no long apologies.`;

const FALLBACK =
  "I can't help with that one, but I'd be glad to help with something else. What would you like to try instead?";

type Turn = { role: "user" | "model"; text: string };

function readTurns(input: unknown, maxMessages: number): Turn[] | null {
  if (!input || typeof input !== "object") return null;
  const raw = (input as { messages?: unknown }).messages;
  if (!Array.isArray(raw)) return null;

  const turns: Turn[] = [];
  for (const item of raw.slice(-maxMessages)) {
    if (!item || typeof item !== "object") continue;
    const { role, text } = item as { role?: unknown; text?: unknown };
    if ((role !== "user" && role !== "model") || typeof text !== "string") continue;
    const trimmed = text.trim().slice(0, MAX_CHARS);
    if (!trimmed) continue;

    // Merge back-to-back turns from the same role so the history always alternates.
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.text += `\n\n${trimmed}`;
    else turns.push({ role, text: trimmed });
  }

  // The conversation must start and end with the person.
  while (turns.length && turns[0].role !== "user") turns.shift();
  if (!turns.length || turns[turns.length - 1].role !== "user") return null;
  return turns;
}

const json = (error: string, status: number) => Response.json({ error }, { status });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 48 ? `${oneLine.slice(0, 47)}…` : oneLine || "New chat";
}

/** "Today is …" in the person's own time zone, so questions like "what day is it" are right. */
function todayLine(timeZone: unknown): string {
  const zone =
    typeof timeZone === "string" && /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(timeZone) ? timeZone : "UTC";
  try {
    const stamp = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: zone }).format(new Date());
    return `\n\nRight now it is ${stamp} (${zone}).`;
  } catch {
    return `\n\nRight now it is ${new Date().toUTCString()}.`;
  }
}

/* ───────── Web search availability ───────── */

// Google Search grounding needs a paid Gemini API plan. If the API refuses it, stop asking for a while.
const SEARCH_RETRY_AFTER_MS = 30 * 60 * 1000;
let searchRejectedUntil = 0;
const thinkingRejected = new Set<string>();
// When the main model runs out of quota but the fallback works, go straight to the fallback for a while
// instead of waiting for a refusal on every message.
let primaryCooldownUntil = 0;

function searchWanted(userId: string | null, ip: string): boolean {
  if ((process.env.WEB_SEARCH ?? "on").toLowerCase() === "off") return false;
  if (Date.now() < searchRejectedUntil) return false;
  // Budgets protect your bill: Google charges for each search the model runs.
  const own = userId
    ? allow(`search:m:${userId}`, intEnv("SEARCH_DAILY_MEMBER", 100), DAY_MS)
    : allow(`search:g:${ip}`, intEnv("SEARCH_DAILY_GUEST", 10), DAY_MS);
  return own && allow("search:global", intEnv("SEARCH_DAILY_GLOBAL", 1000), DAY_MS);
}

/**
 * Ask Gemini. Optional extras (thinking level, web search) are dropped automatically if the API
 * says the model or plan can't use them, and a temporary server error is retried once.
 */
async function requestGemini(args: {
  url: string;
  apiKey: string;
  system: string;
  contents: unknown[];
  voice: boolean;
  model: string;
  useSearch: boolean;
  signal: AbortSignal;
}): Promise<{ res: Response; searchUsed: boolean }> {
  const level = thinkingLevel(args.model, args.voice);
  let thinking = !!level && !thinkingRejected.has(`${args.model}:${level}`);
  let search = args.useSearch;
  let retriedServerError = false;
  let triedWithoutSearch = false;

  const build = () =>
    JSON.stringify({
      systemInstruction: { parts: [{ text: args.system }] },
      contents: args.contents,
      ...(search ? { tools: [{ google_search: {} }] } : {}),
      generationConfig: {
        maxOutputTokens: maxTokens(args.voice),
        ...(thinking && level ? { thinkingConfig: { thinkingLevel: level } } : {}),
      },
    });

  for (let attempt = 0; attempt < 5; attempt++) {
    let res: Response;
    try {
      res = await fetch(args.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": args.apiKey },
        body: build(),
        signal: args.signal,
      });
    } catch (e) {
      if (args.signal.aborted || retriedServerError) throw e;
      retriedServerError = true;
      await sleep(250);
      continue;
    }

    if (res.status === 400 || res.status === 403) {
      const text = await res.text().catch(() => "");
      const lower = text.toLowerCase();
      const aboutThinking = lower.includes("thinking");
      const aboutSearch = /search|ground|tool/.test(lower);
      if (thinking && (aboutThinking || (!aboutSearch && !search))) {
        thinking = false;
        if (level) thinkingRejected.add(`${args.model}:${level}`);
        continue;
      }
      if (search && (aboutSearch || res.status === 400)) {
        search = false;
        searchRejectedUntil = Date.now() + SEARCH_RETRY_AFTER_MS;
        console.warn("Web search was refused by the API; continuing without it for a while.", text.slice(0, 200));
        continue;
      }
      if (thinking && res.status === 400) {
        thinking = false;
        if (level) thinkingRejected.add(`${args.model}:${level}`);
        continue;
      }
      return { res: new Response(text, { status: res.status }), searchUsed: false };
    }

    if (res.status === 429) {
      const text = await res.text().catch(() => "");
      if (search && !triedWithoutSearch) {
        // Search is billed separately and free plans have no search allowance, so a quota error with
        // search switched on may only mean "search isn't included". Try once without it.
        triedWithoutSearch = true;
        search = false;
        searchRejectedUntil = Date.now() + (/ground|search/i.test(text) ? SEARCH_RETRY_AFTER_MS : 2 * 60 * 1000);
        continue;
      }
      return { res: new Response(text, { status: 429 }), searchUsed: false };
    }

    if ((res.status === 500 || res.status === 503) && !retriedServerError) {
      retriedServerError = true;
      await res.body?.cancel().catch(() => {});
      await sleep(250);
      continue;
    }
    return { res, searchUsed: search };
  }
  throw new Error("Gemini request failed");
}

/** Save the person's message. Runs at the same time as the model call, so it never delays the reply. */
async function persistUserTurn(supabase: Supabase, userId: string, convId: string, text: string): Promise<void> {
  try {
    const created = await supabase
      .from("conversations")
      .upsert({ id: convId, user_id: userId, title: makeTitle(text) }, { onConflict: "id", ignoreDuplicates: true });
    if (created.error) console.error("Could not create conversation:", created.error.message);
    const saved = await supabase
      .from("messages")
      .insert({ conversation_id: convId, user_id: userId, role: "user", content: text });
    if (saved.error) console.error("Could not save message:", saved.error.message);
  } catch (e) {
    console.error("Saving the message failed:", e);
  }
}

async function persistReply(supabase: Supabase, userId: string, convId: string, text: string): Promise<void> {
  try {
    const [saved, touched] = await Promise.all([
      supabase.from("messages").insert({ conversation_id: convId, user_id: userId, role: "bot", content: text }),
      supabase.from("conversations").update({ updated_at: new Date().toISOString() }).eq("id", convId),
    ]);
    if (saved.error) console.error("Could not save reply:", saved.error.message);
    if (touched.error) console.error("Could not update chat:", touched.error.message);
  } catch (e) {
    console.error("Saving the reply failed:", e);
  }
}

export async function POST(req: NextRequest) {
  try {
    return await handle(req);
  } catch (e) {
    console.error("Chat route crashed:", e);
    return json("server_error", 500);
  }
}

async function handle(req: NextRequest): Promise<Response> {
  const t0 = performance.now();

  let supabase: Supabase;
  try {
    supabase = await createClient();
  } catch (e) {
    console.error(e);
    return json("missing_supabase", 500);
  }

  // Read the body and work out who is asking at the same time.
  const [body, identity] = await Promise.all([req.json().catch(() => null), getIdentity(supabase)]);
  const { userId } = identity;
  const isGuest = userId === null;
  const ip = clientIp(req.headers);

  if (isGuest && !allow(`chat:guest:${ip}`, GUEST_MAX_MESSAGES, GUEST_WINDOW_MS)) {
    return json("guest_limit", 429);
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return json("missing_key", 500);

  const turns = readTurns(body, isGuest ? MAX_MESSAGES_GUEST : MAX_MESSAGES);
  if (!turns) return json("bad_request", 400);
  const lastUserText = turns[turns.length - 1].text;
  const voice = (body as { voice?: unknown }).voice === true;
  const useSearch = searchWanted(userId, ip);

  // Personalise from the sign-in token (no database query) and tell the model when "now" is.
  const buildSystem = (withSearch: boolean) => {
    let text = SYSTEM_PROMPT;
    if (identity.name) {
      text += `\n\nThe person you're talking with is called ${identity.name}. Use their name now and then, naturally, but not in every reply.`;
    }
    if (withSearch) text += SEARCH_PROMPT;
    if (voice) text += VOICE_PROMPT;
    return text + todayLine((body as { tz?: unknown }).tz);
  };

  // Members: save the message in the background while the model starts working.
  let convId: string | null = null;
  let persisted: Promise<void> = Promise.resolve();
  if (userId) {
    const requested = (body as { conversationId?: unknown }).conversationId;
    convId = typeof requested === "string" && UUID.test(requested) ? requested : randomUUID();
    persisted = persistUserTurn(supabase, userId, convId, lastUserText);
  }

  const primary = geminiModel();
  const fallback = fallbackModel(primary);
  const urlFor = (m: string) => `${GEMINI_API_BASE}/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`;
  const prepMs = performance.now() - t0;
  const contents = turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] }));

  // How KenBot stays fast without throwing away slow-but-working answers:
  //   - The main model is asked first (with web search, if wanted) and is never cancelled just for being slow.
  //   - If it has not started answering after `backupAfterMs`, a backup is asked AT THE SAME TIME:
  //     first the main model without web search (search is usually the slow part), then the backup model.
  //   - Whichever starts answering first wins and the others are cancelled.
  //   - If an attempt fails outright (quota, server error), the next one starts immediately.
  //   - After `giveUpMs` with no answer at all, the person gets a clear "taking longer than usual" message.
  const backupAfterMs = intEnv("GEMINI_BACKUP_AFTER_MS", voice ? TIMING.backupAfterMs.voice : TIMING.backupAfterMs.text);
  const giveUpMs = intEnv("GEMINI_GIVE_UP_MS", TIMING.giveUpMs);
  const startModel = fallback && Date.now() < primaryCooldownUntil ? fallback : primary;
  const stages: { model: string; search: boolean }[] = [{ model: startModel, search: useSearch }];
  if (useSearch) stages.push({ model: startModel, search: false });
  if (fallback && startModel !== fallback) stages.push({ model: fallback, search: false });

  let nextStage = 0;
  const running = new Map<number, AbortController>();
  let won: { res: Response; searchUsed: boolean; model: string; index: number; slowStages: number[] } | null = null;
  let lastError: { status: number; text: string } | null = null;
  let networkError: unknown = null;
  let quotaText: string | null = null; // the main model's quota error, kept to explain things if everything fails
  let cooldownMs = 0;
  const skipModels = new Set<string>(); // models that are out of quota (or don't exist): no point asking again
  let timedOut = false;
  let finished = false;
  let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
  let giveUpTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const finishNow = () => {
    if (finished) return;
    finished = true;
    if (hedgeTimer) clearTimeout(hedgeTimer);
    if (giveUpTimer) clearTimeout(giveUpTimer);
    for (const controller of running.values()) controller.abort(); // cancel whatever lost the race
    running.clear();
    resolveDone();
  };

  const scheduleHedge = () => {
    if (hedgeTimer) clearTimeout(hedgeTimer);
    hedgeTimer = null;
    if (!finished && nextStage < stages.length) {
      hedgeTimer = setTimeout(() => {
        if (!finished) launchNext();
      }, backupAfterMs);
    }
  };

  const launchNext = (): boolean => {
    while (nextStage < stages.length) {
      const index = nextStage++;
      const stage = stages[index];
      if (skipModels.has(stage.model)) continue;
      startStage(index, stage);
      scheduleHedge();
      return true;
    }
    return false;
  };

  const startStage = (index: number, stage: { model: string; search: boolean }) => {
    const controller = new AbortController();
    running.set(index, controller);
    requestGemini({
      url: urlFor(stage.model),
      apiKey,
      system: buildSystem(stage.search),
      contents,
      voice,
      model: stage.model,
      useSearch: stage.search,
      signal: anySignal([req.signal, controller.signal, AbortSignal.timeout(90_000)]),
    }).then(
      async (result) => {
        const slowStages = [...running.keys()].filter((i) => i !== index); // still waiting when this one answered
        running.delete(index);
        if (finished) {
          await result.res.body?.cancel().catch(() => {});
          return;
        }
        if (result.res.ok) {
          won = { res: result.res, searchUsed: result.searchUsed, model: stage.model, index, slowStages };
          finishNow();
          return;
        }
        const text = await result.res.text().catch(() => "");
        if (finished) return;
        if (result.res.status === 429 && fallback && stage.model === primary) {
          quotaText = text;
          const info = parseGoogleError(text);
          console.warn(`[gemini] ${primary} is out of quota (${info.message.slice(0, 160)}). Trying ${fallback}.`);
          cooldownMs = Math.min(Math.max(info.retryAfter ?? 60, 30), info.exhausted ? 600 : 120) * 1000;
          skipModels.add(stage.model);
        } else {
          lastError = { status: result.res.status, text };
          if (result.res.status === 429 || result.res.status === 404) skipModels.add(stage.model);
        }
        // This attempt failed outright: try the next one now instead of waiting for the timer.
        if (!launchNext() && running.size === 0) finishNow();
      },
      (error) => {
        running.delete(index);
        if (finished) return;
        networkError = error;
        if (!launchNext() && running.size === 0) finishNow();
      },
    );
  };

  giveUpTimer = setTimeout(() => {
    timedOut = true;
    finishNow();
  }, giveUpMs);
  req.signal.addEventListener("abort", finishNow, { once: true });
  launchNext();
  await done;

  let upstream: Response;
  let searchUsed = false;
  let model = startModel;
  if (won) {
    const winner = won as { res: Response; searchUsed: boolean; model: string; index: number; slowStages: number[] };
    upstream = winner.res;
    searchUsed = winner.searchUsed;
    model = winner.model;
    // Remember what was slow, so the next messages skip it for a few minutes.
    if (winner.slowStages.some((i) => stages[i]?.search)) searchRejectedUntil = Date.now() + 5 * 60 * 1000;
    if (fallback && winner.model === fallback && winner.slowStages.some((i) => stages[i]?.model === primary && !stages[i]?.search)) {
      primaryCooldownUntil = Date.now() + 5 * 60 * 1000;
    }
    if (quotaText !== null && winner.model === fallback) primaryCooldownUntil = Date.now() + cooldownMs;
  } else {
    await persisted;
    if (req.signal.aborted) return json("network", 502);
    if (quotaText !== null) {
      upstream = new Response(quotaText, { status: 429 }); // report the main model's quota problem: it's the real one
    } else if (lastError) {
      const failure = lastError as { status: number; text: string };
      upstream = new Response(failure.text, { status: failure.status });
    } else if (timedOut) {
      console.error(`Gemini did not start answering within ${giveUpMs} ms (tried: ${stages.map((x) => x.model + (x.search ? "+search" : "")).join(", ")}).`);
      return json("timeout", 504);
    } else {
      console.error("Could not reach Gemini:", networkError);
      return json("network", 502);
    }
  }
  const headersMs = performance.now() - t0;

  if (!upstream.ok || !upstream.body) {
    const errorText = await upstream.text().catch(() => "");
    await persisted;
    if (upstream.status === 429) {
      const info = parseGoogleError(errorText);
      console.error(
        `Gemini 429 (model ${model}): ${info.message.slice(0, 500)}` +
          (info.metric ? ` [quota: ${info.metric}]` : "") +
          (info.retryAfter ? ` [retry after ${info.retryAfter}s]` : "") +
          `\n  -> Your Google AI project has no allowance left for this model. Check https://aistudio.google.com/usage ` +
          `(rate limits tab). Enable billing, wait for the reset, or set GEMINI_MODEL to a model with quota left.`,
      );
      return Response.json(
        { error: info.exhausted ? "quota_exceeded" : "rate_limited", retryAfter: info.retryAfter },
        { status: 429, headers: info.retryAfter ? { "Retry-After": String(info.retryAfter) } : undefined },
      );
    }
    console.error("Gemini error", upstream.status, errorText.slice(0, 500));
    if (upstream.status === 404) return json("model_not_found", 502);
    if (upstream.status === 500 || upstream.status === 503) return json("overloaded", 502);
    if (upstream.status === 400 || upstream.status === 401 || upstream.status === 403) return json("auth", 502);
    return json("upstream", 502);
  }

  if (process.env.NODE_ENV !== "production" || process.env.VOICE_DEBUG === "1") {
    console.log(
      `[chat] voice=${voice} search=${searchUsed} prep=${prepMs.toFixed(0)}ms gemini-headers=${headersMs.toFixed(0)}ms model=${model}`,
    );
  }

  const events = createEventReader(upstream.body);
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let full = "";
      let emitted = false;
      let finishReason = "";
      let grounding: unknown = null;
      let trailer = "";
      try {
        for (;;) {
          const payload = await events.next();
          if (payload === null) break;
          let data: {
            candidates?: {
              finishReason?: string;
              groundingMetadata?: unknown;
              content?: { parts?: { text?: string; thought?: boolean }[] };
            }[];
          };
          try {
            data = JSON.parse(payload);
          } catch {
            continue;
          }
          const candidate = data.candidates?.[0];
          const text = (candidate?.content?.parts ?? [])
            .filter((p) => !p.thought)
            .map((p) => p.text ?? "")
            .join("");
          if (text) {
            full += text;
            emitted = true;
            controller.enqueue(encoder.encode(text));
          }
          if (candidate?.groundingMetadata) grounding = candidate.groundingMetadata;
          if (candidate?.finishReason) finishReason = candidate.finishReason;
        }
        if (!emitted) {
          full = FALLBACK;
          controller.enqueue(encoder.encode(FALLBACK));
        }
        // Web sources and Google's required "Search Suggestions" arrive last, after the text.
        const meta = emitted ? extractGrounding(grounding) : null;
        if (meta) {
          trailer = buildTrailer(meta);
          controller.enqueue(encoder.encode(trailer));
          const queries = (grounding as { webSearchQueries?: unknown[] } | null)?.webSearchQueries;
          console.log(JSON.stringify({ evt: "search", queries: Array.isArray(queries) ? queries.length : 0, sources: meta.sources.length }));
        }
      } catch {
        // The person stopped the reply or the connection dropped.
      } finally {
        if (finishReason === "MAX_TOKENS") console.warn(`Reply reached the output limit (voice=${voice}); consider raising GEMINI_MAX_TOKENS_*.`);
        // Save the reply (even a partial one) before closing, so serverless hosts don't cut the save short.
        await persisted;
        if (userId && convId && full.trim()) await persistReply(supabase, userId, convId, full + trailer);
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
    cancel() {
      events.cancel();
    },
  });

  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no",
    "X-Search": searchUsed ? "on" : "off",
    "X-Model": model,
    "Server-Timing": `prep;dur=${prepMs.toFixed(0)}, gemini;dur=${headersMs.toFixed(0)}`,
  };
  if (convId) headers["X-Conversation-Id"] = convId;
  if (isGuest) headers["X-Guest"] = "1";

  return new Response(stream, { headers });
}
