// Persona B's model: an LLM proposes a σ shift (in vol points) from spot, the
// surface σ, open interest and scheduled news. It uses the copilot's own
// config (COPILOT_PROVIDER=openrouter, COPILOT_MODEL, OPENROUTER_API_KEY) over
// OpenRouter's OpenAI-compatible endpoint. The answer is only ever a number
// that mm.mjs clamps to ±5 vol points; anything unparseable is ignored and the
// deterministic fallback stays in charge.

const OPENROUTER = "https://openrouter.ai/api/v1/chat/completions";

// Same 2026 dates as frontend/lib/copilot/macro.ts.
const FOMC = ["2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17", "2026-07-29", "2026-09-17", "2026-10-28", "2026-12-09"];
const CPI = ["2026-01-13", "2026-02-11", "2026-03-11", "2026-04-10", "2026-05-12", "2026-06-10", "2026-07-14", "2026-08-12", "2026-09-11", "2026-10-14", "2026-11-10", "2026-12-10"];

/** Scheduled events between now and expiry (unix seconds). */
export function eventsUntil(expiry, now = Date.now() / 1000) {
  const iso = (s) => new Date(s * 1000).toISOString().slice(0, 10);
  const from = iso(now), to = iso(expiry);
  return [...FOMC.map((d) => `${d} FOMC rate decision`), ...CPI.map((d) => `${d} US CPI release`)]
    .filter((e) => e.slice(0, 10) >= from && e.slice(0, 10) <= to).sort();
}

export function buildPrompt({ spot, strike, sigma, days, expiry, now = Date.now() / 1000, openInterest, marketOpenInterest = 0, events = [], news = [] }) {
  const iso = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  return [
    "You are the volatility view of an ETH options market maker. The base σ comes from a surface fitted to Deribit marks.",
    "Decide how many vol points to add to (or subtract from) that σ for this one option. Stay within -5 and +5.",
    `Today is ${iso(now)}. The option expires ${iso(expiry)} (${days.toFixed(1)} days). Spot $${spot.toFixed(2)}, strike $${strike}, surface σ ${(sigma * 100).toFixed(1)}%.`,
    `Market-wide open interest at this strike (all LPs, from the Smile subgraph or RfqVault events): ${marketOpenInterest} calls. Ours: ${openInterest} short.`,
    `Scheduled events before expiry: ${events.length ? events.join("; ") : "none"}.`,
    `Headlines: ${news.length ? news.join(" | ") : "none"}.`,
    'Reply with JSON only: {"volPoints": <number>, "reason": "<one sentence>"}',
  ].join("\n");
}

/** {volPoints, reason} -> {shift (σ fraction), reason}, or null if unusable. */
export function parseAnswer(text) {
  const m = String(text ?? "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const v = Number(j.volPoints);
    if (!Number.isFinite(v)) return null;
    return { shift: v / 100, reason: String(j.reason ?? "").slice(0, 300) };
  } catch {
    return null;
  }
}

/** The copilot's OpenRouter config from env, or null when no key is set. */
export function modelConfigFromEnv(env = process.env) {
  if ((env.COPILOT_PROVIDER ?? "openrouter") !== "openrouter" || !env.OPENROUTER_API_KEY) return null;
  return { apiKey: env.OPENROUTER_API_KEY, model: env.COPILOT_MODEL || "openrouter/auto" };
}

/**
 * A cached adjuster. `refresh(ctx)` asks the model at most once per
 * `refreshSec` per strike and never throws; `get(strike)` returns the last
 * usable answer or undefined (mm.mjs then uses the fallback).
 */
export function createModelAdjuster({ apiKey, model, refreshSec = 60, timeoutMs = 15000, fetchFn = fetch, news = [] }) {
  const cache = new Map(); // strike -> { at, shift, reason }
  async function ask(prompt) {
    const r = await fetchFn(OPENROUTER, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.2 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`model HTTP ${r.status}`);
    const j = await r.json();
    return { text: j.choices?.[0]?.message?.content, used: j.model ?? model };
  }
  return {
    model,
    get: (strike) => cache.get(strike),
    async refresh(ctx, now = Date.now() / 1000) {
      const prev = cache.get(ctx.strike);
      // Re-ask early when market open interest at the strike moved: the model's view depends on it.
      if (prev && now - prev.at < refreshSec && prev.oi === (ctx.marketOpenInterest ?? 0)) return { cached: true, ...prev };
      const prompt = buildPrompt({ ...ctx, now, news, events: eventsUntil(ctx.expiry, now) });
      try {
        const { text, used } = await ask(prompt);
        const a = parseAnswer(text);
        if (!a) return { error: `unparseable model answer: ${String(text).slice(0, 120)}` };
        const rec = { at: now, model: used, oi: ctx.marketOpenInterest ?? 0, ...a };
        cache.set(ctx.strike, rec);
        return rec;
      } catch (e) {
        return { error: e.message };
      }
    },
  };
}
