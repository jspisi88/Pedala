// Vercel serverless function: keeps rides, the training plan and settings in Vercel Blob so the
// phone and the tablet see the same data. It sits behind the same login as the app (middleware.js).
// Needs BLOB_READ_WRITE_TOKEN, which Vercel adds when a Blob store is connected to the project.
//
//   POST /api/sync { action: "state", sections: { key: { at, data } }, deleted: [rideId], restored: [rideId] }
//        -> { sections, deleted, rides: [rideId] }   merged state (see mergeState); restored rides are no longer deleted
//   POST /api/sync { action: "ride", ride }           -> { ok: true }   stores one ride
//   GET  /api/sync?ride=<id>                           -> ride JSON
//   GET  /api/sync                                     -> { ok: true } when storage is set up, 501 when not
//
// Each profile (lib/session.js) has its own: the main user at the top, others under u/<name>/.
// Blobs: state.json, rides/<id>.json. They are private when the store allows it, otherwise public with an
// unguessable name; their URLs never leave this function.
const blob = require("@vercel/blob");
const { profile } = require("../lib/session.js");

let access = process.env.PEDALA_BLOB_ACCESS || "private";

module.exports = async (req, res) => {
  res.setHeader("cache-control", "no-store");
  if(!process.env.BLOB_READ_WRITE_TOKEN) return res.status(501).json({ error: "noBlob" });
  const P = profile(req).prefix;
  try{
    if(req.method === "GET"){
      const id = new URL(req.url, "http://x").searchParams.get("ride");
      if(!id) return res.status(200).json({ ok: true });
      const ride = await readJson(`${P}rides/${safeId(id)}.json`);
      return ride ? res.status(200).json(ride) : res.status(404).json({ error: "Nema te vožnje" });
    }
    if(req.method !== "POST") return res.status(405).json({ error: "Dozvoljeni su samo GET i POST" });
    let b = req.body || {};
    if(typeof b === "string"){ try{ b = JSON.parse(b); }catch{ return res.status(400).json({ error: "Neispravan JSON" }); } }

    if(b.action === "ride"){
      const r = b.ride;
      if(!r?.id || !r.m || !Array.isArray(r.samples)) return res.status(400).json({ error: "Neispravna vožnja" });
      await writeJson(`${P}rides/${safeId(r.id)}.json`, r);
      return res.status(200).json({ ok: true });
    }

    if(b.action === "state"){
      const cur = (await readJson(`${P}state.json`)) || { sections: {}, deleted: [] };
      const merged = mergeState(cur, { sections: b.sections || {}, deleted: b.deleted || [], restored: b.restored || [] });
      if(JSON.stringify(merged) !== JSON.stringify(cur)) await writeJson(`${P}state.json`, merged);
      const ids = await rideIds(P);
      const gone = ids.filter(id => merged.deleted.includes(id));
      if(gone.length){ const urls = (await Promise.all(gone.map(id => urlsOf(`${P}rides/${id}.json`)))).flat(); if(urls.length) await blob.del(urls); }
      return res.status(200).json({ ...merged, rides: ids.filter(id => !merged.deleted.includes(id)) });
    }
    return res.status(400).json({ error: "Nepoznata akcija" });
  }catch(e){
    return res.status(502).json({ error: "Spremište nije dostupno: " + e.message });
  }
};

/* The newest section wins, except where both devices may have added something: progress of the same plan, the
   coach's notes and chat, and plans made in the app are merged item by item (MERGE). */
function mergeState(a, b){
  const back = new Set(b.restored || []);
  const out = { sections: { ...a.sections }, deleted: [...new Set([...(a.deleted || []), ...(b.deleted || [])])].filter(id => !back.has(id)).slice(-2000) };
  for(const [k, s] of Object.entries(b.sections)){
    if(!s || typeof s.at !== "number") continue;
    const old = out.sections[k];
    const newer = !old || s.at > old.at ? s : old, other = newer === s ? old : s;
    out.sections[k] = MERGE[k] && other?.data && newer.data ? { at: newer.at, data: MERGE[k](newer.data, other.data) } : newer;
  }
  return out;
}
/* two copies of { key: entry }: the better entry of each key, then only the newest n */
function mergeMap(x, y, better, n){
  const out = { ...x };
  for(const [k, v] of Object.entries(y)) if(!out[k] || better(v, out[k])) out[k] = v;
  const when = v => v?.date || v?.at || 0;
  return Object.fromEntries(Object.entries(out).sort((p, q) => when(q[1]) - when(p[1])).slice(0, n));
}
const MERGE = {
  /* what was done, skipped or swapped: each session as the device that changed it last left it (mark = when);
     sessions without a mark are from before marks existed, there both sides are kept */
  plan(x, y){
    if(runOf(x) !== runOf(y)) return x;
    // a built-in plan that goes on as the rider's own copy (id "c-…") is still the same run, and the copy stays
    const F = ["done", "skipped", "swap"], own = [x.id, y.id].find(v => String(v).startsWith("c-"));
    const out = { ...x, id: own || x.id, run: x.run || y.run, done: {}, skipped: {}, swap: {}, mark: {} };
    for(const id of new Set([x, y].flatMap(p => [...F, "mark"].flatMap(f => Object.keys(p[f] || {}))))){
      const mx = x.mark?.[id] || 0, my = y.mark?.[id] || 0;
      for(const f of F){ const v = my > mx ? y[f]?.[id] : mx ? x[f]?.[id] : x[f]?.[id] ?? y[f]?.[id]; if(v != null) out[f][id] = v; }
      if(mx || my) out.mark[id] = Math.max(mx, my);
    }
    return out;
  },
  // a written comment beats an unfinished or failed one, otherwise the later one
  coach: (x, y) => mergeMap(x, y, (v, w) => !v.text !== !w.text ? !!v.text : v.at > w.at, 80),
  coachChat(x, y){
    if(!Array.isArray(x) || !Array.isArray(y)) return x;
    const map = new Map(x.map(e => [e.at, e])), rank = e => (e.a ? 2 : 0) + (e.applied ? 1 : 0);
    for(const e of y) if(!map.has(e.at) || rank(e) > rank(map.get(e.at))) map.set(e.at, e);
    return [...map.values()].sort((p, q) => p.at - q.at).slice(-20);
  },
  plans: (x, y) => mergeMap(x, y, (v, w) => (v.at || 0) > (w.at || 0), 100),
};
/* names one run of a plan, like runOf in index.html; "run" is set when a plan is started, older ones are told apart by their start date */
const runOf = p => p.run || `${p.id}-${p.start}`;
const safeId = id => String(id).replace(/[^\w.-]/g, "").slice(0, 80);

/* --- blob helpers: private when possible, public otherwise --- */
async function withAccess(fn){
  try{ return await fn(access); }
  catch(e){
    if(access === "private" && /access|private|public/i.test(e.message)){ access = "public"; return fn(access); }
    throw e;
  }
}
async function writeJson(pathname, data){
  const body = JSON.stringify(data);
  const put = await withAccess(a => blob.put(pathname, body, { access: a, contentType: "application/json", allowOverwrite: true, addRandomSuffix: a === "public", cacheControlMaxAge: 60 }));
  if(access === "public"){ const old = (await urlsOf(pathname)).filter(u => u !== put.url); if(old.length) await blob.del(old); }   // keep only the newest copy
  return put;
}
async function readJson(pathname){
  if(access === "private"){
    try{
      const r = await blob.get(pathname, { access: "private", useCache: false });
      if(!r || r.statusCode !== 200) return null;
      return JSON.parse(await new Response(r.stream).text());
    }catch(e){ if(!/access|private|public/i.test(e.message)) throw e; access = "public"; }
  }
  const url = await urlOf(pathname); if(!url) return null;
  const r = await fetch(url, { cache: "no-store" }); return r.ok ? r.json() : null;
}
/* every stored copy of a pathname, newest first (public blobs carry a random suffix: rides/<id>-<suffix>.json) */
async function urlsOf(pathname){
  const base = pathname.replace(/\.json$/, ""), suffixed = new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-[A-Za-z0-9]{20,}\\.json$");
  const found = (await listAll(base)).filter(x => x.pathname === pathname || suffixed.test(x.pathname));
  return found.sort((x, y) => new Date(y.uploadedAt) - new Date(x.uploadedAt)).map(x => x.url);
}
const urlOf = async pathname => (await urlsOf(pathname))[0] || null;
async function listAll(prefix){
  const all = []; let cursor;
  do{ const r = await blob.list({ prefix, cursor, limit: 1000 }); all.push(...r.blobs); cursor = r.hasMore ? r.cursor : null; }while(cursor);
  return all;
}
async function rideIds(P = ""){
  const dir = P + "rides/", ids = (await listAll(dir)).filter(x => !x.pathname.slice(dir.length).includes("/")).map(x => x.pathname.slice(dir.length).replace(/\.json$/, "").replace(/-[A-Za-z0-9]{20,}$/, ""));
  return [...new Set(ids)];
}
