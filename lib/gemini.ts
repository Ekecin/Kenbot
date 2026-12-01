// Settings shared by the chat route and the health check. Server-side only.

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

export const intEnv = (name: string, fallback: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
};

export const geminiModel = () => process.env.GEMINI_MODEL || "gemini-3.6-flash";

/**
 * How much "thinking" the model does before answering. Less thinking means a faster first word,
 * which matters most in voice. Gemini 3.5/3.6 Flash accept "minimal"; 3.7/3.8 Flash don't, so they
 * use "low". Override with GEMINI_THINKING_VOICE / GEMINI_THINKING_TEXT (use "default" to leave
 * the model's own default). Unknown models are left alone.
 */
export function thinkingLevel(model: string, voice: boolean): string | null {
  const override = voice ? process.env.GEMINI_THINKING_VOICE : process.env.GEMINI_THINKING_TEXT;
  if (override) return override === "default" ? null : override;
  if (/gemini-3\.[56]-flash(?!-lite)/.test(model)) return voice ? "minimal" : "low";
  if (/gemini-3\.[78]-flash(?!-lite)/.test(model)) return "low";
  return null;
}

export function maxTokens(voice: boolean): number {
  const v = Number(voice ? process.env.GEMINI_MAX_TOKENS_VOICE : process.env.GEMINI_MAX_TOKENS_TEXT);
  if (Number.isFinite(v) && v > 0) return Math.floor(v);
  // Thinking tokens count toward the limit, so keep generous headroom to avoid cut-off replies.
  return voice ? 600 : 2048;
}

/** The model to use when the main one has run out of quota. Set GEMINI_FALLBACK_MODEL=off to disable. */
export function fallbackModel(primary: string): string | null {
  const v = (process.env.GEMINI_FALLBACK_MODEL ?? "gemini-flash-lite-latest").trim();
  if (!v || v.toLowerCase() === "off" || v === primary) return null;
  return v;
}

export type GoogleErrorInfo = {
  message: string;
  /** Seconds Google suggests waiting, if it said. */
  retryAfter: number | null;
  /** Which quota ran out, for example GenerateRequestsPerDayPerProjectPerModel-FreeTier. */
  metric: string | null;
  /** A daily limit (or a limit of zero) ran out, so waiting a minute will not help. */
  exhausted: boolean;
};

/** Read the useful parts of a Google API error body. Never throws. */
export function parseGoogleError(text: string): GoogleErrorInfo {
  let message = text.slice(0, 600);
  let retryAfter: number | null = null;
  let metric: string | null = null;
  try {
    const e = (JSON.parse(text) as { error?: { message?: string; details?: Record<string, unknown>[] } }).error;
    if (e?.message) message = e.message;
    for (const d of e?.details ?? []) {
      const type = String(d["@type"] ?? "");
      if (type.endsWith("RetryInfo") && typeof d.retryDelay === "string") {
        const m = /([\d.]+)s/.exec(d.retryDelay);
        if (m) retryAfter = Math.ceil(Number(m[1]));
      }
      if (type.endsWith("QuotaFailure")) {
        const v = (d.violations as { quotaId?: string; quotaMetric?: string }[] | undefined)?.[0];
        metric = v?.quotaId ?? v?.quotaMetric ?? metric;
      }
    }
  } catch {
    // not JSON
  }
  const haystack = `${message} ${metric ?? ""}`;
  return {
    message,
    retryAfter,
    metric,
    exhausted: /perday|per day|daily|limit:\s*0\b/i.test(haystack),
  };
}
