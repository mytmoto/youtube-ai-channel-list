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
  return new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
}
