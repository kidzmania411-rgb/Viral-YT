// Viral Growth AI - Worker (phase 1)
// Bindings: KV "TOKENS", AI "AI". Secrets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
// ENC_KEY (base64, 32 bytes), ADMIN_KEY, APP_URL. Optional var: AI_MODEL.
const YT = "https://www.googleapis.com/youtube/v3";
const SCOPES = ["https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/yt-analytics.readonly"].join(" ");

const cors = (env) => ({
  "Access-Control-Allow-Origin": env.APP_URL,
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
});
const json = (env, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...cors(env) } });

async function key(env) {
  const raw = Uint8Array.from(atob(env.ENC_KEY), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encrypt(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const buf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(env), new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(buf)));
}
async function decrypt(env, b64) {
  const all = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const buf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, await key(env), all.slice(12));
  return new TextDecoder().decode(buf);
}

async function accessToken(env) {
  const enc = await env.TOKENS.get("refresh");
  if (!enc) throw new HttpError(401, "YouTube is not connected. Connect it in Settings.");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: await decrypt(env, enc), grant_type: "refresh_token",
    }),
  });
  const d = await r.json();
  if (!r.ok) throw new HttpError(401, "Google rejected the saved login. Reconnect YouTube.");
  return d.access_token;
}
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }

async function yt(env, path, opts = {}) {
  const r = await fetch(YT + path, {
    ...opts,
    headers: { Authorization: "Bearer " + (await accessToken(env)), "Content-Type": "application/json" },
  });
  const d = await r.json();
  if (!r.ok) {
    const reason = d?.error?.errors?.[0]?.reason;
    if (reason === "quotaExceeded") throw new HttpError(429, "YouTube daily quota used up. Try again after midnight Pacific Time.");
    throw new HttpError(r.status, d?.error?.message || "YouTube API error");
  }
  return d;
}

async function getChannel(env) {
  const d = await yt(env, "/channels?part=snippet,statistics,brandingSettings,contentDetails,status&mine=true");
  if (!d.items?.length) throw new HttpError(404, "No channel found for this Google account.");
  return d.items[0];
}
async function getVideos(env, max = 50) {
  const ch = await getChannel(env);
  const pl = ch.contentDetails.relatedPlaylists.uploads;
  const items = await yt(env, `/playlistItems?part=contentDetails&maxResults=${max}&playlistId=${pl}`);
  const ids = items.items.map((i) => i.contentDetails.videoId).join(",");
  if (!ids) return [];
  const v = await yt(env, `/videos?part=snippet,statistics,contentDetails,status&id=${ids}`);
  return v.items;
}

async function ask(env, system, user, max = 900) {
  const model = env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct";
  try {
    const out = await env.AI.run(model, {
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: max,
    });
    return out.response || out.result?.response || JSON.stringify(out);
  } catch (e) {
    const m = String(e.message || e);
    if (/limit|quota|429/i.test(m)) throw new HttpError(429, "Workers AI free allowance reached. Try later.");
    throw new HttpError(502, "AI model unavailable: " + m + ". Check AI_MODEL.");
  }
}


// ---------- Autopilot (cron) ----------
const kget = async (env, k, d) => JSON.parse((await env.TOKENS.get(k)) || "null") ?? d;
const kput = (env, k, v) => env.TOKENS.put(k, JSON.stringify(v));
const pj = (t) => { const m = String(t).match(/[\[{][\s\S]*[\]}]/); try { return m ? JSON.parse(m[0]) : null; } catch { return null; } };
async function notify(env, msg) { if (env.NTFY_TOPIC) await fetch("https://ntfy.sh/" + env.NTFY_TOPIC, { method: "POST", body: msg }).catch(() => {}); }
async function research(env, niche, days = 30) {
  const q = new URLSearchParams({ part: "snippet", type: "video", order: "viewCount", maxResults: "10", q: niche, publishedAfter: new Date(Date.now() - days * 864e5).toISOString() });
  const ids = (await yt(env, "/search?" + q)).items.map((i) => i.id.videoId).join(",");
  if (!ids) return [];
  return (await yt(env, `/videos?part=snippet,statistics&id=${ids}`)).items.map((v) => ({ title: v.snippet.title, views: +v.statistics.viewCount, tags: (v.snippet.tags || []).slice(0, 6) }));
}
async function genMeta(env, topic, niche, viral) {
  const out = await ask(env, 'JSON only: {"title":"","description":"","tags":[],"hashtags":[]}. Title max 100 chars, accurate to the video, not misleading. Description 200+ chars with keywords naturally used. 8-15 tags.',
    JSON.stringify({ videoTopic: topic, niche, relatedViral: viral.slice(0, 8) }), 900);
  const m = pj(out); if (!m?.title) throw new Error("AI did not return valid metadata."); return m;
}
async function runSlot(env, cfg, slot) {
  const niche = cfg.niche || ((await getChannel(env)).brandingSettings.channel?.keywords || "").replace(/"/g, "").split(" ").slice(0, 4).join(" ");
  const viral = await research(env, niche);
  if (slot.mode === "upload") {
    if (!env.QUEUE) throw new Error("R2 queue not set up; upload mode unavailable.");
    const obj = await env.QUEUE.get(slot.key); if (!obj) throw new Error("Video file missing from the queue.");
    const meta = await genMeta(env, slot.topic, niche, viral), tok = await accessToken(env);
    const st = { privacyStatus: slot.privacy, selfDeclaredMadeForKids: !!slot.madeForKids, ...(slot.synthetic ? { containsSyntheticMedia: true } : {}) };
    const init = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", { method: "POST",
      headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json", "X-Upload-Content-Length": String(obj.size) },
      body: JSON.stringify({ snippet: { title: meta.title.slice(0, 100), description: (meta.description + "\n\n" + (meta.hashtags || []).slice(0, 3).join(" ")).slice(0, 5000), tags: meta.tags, categoryId: slot.categoryId || "22" }, status: st }) });
    if (!init.ok) throw new Error("YouTube refused the upload start: " + ((await init.json().catch(() => ({}))).error?.message || init.status));
    const up = await fetch(init.headers.get("Location"), { method: "PUT", headers: { Authorization: "Bearer " + tok, "Content-Length": String(obj.size), "Content-Type": obj.httpMetadata?.contentType || "video/*" }, body: obj.body });
    const d = await up.json().catch(() => ({})); if (!up.ok || !d.id) throw new Error("Upload not confirmed by YouTube (" + up.status + ").");
    await env.QUEUE.delete(slot.key); await notify(env, `Uploaded: ${meta.title}`); return { videoId: d.id, title: meta.title };
  }
  const ideas = pj(await ask(env, 'JSON array only, 3 items: [{"concept":"","why":"","audience":"","duration":"","format":"","hook":""}]. Original ideas inspired by the evidence, never copies.', JSON.stringify({ niche, viral }), 1200));
  if (!ideas?.[0]) throw new Error("AI returned no ideas.");
  const plan = pj(await ask(env, 'JSON only: {"script":"","scenes":[{"n":1,"seconds":10,"visual":"","characters":"","environment":"","camera":"","action":"","narration":"","sfx":"","transition":"","prompt":""}],"metadata":{"title":"","altTitles":[],"description":"","hashtags":[],"tags":[],"thumbnail":"","pinnedComment":"","category":"","audience":""}}. Exactly 6 scenes of 10 seconds, consistent characters and style.', JSON.stringify({ idea: ideas[0] }), 3500));
  if (!plan?.scenes) throw new Error("AI returned an invalid plan.");
  await kput(env, "prep:" + slot.id, { at: Date.now(), plan }); await notify(env, "Your next video plan is ready: open Viral Growth AI → Autopilot, then generate the clips."); return { prepared: plan.metadata?.title || ideas[0].concept };
}
async function runDue(env, forceId) {
  const cfg = await kget(env, "ap", { enabled: false, slots: [], log: [] });
  if (!cfg.enabled && !forceId) return;
  const now = Date.now(), done = cfg.log.filter((l) => l.ok && l.videoId && now - l.ts < 864e5).length;
  const slot = cfg.slots.find((x) => (forceId ? x.id === forceId : x.status === "scheduled" && Date.parse(x.when) <= now));
  if (!slot || (!forceId && done >= (cfg.maxPerDay || 1) && slot.mode === "upload")) return;
  if (!forceId && now - Date.parse(slot.when) > 864e5) { slot.status = "missed"; await kput(env, "ap", cfg); return; }
  slot.status = "running"; await kput(env, "ap", cfg);
  let entry;
  try { entry = { ok: true, ...(await runSlot(env, cfg, slot)) }; slot.status = "done"; }
  catch (e) { entry = { ok: false, error: e.message }; slot.status = "failed"; slot.error = e.message; await notify(env, "Autopilot failed: " + e.message); }
  cfg.log.unshift({ ts: Date.now(), slot: slot.id, mode: slot.mode, ...entry }); cfg.log = cfg.log.slice(0, 30); await kput(env, "ap", cfg);
}

export default {
  async scheduled(e, env, ctx) { ctx.waitUntil(runDue(env)); },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(env) });
    try {
      if (url.pathname === "/auth/login") {
        if (url.searchParams.get("k") !== env.ADMIN_KEY) throw new HttpError(403, "Bad admin key");
        const p = new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID, redirect_uri: url.origin + "/auth/callback",
          response_type: "code", scope: SCOPES, access_type: "offline", prompt: "consent",
        });
        return Response.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + p, 302);
      }
      if (url.pathname === "/auth/callback") {
        const r = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          body: new URLSearchParams({
            code: url.searchParams.get("code") || "", client_id: env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: url.origin + "/auth/callback",
            grant_type: "authorization_code",
          }),
        });
        const d = await r.json();
        if (!d.refresh_token) throw new HttpError(400, "No refresh token returned. Remove app access in your Google account and retry.");
        await env.TOKENS.put("refresh", await encrypt(env, d.refresh_token));
        return Response.redirect(env.APP_URL, 302);
      }

      if (!url.pathname.startsWith("/api/")) return json(env, { ok: true });
      if (req.headers.get("X-Admin-Key") !== env.ADMIN_KEY) throw new HttpError(403, "Wrong admin key.");

      if (url.pathname === "/api/status") return json(env, { connected: !!(await env.TOKENS.get("refresh")) });
      if (url.pathname === "/api/disconnect") { await env.TOKENS.delete("refresh"); return json(env, { ok: true }); }
      if (url.pathname === "/api/channel") return json(env, await getChannel(env));
      if (url.pathname === "/api/videos") return json(env, await getVideos(env));

      if (url.pathname === "/api/video/update" && req.method === "POST") {
        const b = await req.json();
        if (b.approved !== true) throw new HttpError(400, "Changes need your approval.");
        const cur = (await yt(env, `/videos?part=snippet,status&id=${encodeURIComponent(b.id)}`)).items?.[0];
        if (!cur) throw new HttpError(404, "Video not found.");
        const sn = cur.snippet;
        const snippet = {
          title: String(b.title ?? sn.title).slice(0, 100),
          description: String(b.description ?? sn.description).slice(0, 5000),
          tags: b.tags ?? sn.tags ?? [], categoryId: sn.categoryId,
        };
        const status = { privacyStatus: b.privacyStatus || cur.status.privacyStatus, selfDeclaredMadeForKids: typeof b.madeForKids === "boolean" ? b.madeForKids : cur.status.selfDeclaredMadeForKids };
        const d = await yt(env, "/videos?part=snippet,status", { method: "PUT", body: JSON.stringify({ id: b.id, snippet, status }) });
        return json(env, { ok: true, title: d.snippet.title });
      }

      if (url.pathname === "/api/coach" && req.method === "POST") {
        const { question } = await req.json();
        const ch = await getChannel(env);
        const vids = await getVideos(env, 15);
        const ctx = {
          channel: ch.snippet.title, subs: ch.statistics.subscriberCount, views: ch.statistics.viewCount,
          videoCount: ch.statistics.videoCount,
          recent: vids.map((v) => ({ title: v.snippet.title, published: v.snippet.publishedAt,
            views: v.statistics.viewCount, likes: v.statistics.likeCount, comments: v.statistics.commentCount })),
        };
        const sys = "You are a YouTube growth coach. Use ONLY the channel data given. If data is missing, say so. " +
          "Never promise virality or monetization. Give concrete, prioritized steps.";
        const answer = await ask(env, sys, `Channel data: ${JSON.stringify(ctx)}\n\nQuestion: ${String(question).slice(0, 1000)}`);
        return json(env, { answer });
      }

      if (url.pathname === "/api/video/improve" && req.method === "POST") {
        const { id } = await req.json();
        const v = (await yt(env, `/videos?part=snippet,statistics&id=${encodeURIComponent(id)}`)).items?.[0];
        if (!v) throw new HttpError(404, "Video not found.");
        const out = await ask(env,
          'Reply with JSON only: {"title":"","description":"","tags":[],"reasons":""}. Honest, non-clickbait, accurate to the video.',
          `Improve metadata. Current: ${JSON.stringify({ title: v.snippet.title, description: v.snippet.description.slice(0, 800), tags: v.snippet.tags, views: v.statistics.viewCount })}`);
        const m = out.match(/\{[\s\S]*\}/);
        return json(env, { suggestion: m ? JSON.parse(m[0]) : null, raw: m ? undefined : out });
      }

      const need = (b) => { if (b.approved !== true) throw new HttpError(400, "This action needs your approval."); };
      const P = (o) => new URLSearchParams(o).toString();
      const getJ = async (u) => { const r = await fetch(u, { headers: { Authorization: "Bearer " + (await accessToken(env)) } }); const d = await r.json(); if (!r.ok) throw new HttpError(r.status, d?.error?.message || "Google API error (Analytics access may be missing; reconnect)"); return d; };
      const parseJ = (t) => { const m = t.match(/[\[{][\s\S]*[\]}]/); try { return m ? JSON.parse(m[0]) : null; } catch { return null; } };
      const stats = async (ids) => ids.length ? (await yt(env, `/videos?part=snippet,statistics,contentDetails&id=${ids.join(",")}`)).items : [];
      const subsOf = async (ids) => { const o = {}; if (ids.length) (await yt(env, `/channels?part=statistics&id=${[...new Set(ids)].join(",")}`)).items.forEach((c) => (o[c.id] = c.statistics.hiddenSubscriberCount ? null : +c.statistics.subscriberCount)); return o; };

      if (url.pathname === "/api/channel/update" && req.method === "POST") {
        const b = await req.json(); need(b);
        const ch = await getChannel(env);
        const channel = { ...(ch.brandingSettings.channel || {}), description: b.description, keywords: b.keywords, country: b.country || undefined };
        await yt(env, "/channels?part=brandingSettings", { method: "PUT", body: JSON.stringify({ id: ch.id, brandingSettings: { channel, image: ch.brandingSettings.image } }) });
        return json(env, { ok: true });
      }
      if (url.pathname === "/api/analytics") {
        const q = url.searchParams, base = { ids: "channel==MINE", startDate: q.get("start"), endDate: q.get("end") };
        const A = (o) => getJ("https://youtubeanalytics.googleapis.com/v2/reports?" + P({ ...base, ...o }));
        const [daily, traffic, geo, device] = await Promise.all([
          A({ metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost", dimensions: "day", sort: "day" }),
          A({ metrics: "views", dimensions: "insightTrafficSourceType", sort: "-views" }),
          A({ metrics: "views", dimensions: "country", sort: "-views", maxResults: 10 }),
          A({ metrics: "views", dimensions: "deviceType", sort: "-views" })]);
        return json(env, { daily, traffic, geo, device });
      }
      if (url.pathname === "/api/competitors") {
        const own = (await getChannel(env)).id;
        const s = await yt(env, "/search?" + P({ part: "snippet", type: "channel", order: "viewCount", maxResults: 15, q: url.searchParams.get("q") }));
        const ids = s.items.map((i) => i.snippet.channelId).filter((i) => i !== own);
        if (!ids.length) return json(env, []);
        const c = await yt(env, `/channels?part=snippet,statistics&id=${ids.join(",")}`);
        return json(env, c.items.sort((a, b) => b.statistics.subscriberCount - a.statistics.subscriberCount));
      }
      if (url.pathname === "/api/competitor/videos") {
        const s = await yt(env, "/search?" + P({ part: "id", type: "video", order: url.searchParams.get("order") === "date" ? "date" : "viewCount", maxResults: 10, channelId: url.searchParams.get("id") }));
        return json(env, await stats(s.items.map((i) => i.id.videoId)));
      }
      if (url.pathname === "/api/viral") {
        const q = url.searchParams, days = +q.get("days") || 30;
        const o = { part: "snippet", type: "video", order: "viewCount", maxResults: 25, q: q.get("q"), regionCode: q.get("region") || "US",
          publishedAfter: new Date(Date.now() - days * 864e5).toISOString() };
        if (q.get("dur")) o.videoDuration = q.get("dur");
        const s = await yt(env, "/search?" + P(o));
        const vids = await stats(s.items.map((i) => i.id.videoId));
        const subs = await subsOf(vids.map((v) => v.snippet.channelId));
        return json(env, vids.map((v) => {
          const views = +v.statistics.viewCount, sub = subs[v.snippet.channelId], age = Math.max(1, (Date.now() - new Date(v.snippet.publishedAt)) / 864e5);
          const ratio = sub ? views / sub : null;
          return { id: v.id, title: v.snippet.title, thumb: v.snippet.thumbnails?.medium?.url, channel: v.snippet.channelTitle, views, subs: sub,
            published: v.snippet.publishedAt, viewsPerDay: Math.round(views / age), ratio: ratio && +ratio.toFixed(2),
            outlier: !!(ratio && ratio >= 3 && age <= days) };
        }));
      }
      if (url.pathname === "/api/keywords") {
        const q = url.searchParams.get("q"), sug = async (t) => { const r = await fetch("https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=" + encodeURIComponent(t)); return (await r.json())[1] || []; };
        const [base, ...qs] = await Promise.all([sug(q), ...["how", "why", "what", "best"].map((w) => sug(w + " " + q))]);
        return json(env, { related: base, questions: qs.flat().filter((x, i, a) => a.indexOf(x) === i), note: "Autocomplete suggestions show real searches, not search volume." });
      }
      if (url.pathname === "/api/ai/idea" && req.method === "POST") {
        const b = await req.json();
        const out = await ask(env, 'Reply JSON array only, 4 items: [{"concept":"","why":"","audience":"","duration":"","format":"","hook":""}]. Original ideas only; never copy a competitor video.',
          `Niche/channel: ${b.niche}\nEvidence (real data): ${JSON.stringify(b.evidence || []).slice(0, 3000)}`, 1500);
        return json(env, { ideas: parseJ(out), raw: out });
      }
      if (url.pathname === "/api/ai/plan" && req.method === "POST") {
        const b = await req.json();
        const out = await ask(env, 'Reply JSON only: {"script":"","scenes":[{"n":1,"seconds":10,"visual":"","characters":"","environment":"","camera":"","action":"","narration":"","sfx":"","transition":"","prompt":""}],"metadata":{"title":"","altTitles":[],"description":"","hashtags":[],"tags":[],"thumbnail":"","pinnedComment":"","category":"","audience":""}}. Exactly 6 scenes of 10 seconds. Keep characters, clothing, locations and style identical in every scene prompt. Title must be honest, not misleading.',
          `Video idea: ${JSON.stringify(b.idea)}`, 3500);
        return json(env, { plan: parseJ(out), raw: out });
      }
      if (url.pathname === "/api/upload/init" && req.method === "POST") {
        const b = await req.json(); need(b);
        const r = await fetch(`https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`, {
          method: "POST",
          headers: { Authorization: "Bearer " + (await accessToken(env)), "Content-Type": "application/json", "X-Upload-Content-Length": String(b.size), "X-Upload-Content-Type": b.type || "video/*", Origin: env.APP_URL },
          body: JSON.stringify({ snippet: { title: b.title, description: b.description, tags: b.tags, categoryId: b.categoryId || "22" },
            status: { privacyStatus: b.publishAt ? "private" : b.privacyStatus, selfDeclaredMadeForKids: b.madeForKids, ...(b.publishAt ? { publishAt: b.publishAt } : {}) } }) });
        if (!r.ok) { const d = await r.json().catch(() => ({})); throw new HttpError(r.status, d?.error?.message || "Could not start upload (quota or permissions)."); }
        return json(env, { uploadUrl: r.headers.get("Location") });
      }
      if (url.pathname === "/api/thumbnail" && req.method === "POST") {
        const r = await fetch("https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=" + encodeURIComponent(url.searchParams.get("id")), {
          method: "POST", headers: { Authorization: "Bearer " + (await accessToken(env)), "Content-Type": "image/jpeg" }, body: req.body });
        const d = await r.json(); if (!r.ok) throw new HttpError(r.status, d?.error?.message || "Thumbnail upload failed (channel must be verified for custom thumbnails).");
        return json(env, { ok: true });
      }
      if (url.pathname === "/api/plan") {
        if (req.method === "POST") { await env.TOKENS.put("plan", JSON.stringify((await req.json()).items || [])); return json(env, { ok: true }); }
        return json(env, JSON.parse((await env.TOKENS.get("plan")) || "[]"));
      }

      const AN = (o) => getJ("https://youtubeanalytics.googleapis.com/v2/reports?" + P({ ids: "channel==MINE", ...o }));
      const iso = (d) => new Date(d).toISOString().slice(0, 10);
      if (url.pathname === "/api/analytics/extra") {
        const st = url.searchParams.get("start"), en = url.searchParams.get("end"), days = Math.round((new Date(en) - new Date(st)) / 864e5) + 1;
        const ps = iso(new Date(st) - days * 864e5), pe = iso(new Date(st) - 864e5);
        const [cur, prev, ctr] = await Promise.all([
          AN({ startDate: st, endDate: en, metrics: "views,averageViewPercentage,averageViewDuration", dimensions: "video", sort: "-views", maxResults: 25 }),
          AN({ startDate: ps, endDate: pe, metrics: "views", dimensions: "video", sort: "-views", maxResults: 50 }),
          AN({ startDate: st, endDate: en, metrics: "videoThumbnailImpressions,videoThumbnailImpressionsClickRate" }).catch(() => null)]);
        const pm = Object.fromEntries((prev.rows || []).map((r) => [r[0], r[1]]));
        const vs = await stats((cur.rows || []).map((r) => r[0]));
        const title = Object.fromEntries(vs.map((v) => [v.id, v.snippet.title]));
        const rows = (cur.rows || []).map((r) => { const p0 = pm[r[0]] || 0; return { id: r[0], title: title[r[0]] || r[0], views: r[1], retentionPct: Math.round(r[2]), avgSec: r[3], prevViews: p0, change: p0 >= 20 ? Math.round((r[1] - p0) / p0 * 100) : null }; });
        return json(env, { rows, period: { prev: [ps, pe] }, impressions: ctr?.rows?.[0]?.[0] ?? null, ctr: ctr?.rows?.[0]?.[1] ?? null });
      }
      if (url.pathname === "/api/monetization") {
        const now = Date.now(), [ch, w, sh] = await Promise.all([getChannel(env),
          AN({ startDate: iso(now - 365 * 864e5), endDate: iso(now), metrics: "estimatedMinutesWatched" }),
          AN({ startDate: iso(now - 90 * 864e5), endDate: iso(now), metrics: "views", filters: "creatorContentType==SHORTS" }).catch(() => null)]);
        const vids = await getVideos(env, 50), cut = now - 90 * 864e5;
        return json(env, { subs: ch.statistics.hiddenSubscriberCount ? null : +ch.statistics.subscriberCount, hours365: Math.round((w.rows?.[0]?.[0] || 0) / 60),
          shorts90: sh ? sh.rows?.[0]?.[0] || 0 : null, publicUploads90: vids.filter((v) => v.status.privacyStatus === "public" && new Date(v.snippet.publishedAt) > cut).length,
          note: "Watch hours are all-content estimates from Analytics, not YouTube's official public-watch-hours figure." });
      }
      if (url.pathname === "/api/ai/strategy" && req.method === "POST") {
        const b = await req.json();
        const answer = await ask(env, "You analyze public YouTube channel strategy from data given. Cover: topics, which perform best, upload cadence, title patterns, thumbnail/format guesses (say when unknown), growing topics, gaps for the user's channel. Be concise; note data limits.",
          JSON.stringify(b).slice(0, 5000), 1200);
        return json(env, { answer });
      }
      if (url.pathname === "/api/ai/image" && req.method === "POST") {
        const b = await req.json();
        try { const r = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", { prompt: String(b.prompt).slice(0, 1000), steps: 4 }); return json(env, { image: r.image }); }
        catch (e) { throw new HttpError(502, "Image model unavailable or free allowance used: " + e.message); }
      }
      if (url.pathname === "/api/upload/chunk" && req.method === "POST") {
        const u = url.searchParams.get("u") || "";
        if (!u.startsWith("https://www.googleapis.com/upload/youtube/")) throw new HttpError(400, "Bad upload URL");
        const st = +url.searchParams.get("s"), t = +url.searchParams.get("t"), buf = await req.arrayBuffer();
        const r = await fetch(u, { method: "PUT", redirect: "manual", body: buf.byteLength ? buf : undefined,
          headers: { Authorization: "Bearer " + (await accessToken(env)), "Content-Range": buf.byteLength ? `bytes ${st}-${st + buf.byteLength - 1}/${t}` : `bytes */${t}` } });
        if (r.status === 200 || r.status === 201) return json(env, { done: true, video: await r.json() });
        if (r.status === 308) { const rg = r.headers.get("Range"); return json(env, { done: false, next: rg ? +rg.split("-")[1] + 1 : 0 }); }
        throw new HttpError(r.status, "Upload chunk failed (" + r.status + ")");
      }

      const viralFor = async (qs, days = 60) => {
        const sr = await yt(env, "/search?" + P({ part: "snippet", type: "video", order: "viewCount", maxResults: 10, q: qs, publishedAfter: new Date(Date.now() - days * 864e5).toISOString() }));
        const vs = await stats(sr.items.map((i) => i.id.videoId)), sb = await subsOf(vs.map((v) => v.snippet.channelId));
        return vs.map((v) => { const views = +v.statistics.viewCount, sub = sb[v.snippet.channelId]; return { id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle, views, subs: sub, ratio: sub ? +(views / sub).toFixed(1) : null, duration: v.contentDetails.duration, tags: (v.snippet.tags || []).slice(0, 8), published: v.snippet.publishedAt.slice(0, 10) }; });
      };
      if (url.pathname === "/api/auto") {
        const cached = JSON.parse((await env.TOKENS.get("auto")) || "null");
        if (cached && Date.now() - cached.ts < 36e5 && !url.searchParams.get("fresh")) return json(env, { ...cached, cached: true });
        const ch = await getChannel(env), vids = await getVideos(env, 20), niche = (ch.brandingSettings.channel?.keywords || ch.snippet.title).replace(/"/g, "").split(" ").slice(0, 4).join(" ");
        const viral = await viralFor(niche, 30);
        let an = null; try { an = (await AN({ startDate: iso(Date.now() - 28 * 864e5), endDate: iso(Date.now()), metrics: "views,estimatedMinutesWatched,subscribersGained" })).rows?.[0]; } catch {}
        const ctx = { channel: ch.snippet.title, stats: ch.statistics, last28d: an && { views: an[0], minutes: an[1], subsGained: an[2] }, videos: vids.slice(0, 12).map((v) => ({ title: v.snippet.title, views: v.statistics.viewCount, published: v.snippet.publishedAt.slice(0, 10) })), relatedViral: viral.slice(0, 8) };
        const out = await ask(env, 'Reply JSON only: {"priorities":[{"action":"","why":"","effort":"low|medium|high"}],"nextVideos":[""],"quickWins":[""],"vsViral":""}. Use only the data. Say what is unknown. Never promise views or monetization.', JSON.stringify(ctx).slice(0, 6000), 1500);
        const res = { ts: Date.now(), niche, viral, ai: parseJ(out), raw: out };
        await env.TOKENS.put("auto", JSON.stringify(res)); return json(env, res);
      }
      if (url.pathname === "/api/video/compare") {
        const v = (await stats([url.searchParams.get("id")]))[0]; if (!v) throw new HttpError(404, "Video not found.");
        const qs = (v.snippet.tags || []).slice(0, 2).join(" ") || v.snippet.title.split(" ").slice(0, 5).join(" ");
        const viral = (await viralFor(qs, 90)).filter((x) => x.id !== v.id);
        const out = await ask(env, 'Reply JSON only: {"verdict":"","gaps":[""],"titleIdeas":[""],"tagIdeas":[""],"descriptionTips":[""],"thumbnailTips":[""]}. Compare the user video to the related viral videos using only given data. Suggestions must stay accurate to the video; no clickbait.',
          JSON.stringify({ mine: { title: v.snippet.title, tags: v.snippet.tags, views: v.statistics.viewCount, duration: v.contentDetails.duration, desc: v.snippet.description.slice(0, 500) }, viral: viral.slice(0, 8) }).slice(0, 6000), 1200);
        return json(env, { query: qs, viral, ai: parseJ(out), raw: out });
      }
      if (url.pathname === "/api/deploy" && req.method === "POST") {
        const b = await req.json(); need(b);
        if (!env.GH_TOKEN || !env.GH_REPO) throw new HttpError(400, "Deploy isn't configured: add GH_TOKEN secret and GH_REPO variable.");
        const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/deploy.yml/dispatches`, { method: "POST", headers: { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "viral-growth-ai" }, body: JSON.stringify({ ref: env.GH_BRANCH || "main" }) });
        if (r.status !== 204) throw new HttpError(502, "GitHub refused the deploy request (" + r.status + "). Check the token's Actions permission and that .github/workflows/deploy.yml exists.");
        return json(env, { ok: true });
      }
      if (url.pathname === "/api/deploy/status") {
        const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/deploy.yml/runs?per_page=1`, { headers: { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "viral-growth-ai" } });
        const d = await r.json(); const x = d.workflow_runs?.[0]; return json(env, x ? { status: x.status, conclusion: x.conclusion, url: x.html_url, at: x.created_at } : { status: "none" });
      }

      if (url.pathname === "/api/besttime") {
        const vs = (await getVideos(env, 50)).filter((v) => Date.now() - new Date(v.snippet.publishedAt) > 3 * 864e5), B = {};
        vs.forEach((v) => { const d = new Date(v.snippet.publishedAt), k = d.getUTCDay() + "-" + Math.floor(d.getUTCHours() / 3) * 3, vpd = +v.statistics.viewCount / ((Date.now() - d) / 864e5); (B[k] ||= []).push(vpd); });
        const slots = Object.entries(B).map(([k, a]) => ({ day: +k.split("-")[0], hour: +k.split("-")[1], avgViewsPerDay: Math.round(a.reduce((x, y) => x + y, 0) / a.length), videos: a.length })).sort((a, b) => b.avgViewsPerDay - a.avgViewsPerDay).slice(0, 3);
        let geo = null; try { geo = (await AN({ startDate: iso(Date.now() - 28 * 864e5), endDate: iso(Date.now()), metrics: "views", dimensions: "country", sort: "-views", maxResults: 3 })).rows; } catch {}
        return json(env, { slots, sample: vs.length, confidence: vs.length >= 20 ? "medium" : "low", topCountries: geo, note: "Based on when your own past videos got the most views per day. Small samples are noisy; treat as a starting point and keep testing." });
      }
      if (url.pathname === "/api/auto/cfg" && req.method === "GET") return json(env, await kget(env, "ap", { enabled: false, slots: [], log: [], niche: "", maxPerDay: 1 }));
      if (url.pathname === "/api/auto/cfg") { const b = await req.json(), c = await kget(env, "ap", { slots: [], log: [] }); Object.assign(c, { enabled: !!b.enabled, niche: String(b.niche || "").slice(0, 100), maxPerDay: Math.min(3, +b.maxPerDay || 1) }); if (b.enabled) need(b); await kput(env, "ap", c); return json(env, { ok: true }); }
      if (url.pathname === "/api/queue/put" && req.method === "POST") {
        if (!env.QUEUE) throw new HttpError(400, "Upload mode needs an R2 bucket, which isn't set up. Use Plan mode, or add the R2 binding.");
        const key = "q/" + Date.now() + "-" + (url.searchParams.get("name") || "video").replace(/[^\w.\-]/g, "_");
        await env.QUEUE.put(key, req.body, { httpMetadata: { contentType: url.searchParams.get("type") || "video/mp4" } }); return json(env, { key });
      }
      if (url.pathname === "/api/auto/slot" && req.method === "POST") {
        const b = await req.json(); need(b); const c = await kget(env, "ap", { slots: [], log: [] });
        if (!b.when || Date.parse(b.when) < Date.now()) throw new HttpError(400, "Pick a future time.");
        if (typeof b.madeForKids !== "boolean") throw new HttpError(400, "Choose the audience setting.");
        if (b.mode === "upload" && !b.key) throw new HttpError(400, "Add the finished video file for upload mode.");
        c.slots.push({ id: crypto.randomUUID(), when: b.when, mode: b.mode === "upload" ? "upload" : "plan", privacy: b.privacy || "private", madeForKids: b.madeForKids, synthetic: !!b.synthetic, topic: String(b.topic || "").slice(0, 300), key: b.key, status: "scheduled" });
        await kput(env, "ap", c); return json(env, { ok: true });
      }
      if (url.pathname === "/api/auto/slot/delete" && req.method === "POST") { const b = await req.json(), c = await kget(env, "ap", { slots: [] }); const x = c.slots.find((y) => y.id === b.id); if (x?.key) await env.QUEUE.delete(x.key); c.slots = c.slots.filter((y) => y.id !== b.id); await kput(env, "ap", c); return json(env, { ok: true }); }
      if (url.pathname === "/api/auto/runnow" && req.method === "POST") { const b = await req.json(); need(b); await runDue(env, b.id); return json(env, await kget(env, "ap", {})); }
      if (url.pathname === "/api/auto/prepared") { const l = await env.TOKENS.list({ prefix: "prep:" }); return json(env, await Promise.all(l.keys.map(async (k) => ({ id: k.name.slice(5), ...(await kget(env, k.name, {})) })))); }
      throw new HttpError(404, "Unknown route");
    } catch (e) {
      return json(env, { error: e.message }, e.status || 500);
    }
  },
};
