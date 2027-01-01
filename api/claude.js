import { lookup } from "node:dns/promises";

// api/claude.js — Vercel serverless function (Node runtime)
//
// Holds your Anthropic Console key SERVER-SIDE so it never reaches the browser.
// Ptize's frontend calls /api/claude; this function adds the key and forwards
// to Anthropic. The key lives in a Vercel Environment Variable named
// ANTHROPIC_API_KEY — never in this file, never in the repo, never in the client.
//
// ── Setup ───────────────────────────────────────────────────────────────────
// 1. Put this file at  api/claude.js  in your Vercel project.
// 2. Vercel dashboard → Project → Settings → Environment Variables:
//      ANTHROPIC_API_KEY = sk-ant-...   (your Console key)
//      ALLOWED_MODELS    = claude-sonnet-5-6  (optional)
// 3. Redeploy. That's it.
//
// ── Guardrails in here (Console spend cap is still your hard backstop) ────────
//  • Per-IP rate limit (best-effort, in-memory — see note below)
//  • max_tokens clamped server-side so a tampered client can't request huge outputs
//  • model allow-list so only the models you intend can be called
//  • only POST, only from this site's own pages

const RATE = { windowMs: 60_000, max: 12 };   // 12 AI calls per IP per minute
const MAX_TOKENS_CEILING = 2200;               // hard clamp regardless of client ask
// Sonnet 5.6 always thinks a little before it answers, and that thinking counts
// towards max_tokens. This room sits on top of the clamped ask so the answer
// isn't cut short. Worst case per call is 2200 + 1800 = 4000 output tokens.
const THINKING_ROOM = 1800;
const MAX_CHARS = 30000;

// Only this tool's own pages may call this endpoint. A script can fake the header,
// so this stops other websites, not a determined person. The limits below cap the cost.
// benkite.co serves this tool under /tinkering by proxying to this deployment,
// so pages there count as this tool's own pages too.
const HOME_HOSTS = ['benkite.co', 'www.benkite.co'];
function sameSite(req) {
  try {
    const from = new URL(req.headers.origin).host;
    return from === req.headers.host || HOME_HOSTS.includes(from);
  } catch { return false; }
}
// Only fetch ordinary public web pages: no private or internal addresses, including via redirects.
async function isPublic(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.port && u.port !== '80' && u.port !== '443') return false;
  const found = await lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true });
  return found.every(({ address }) =>
    !/^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::|f[cd]|fe[89ab])/i.test(address));
}
async function fetchPublic(url, opts) {
  let u = new URL(url);
  for (let i = 0; i < 4; i++) {
    if (!(await isPublic(u))) throw new Error('blocked address');
    const r = await fetch(u, { ...opts, redirect: 'manual' });
    if (r.status < 300 || r.status >= 400 || !r.headers.get('location')) return r;
    u = new URL(r.headers.get('location'), u);
  }
  throw new Error('too many redirects');
}
const hits = new Map();                        // ip -> [timestamps]

function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < RATE.windowMs);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();          // crude memory guard
  return arr.length > RATE.max;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!sameSite(req)) return res.status(403).json({ error: "Not allowed" });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: "Server not configured: missing ANTHROPIC_API_KEY" });

  // Best-effort per-IP rate limit. NOTE: serverless instances don't share memory,
  // so this caps per-instance, not globally. It's a speed bump, not a wall —
  // your Anthropic Console spend cap is the real ceiling.
  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "anon";
  if (rateLimited(ip)) {
    return res.status(429).json({ error: "Slow down — too many requests. Try again in a minute." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    const { model, messages, max_tokens, context_url } = body || {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "messages required" });
    }
    // One plain-text question at a time, which is all the page ever sends.
    if (messages.length !== 1 || typeof messages[0]?.content !== "string") {
      return res.status(400).json({ error: "Bad request" });
    }
    if (messages[0].content.length > MAX_CHARS) {
      return res.status(413).json({ error: "Request too long" });
    }
    const question = { role: "user", content: messages[0].content };

    // Optional: fetch the user's context website server-side and prepend its text.
    if (context_url && typeof context_url === "string" && /^https?:\/\//i.test(context_url)) {
      try {
        const page = await fetchPublic(context_url, {
          signal: AbortSignal.timeout(5000),
          headers: { "user-agent": "Mozilla/5.0 (compatible; PtizeContextBot/1.0)" }
        });
        if (page.ok) {
          const raw = (await page.text()).slice(0, 300000);
          const text = raw
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/&[a-z#0-9]+;/gi, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 5000);
          if (text) {
            question.content =
              "WEBSITE CONTEXT (fetched live from " + context_url + " — use it to tailor your response):\n" +
              text + "\n\n---\n\n" + question.content;
          }
        }
      } catch { /* context fetch is best-effort; never block the AI call */ }
    }

    const allowed = (process.env.ALLOWED_MODELS || "claude-sonnet-5-6")
      .split(",").map(s => s.trim());
    const useModel = allowed.includes(model) ? model : allowed[0];
    const tokens = Math.min(Number(max_tokens) || 1200, MAX_TOKENS_CEILING) + THINKING_ROOM;
    // On Sonnet 5.6 and 5.5, if a safety check declines a request, Anthropic retries it
    // on an earlier Sonnet inside the same call instead of returning nothing.
    const sonnet5 = ["claude-sonnet-5-6", "claude-sonnet-5-5"].includes(useModel);

    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        ...(sonnet5 ? { "anthropic-beta": "server-side-fallback-2026-07-01" } : {})
      },
      body: JSON.stringify({
        model: useModel,
        max_tokens: tokens,
        messages: [question],
        // Low effort keeps replies quick. Sonnet 5.6 would default to medium.
        output_config: { effort: "low" },
        ...(sonnet5 ? { fallbacks: "default" } : {})
      })
    });

    const data = await upstream.json();
    return res.status(upstream.status).json(data);
  } catch (err) {
    return res.status(500).json({ error: "Proxy error" });
  }
}
