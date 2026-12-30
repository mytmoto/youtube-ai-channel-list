// RealTube report relay (Cloudflare Worker).
// The app POSTs {type, channelId, name, videoId, device} to /report. type is "report" (AI) or "notai" (false positive). The Worker files or updates
// one GitHub issue per channel in the list repo, so app users never need a GitHub account.
// Secrets (set with `wrangler secret put`): GITHUB_TOKEN (fine-grained token: Issues read/write on the list repo only)
// Vars (wrangler.toml): REPO = "owner/youtube-ai-channel-list"
// KV binding: LIMITS (rate limiting + duplicate suppression)

const ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const VID_RE = /^[A-Za-z0-9_-]{11}$/;
const PER_DEVICE_PER_DAY = 20;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/score") return score(req, env, url);
    if (req.method === "GET" && url.pathname === "/probable.txt") return probableList(env);
    if (req.method !== "POST" || url.pathname !== "/report") return json({ error: "not found" }, 404);

    let b;
    try { b = await req.json(); } catch { return json({ error: "bad json" }, 400); }
    const channelId = String(b.channelId || "");
    const videoId = String(b.videoId || "");
    const name = String(b.name || "").replace(/[\r\n#<>`@]/g, " ").trim().slice(0, 100);
    const device = String(b.device || "").slice(0, 64);
    const notAi = b.type === "notai";
    if (!ID_RE.test(channelId) || !VID_RE.test(videoId) || device.length < 8) return json({ error: "invalid" }, 400);

    // per-device daily limit (device ID is hashed; nothing identifying is stored)
    const dev = await sha256(device + "|" + (req.headers.get("cf-connecting-ip") || ""));
    const day = new Date().toISOString().slice(0, 10);
    const rlKey = `rl:${day}:${dev}`;
    const used = parseInt((await env.LIMITS.get(rlKey)) || "0", 10);
    if (used >= PER_DEVICE_PER_DAY) return json({ ok: false, error: "daily limit" }, 429);
    await env.LIMITS.put(rlKey, String(used + 1), { expirationTtl: 86400 });

    // one report per device per channel
    const dupKey = `dup:${notAi ? "n" : "r"}:${channelId}:${dev}`;
    if (await env.LIMITS.get(dupKey)) return json({ ok: true, duplicate: true });
    await env.LIMITS.put(dupKey, "1", { expirationTtl: 60 * 60 * 24 * 365 });

    // existing issue for this channel?
    const q = encodeURIComponent(`repo:${env.REPO} is:issue in:title ${channelId} ${notAi ? "label:not-ai" : "-label:not-ai"}`);
    const found = await gh(env, `/search/issues?q=${q}&per_page=1`);
    const issue = found.items && found.items[0];
    const video = `https://www.youtube.com/watch?v=${videoId}`;

    if (issue) {
      if (issue.state === "closed") return json({ ok: true, status: issue.labels.some(l => l.name === "approved") ? "already listed" : "previously reviewed" });
      await gh(env, `/repos/${env.REPO}/issues/${issue.number}/comments`, "POST",
        { body: notAi ? `Another report from the app: this channel is NOT AI. Example video: ${video}` : `Another report from the app. Example video: ${video}` });
      return json({ ok: true, issue: issue.number, status: "added to existing report" });
    }

    const created = await gh(env, `/repos/${env.REPO}/issues`, "POST", {
      title: `${notAi ? "Not AI" : "AI channel"}: ${name || channelId} (${channelId})`,
      labels: [notAi ? "not-ai" : "report"],
      body: [
        `Channel name: ${name}`,
        `Channel: https://www.youtube.com/channel/${channelId}`,
        `Example video: ${video}`,
        ``,
        notAi ? `A RealTube user says this channel is NOT AI (it was hidden or tagged for them). Reply /approve to always show it, or /reject.`
              : `Reported anonymously from RealTube. Reply /approve or /reject after checking the video.`,
      ].join("\n"),
    });
    return json({ ok: true, issue: created.number, status: "reported" });
  },
};

async function gh(env, path, method = "GET", body) {
  const r = await fetch("https://api.github.com" + path, {
    method,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "user-agent": "ai-channel-list-relay",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  return r.json();
}

async function sha256(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function json(o, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };

// ---------------------------------------------------------------------------------------------
// AI channel scoring. Apps that opted in send channel IDs they meet that are on no list.
// The Worker reads the channel's public RSS feed (creation date, last 15 uploads), asks Workers AI
// whether it looks like an AI content farm, and caches the verdict for everyone (30 days).
// Channels scoring >= PROBABLE_AT are published at /probable.txt, which every RealTube downloads.
// Needs a Workers AI binding named AI. Free plan: 10,000 neurons/day; DAILY_CAP keeps us inside it.
// ---------------------------------------------------------------------------------------------
const DAILY_CAP = 200;           // AI scorings per day (all users together)
const PER_DEVICE_SCORES = 150;   // requests per device per day
const PROBABLE_AT = 80;
const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const SC = "sc2:";              // cache key prefix (bump to re-score everything)

async function score(req, env, url) {
  let channelId, device;
  if (req.method === "POST") {
    let b;
    try { b = await req.json(); } catch { return json({ error: "bad json" }, 400); }
    channelId = String(b.channelId || ""); device = String(b.device || "").slice(0, 64);
  } else {
    channelId = String(url.searchParams.get("id") || ""); device = "web";
  }
  if (!ID_RE.test(channelId)) return json({ error: "invalid" }, 400);

  const cached = await env.LIMITS.get(`${SC}${channelId}`, "json");
  if (cached) return json({ ...cached, cached: true });

  const ip = req.headers.get("cf-connecting-ip") || "";
  const dev = await sha256(device + "|" + ip);
  const day = new Date().toISOString().slice(0, 10);
  if (!(await bump(env, `srl:${day}:${dev}`, PER_DEVICE_SCORES))) return json({ ok: false, error: "daily limit" }, 429);
  if (!(await bump(env, `scap:${day}`, DAILY_CAP))) return json({ ok: false, error: "busy, try tomorrow" }, 429);

  const feed = await channelFeed(channelId);
  if (!feed) return json({ ok: false, error: "feed unavailable" }, 502);

  let ai = { score: 0, reason: "not scored" };
  try { ai = await askModel(env, feed); } catch (e) { return json({ ok: false, error: "model error: " + String(e.message || e).slice(0, 80) }, 502); }
  const result = { ok: true, channelId, name: feed.name, score: ai.score, reason: ai.reason,
    ageDays: feed.ageDays, perDay: feed.perDay, scoredAt: day };
  await env.LIMITS.put(`${SC}${channelId}`, JSON.stringify(result), { expirationTtl: 60 * 60 * 24 * 30 });
  if (ai.score >= PROBABLE_AT) {
    await env.LIMITS.put(`p:${channelId}`, `${ai.score} ${feed.name}`.slice(0, 120), { expirationTtl: 60 * 60 * 24 * 90 });
    await env.LIMITS.delete("probable_txt");
  }
  return json(result);
}

async function bump(env, key, max) {
  const n = parseInt((await env.LIMITS.get(key)) || "0", 10);
  if (n >= max) return false;
  await env.LIMITS.put(key, String(n + 1), { expirationTtl: 86400 });
  return true;
}

function xmlText(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
}

async function channelFeed(channelId) {
  const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, {
    headers: { "user-agent": "Mozilla/5.0 (RealTube channel check)", "accept-language": "en-US" },
  });
  if (!r.ok) return null;
  const x = await r.text();
  const head = x.split("<entry>")[0];
  const name = xmlText((head.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
  const created = (head.match(/<published>([^<]+)<\/published>/) || [])[1];
  const entries = x.split("<entry>").slice(1).map(e => ({
    title: xmlText((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ""),
    published: (e.match(/<published>([^<]+)<\/published>/) || [])[1],
    desc: xmlText((e.match(/<media:description>([\s\S]*?)<\/media:description>/) || [])[1] || "").slice(0, 160),
  }));
  const now = Date.now();
  const ageDays = created ? Math.round((now - Date.parse(created)) / 86400000) : null;
  const times = entries.map(e => Date.parse(e.published)).filter(t => t > 0).sort((a, b) => b - a);
  let perDay = null;
  if (times.length >= 5) {
    const spanDays = Math.max((times[0] - times[times.length - 1]) / 86400000, 0.25);
    perDay = Math.round(((times.length - 1) / spanDays) * 10) / 10;
  }
  return { name, created, ageDays, perDay, entries };
}

async function askModel(env, feed) {
  const lines = feed.entries.slice(0, 15).map((e, i) =>
    `${i + 1}. ${e.title}${e.desc ? " — " + e.desc.replace(/\s+/g, " ") : ""}`).join("\n");
  const facts = `Channel: ${feed.name}\nCreated: ${feed.created || "unknown"} (${feed.ageDays ?? "?"} days ago)\n` +
    `Upload rate: ${feed.perDay ?? "unknown"} videos per day (last 15 uploads)\nRecent videos:\n${lines}`;
  const r = await env.AI.run(MODEL, {
    messages: [
      { role: "system", content:
        "You judge whether a YouTube channel is an AI content farm: videos mostly made with generative AI " +
        "(AI images/video, AI voice-over, AI-written scripts), mass-produced with templates and little human work. " +
        "Strong signs: very new channel with many uploads, several uploads a day, formulaic or clickbait titles, " +
        "'what if' / fake history / fake animal or baby / Bible-story / AI music or AI cover channels, descriptions " +
        "naming AI tools. Normal human creators, news outlets, music labels and established channels are NOT AI farms. " +
        "Be conservative: only give 80+ when you are quite sure. Answer with JSON only: " +
        "{\"score\": <0-100>, \"reason\": \"<at most 20 words>\"}." },
      { role: "user", content: facts },
    ],
    response_format: { type: "json_schema", json_schema: { type: "object",
      properties: { score: { type: "integer", minimum: 0, maximum: 100 }, reason: { type: "string" } },
      required: ["score", "reason"] } },
    max_tokens: 300,
  });
  let out = r && r.response;
  let raw = typeof out === "string" ? out : JSON.stringify(out || {});
  if (typeof out === "string") { try { out = JSON.parse(out); } catch { out = null; } }
  let score = out && out.score !== undefined ? parseInt(out.score, 10) : parseInt((raw.match(/"score"\s*:\s*(\d+)/) || [])[1], 10);
  if (isNaN(score)) throw new Error("unreadable model answer");
  score = Math.max(0, Math.min(100, score));
  const reason = (out && out.reason) || (raw.match(/"reason"\s*:\s*"([^"]*)/) || [])[1] || "";
  return { score, reason: String(reason).slice(0, 160) };
}

async function probableList(env) {
  let txt = await env.LIMITS.get("probable_txt");
  if (!txt) {
    const rows = [];
    let cursor;
    do {
      const page = await env.LIMITS.list({ prefix: "p:", cursor });
      for (const k of page.keys) rows.push(k.name.slice(2));
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor && rows.length < 50000);
    txt = "# Channels RealTube's AI checker scored as probably AI (score >= " + PROBABLE_AT + "). One channel ID per line.\n" + rows.join("\n") + "\n";
    await env.LIMITS.put("probable_txt", txt, { expirationTtl: 600 });
  }
  return new Response(txt, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "max-age=600", ...CORS } });
}
