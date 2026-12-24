// End-to-end tests in Chromium (Playwright) against tests/support/server.js and the built-in trainer simulator.
// Run: npm i --no-save playwright && npx playwright install chromium && npm test
//   node tests/e2e.js            every test, spread over up to four processes, each with its own server and browser
//   node tests/e2e.js 2/4        the second of four parts
//   node tests/e2e.js "plan:"    only the tests with this in their name, in one process
const assert = require("node:assert/strict");
const os = require("node:os"), { spawn } = require("node:child_process");
const { chromium } = require("playwright");
const { start } = require("./support/server.js");

const arg = process.argv[2] || "", part = arg.match(/^(\d+)\/(\d+)$/)?.slice(1).map(Number);
const wait = ms => new Promise(r => setTimeout(r, ms));

async function all(n){
  const runs = await Promise.all(Array.from({ length: n }, (_, i) => new Promise(done => {
    const c = spawn(process.execPath, ["--no-warnings", __filename, `${i + 1}/${n}`]); let out = "";
    for(const s of [c.stdout, c.stderr]) s.on("data", d => { out += d; });
    c.on("close", () => done(out)); })));
  let passed = 0, failed = 0;
  for(const out of runs){ const m = out.match(/\n(\d+) passed, (\d+) failed\s*$/); console.log(out.slice(0, m?.index).trimEnd()); passed += +(m?.[1] || 0); failed += m ? +m[2] : 1; }   // no totals: that process crashed
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

async function main(){
  const srv = await start(), B = srv.url, browser = await chromium.launch(), pageErrors = [], results = [], env = { ...process.env };
  let seen = 0;
  /* every test starts with an empty server and no open pages, so none depends on another */
  async function test(name, fn){
    if(part ? seen++ % part[1] !== part[0] - 1 : !name.includes(arg)) return;
    srv.blobs.clear(); srv.claude.length = 0; process.env = { ...env };
    const t0 = Date.now(); let err = null;
    try{ await fn(); }catch(e){ err = e; }
    for(const c of browser.contexts()) await c.close();
    results.push([err ? "FAIL" : "ok", name, err, Date.now() - t0]);
  }
  /* a fresh browser profile; fake YouTube player that answers volume questions and records commands */
  async function open({ viewport = { width: 1280, height: 860 }, speed = 100, voices = [], settings, mobile = false, locale = "hr-HR", cookies = [], clock = false } = {}){
    const ctx = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, acceptDownloads: true, locale });
    if(cookies.length) await ctx.addCookies(cookies.map(([name, value]) => ({ name, value, url: B })));
    const p = await ctx.newPage(); p.on("pageerror", e => pageErrors.push(e.message)); p.on("dialog", d => d.accept());
    await p.route("https://www.youtube.com/embed/**", r => r.fulfill({ contentType: "text/html", body: `<body><script>
      let vol = 70; addEventListener("message", e => { const d = JSON.parse(e.data);
        if(d.event === "listening") parent.postMessage(JSON.stringify({ event: "infoDelivery", info: { volume: vol } }), "*");
        if(d.event === "command"){ if(d.func === "setVolume") vol = d.args[0]; parent.postMessage({ rec: d.func + "(" + d.args.join(",") + ")" }, "*"); } });</script></body>` }));
    await p.route("https://i.ytimg.com/**", r => r.fulfill({ body: "" }));
    await p.addInitScript(([vs, st]) => {
      window.__spoken = []; window.__rec = []; addEventListener("message", e => { if(e.data?.rec) __rec.push(e.data.rec); });
      speechSynthesis.getVoices = () => vs.map(([name, lang]) => ({ name, lang, voiceURI: name, localService: true }));
      window.SpeechSynthesisUtterance = function(t){ this.text = t; };
      speechSynthesis.speak = u => { __spoken.push(u.text); setTimeout(() => u.onend && u.onend(), 200); };
      if(st && !localStorage.getItem("pedala.settings")) localStorage.setItem("pedala.settings", JSON.stringify(st));
    }, [voices, settings]);
    if(clock) await p.clock.install();                 // time stands still until p.clock.runFor
    await p.goto(`${B}/?simspeed=${speed}`); if(clock) await p.clock.runFor(500); else await p.waitForTimeout(400);
    return p;
  }
  const monday = p => p.evaluate(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return ymd(plusDays(d, -((d.getDay() + 6) % 7))); });      // of this week
  const ride = async (p, secs) => { await p.click('[data-view="ride"]'); await p.click("#btn-start"); await p.waitForTimeout(secs); await p.click("#btn-end"); await p.waitForTimeout(500); };

  await test("soft start: flat road before the start and in pause, ERG ramps up from 40% FTP", async () => {
    const p = await open({ speed: 10 });
    await p.click("#chip-trainer"); await p.click("#c-sim");
    await p.evaluate(() => { const t = __pedala.S.trainer; window.__cmd = []; const sp = t.setPower.bind(t), sg = t.setGrade.bind(t);
      t.setPower = w => { __cmd.push(Math.round(w)); sp(w); }; t.setGrade = g => { __cmd.push("g" + g); sg(g); }; });
    await p.evaluate(() => setWorkout(allWorkouts().find(w => w.id === "b-ss")));
    assert.equal(await p.evaluate(() => __cmd.at(-1)), "g0", "flat road before the start");
    await p.click("#btn-start"); await p.waitForTimeout(2200);
    const erg = await p.evaluate(() => __cmd.filter(x => typeof x === "number"));
    assert.equal(erg[0], 92, "first ERG target is 40% of 230 W"); assert.ok(erg.at(-1) > erg[0] + 10, "then ramps toward the target");
    await p.evaluate(() => { __sim.stopped = true; }); await p.waitForTimeout(900);
    assert.equal(await p.evaluate(() => __cmd.at(-1)), "g0", "flat road when auto-paused");
    await p.context().close();
  });

  await test("intervals.icu: a saved ride is uploaded with the key from Settings", async () => {
    const p = await open();
    await p.click('[data-view="settings"]'); await p.fill("#icu-key", "goodkey"); await p.click("#btn-icu"); await p.waitForTimeout(600);
    assert.match(await p.textContent("#icu-status"), /Test Rider/);
    await p.click("#chip-trainer"); await p.click("#c-sim"); await ride(p, 1500); await p.click("#sum-save"); await p.waitForTimeout(1500);
    const icu = await p.evaluate(async () => (await dbAll())[0].icu);
    assert.equal(icu.status, "done"); assert.match(icu.activityId, /^i9\d\d$/);
    await p.context().close();
  });

  await test("plan: start, ride today's session, it is ticked off; calendar has 42 events with reminders", async () => {
    const p = await open({ speed: 200 });
    await p.evaluate(m => store.set("plan", { id: PLAN.id, start: m, done: {}, skipped: {}, times: { wk: "18:00", sun: "09:00" }, remind: 120 }), await monday(p));
    const max = await p.evaluate(() => Math.max(...PLAN.weeks.flatMap(w => w.slice(0, 2)).map(k => totalDur(PLAN_WO["p-" + k])))); assert.ok(max <= 1800, "weekday sessions are 30 min at most");
    const today = await p.evaluate(() => planSessions().find(s => s.today && isRide(s)));
    const ics = await p.evaluate(() => planIcs());
    assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 98, "42 rides, 28 swims, 28 runs"); assert.equal((ics.match(/TRIGGER:-PT120M/g) || []).length, 98);
    if(today){
      await p.evaluate(() => rideSession(planSessions().find(s => s.today && isRide(s))));
      await p.click("#chip-trainer"); await p.click("#c-sim"); await p.click("#btn-start");
      await p.waitForFunction(() => document.querySelector("#dlg-summary").open, null, { timeout: 120000 });
      await p.click("#sum-save"); await p.waitForTimeout(800);
      assert.ok(await p.evaluate(id => !!plan().done[id], today.id), "today's session is done");
    }
    await p.context().close();
  });

  /* adds a session in the plan editor: the day (0 = Monday), its kind and the other fields by name, in this order */
  async function addSession(p, day, kind, fields = {}){
    await p.locator("#pe-days .pe-day > .btn").nth(day).click(); await p.selectOption('#item-form [name="kind"]', kind);
    for(const [k, v] of Object.entries(fields)){ const el = `#item-form [name="${k}"]`;
      if(v === true) await p.check(el); else if(k === "w") await p.selectOption(el, v); else await p.fill(el, String(v)); }
    await p.click('#dlg-item [type="submit"]');
  }
  const inEditor = (p, name) => p.locator("#pe-days .sess button", { hasText: name });
  const sessions = p => p.evaluate(() => planSessions().map(x => `${x.week} ${x.label} ${x.w.name}`));

  await test("own plan: put together in the app, started, changed while it runs", async () => {
    const p = await open();
    await p.click('[data-view="plan"]'); await p.click("#plan-new"); await p.fill("#pe-name", "Proljeće"); await p.fill("#pe-weeks", "5"); await p.press("#pe-weeks", "Tab");
    await p.click("#pe-save"); assert.ok(await p.evaluate(() => $("#dlg-plan").open), "an empty plan is not saved");
    await addSession(p, 1, "ride", { w: "p-t1", rep: true });
    await addSession(p, 6, "z2", { min: 60, rep: true, inc: 10 });
    await addSession(p, 4, "run", { km: 2, rep: true, inc: 0.5 });
    await addSession(p, 2, "other", { min: 30, label: "Hodanje", opt: true });
    await p.click("#pe-save"); assert.equal(await p.textContent("[data-own] h3"), "Proljeće");
    await p.fill('[data-own] input[type="date"]', await monday(p)); await p.click("[data-own] [data-go]");
    // the fourth week is an easier one: it gets about 70% and does not count for the growth
    assert.deepEqual(await sessions(p), ["1 Uto Over-Under", "1 Sri Hodanje", "1 Pet Trčanje · 2 km", "1 Ned Zona 2 · 60 min", "2 Uto Over-Under", "2 Pet Trčanje · 2,5 km", "2 Ned Zona 2 · 70 min",
      "3 Uto Over-Under", "3 Pet Trčanje · 3 km", "3 Ned Zona 2 · 80 min", "4 Uto Over-Under", "4 Pet Trčanje · 2,1 km", "4 Ned Zona 2 · 55 min", "5 Uto Over-Under", "5 Pet Trčanje · 3,5 km", "5 Ned Zona 2 · 90 min"]);
    const ics = await p.evaluate(() => planIcs()); assert.equal(ics.match(/BEGIN:VEVENT/g).length, 16); assert.match(ics, /SUMMARY:Pedala: Trčanje · 2\\,5 km \(20 min\)/);
    assert.ok(await p.evaluate(() => { const x = planSessions().find(s => s.w.id === "p-z60"); return planMarkRide({ id: "r-1", workoutId: "p-z60", start: x.date.getTime() + 9 * 36e5, m: { duration: 3600 } }); }), "a ride ticks off its session");
    await p.evaluate(() => { const x = planSessions().find(s => s.week === 3 && s.w.id === "p-t1"); planUpdate(q => { q.swap = { [x.id]: "p-rec" }; }); });       // as the coach does
    // runs move to Saturday in every week and keep growing, an empty week goes in after the first
    await p.click("#plan-edit"); await inEditor(p, "Trčanje").click(); await p.selectOption('#item-form [name="d"]', "5"); await p.check('#item-form [name="rep"]'); await p.click('#dlg-item [type="submit"]');
    await p.click("#pe-ins"); await p.click("#pe-save");
    assert.deepEqual((await sessions(p)).filter(x => !/Zona|Hodanje/.test(x)), ["1 Uto Over-Under", "1 Sub Trčanje · 2 km", "3 Uto Over-Under", "3 Sub Trčanje · 2,5 km", "4 Uto Aktivni oporavak", "4 Sub Trčanje · 3 km",
      "5 Uto Over-Under", "5 Sub Trčanje · 2,1 km", "6 Uto Over-Under", "6 Sub Trčanje · 3,5 km"]);
    assert.deepEqual(await p.evaluate(() => [planSessions().filter(x => x.done).map(x => x.w.name), plan().swap]), [["Zona 2 · 60 min"], {}], "progress stays, the swap is part of the plan now");
    assert.match(await p.textContent("#plan-weeks .week:nth-child(2)"), /Bez treninga/);
  });

  await test("own plan: a running built-in plan goes on as an own copy, on both devices", async () => {
    const a = await open(), b = await open(), both = async () => { await a.evaluate(() => syncNow()); await b.evaluate(() => syncNow()); };
    await a.evaluate(m => store.set("plan", { id: PLAN.id, start: m, done: { "w1-tue": "r-1" }, skipped: {}, swap: { "w2-thu": "p-rec" }, extra: true, extraFrom: m }), await monday(a)); await both();
    const uid = p => p.evaluate(() => planIcs().replace(/\r\n /g, "").match(/UID:.*w1-tue@pedala/)[0]), was = await uid(a);
    await a.click('[data-view="plan"]'); await a.click("#plan-edit"); await inEditor(a, "Plivanje · tehnika").click(); await a.click("#it-delall"); await a.click("#pe-save");
    await b.evaluate(() => planUpdate(p => { p.done = { ...p.done, "w1-sun": true }; })); await both(); await both();      // b has not heard of the copy yet
    for(const p of [a, b]){
      assert.deepEqual(await p.evaluate(() => [plan().id.slice(0, 2), Object.keys(plan().done).sort(), planSessions().find(x => x.id === "w2-thu").w.name, planSessions().filter(x => x.week === 2).map(x => x.id)]),
        ["c-", ["w1-sun", "w1-tue"], "Aktivni oporavak", ["w2-tue", "w2-tue2", "w2-wed", "w2-thu", "w2-fri", "w2-sun"]]);
      assert.equal(await uid(p), was, "the calendar still knows the sessions");
    }
    await a.click("#plan-stop"); await a.click("[data-own] [data-del]"); await both();
    assert.deepEqual(await b.evaluate(() => [plan(), Object.keys(ownPlans()).filter(ownPlan)]), [null, []], "ended and deleted on both");
  });

  await test("plan editor: a copy of a ready-made plan, and an unfinished plan waits for later", async () => {
    const p = await open(); await p.click('[data-view="plan"]'); await p.click('[data-copy="snaga12"]');
    assert.deepEqual(await p.evaluate(() => [PE.q.weeks.flatMap(w => w.items).length, PE.q.weeks[10].items[0].w, PE.q.weeks[11].items[0].w, PE.q.weeks[3].easy]), [36, "s-A-9", "s-A-12", true]);
    await p.locator("#pe-bars button").nth(1).click(); await p.click("#pe-del"); await p.reload(); await p.waitForTimeout(400);
    await p.click('[data-view="plan"]'); await p.click("#draft-go"); assert.equal(await p.inputValue("#pe-weeks"), "11", "still without the deleted week");
    // a value that is out of range in a field that is no longer shown does not stop the form
    await p.locator("#pe-days .pe-day > .btn").first().click(); await p.selectOption('#item-form [name="kind"]', "run"); await p.fill('#item-form [name="min"]', "5000"); await p.selectOption('#item-form [name="kind"]', "ride"); await p.click('#dlg-item [type="submit"]');
    assert.ok(!(await p.evaluate(() => $("#dlg-item").open))); assert.equal(await inEditor(p, /./).count(), 4);
    await p.click("#pe-cancel"); await p.locator("#draft-go").waitFor({ state: "detached", timeout: 3000 }); assert.deepEqual(await p.evaluate(() => [ownPlans(), planDraft()]), [{}, null], "thrown away");
  });

  await test("trainer and heart rate: a lost connection records zeros, and the chips connect again", async () => {
    const p = await open({ clock: true, speed: 1 });
    await p.evaluate(() => {
      const device = id => { const d = new EventTarget(), chars = {}; Object.assign(d, { id, name: id, up: true, chars });
        const char = u => chars[u] ||= { startNotifications: async () => {}, writeValueWithResponse: async () => {}, writeValueWithoutResponse: async () => {}, set oncharacteristicvaluechanged(f){ this.cb = f; }, get oncharacteristicvaluechanged(){ return this.cb; } };
        d.gatt = { connected: false, disconnect(){ this.connected = false; }, async connect(){ if(!d.up) throw new Error("off"); this.connected = true; return { getPrimaryService: async () => ({ getCharacteristic: async u => char(u) }) }; } };
        d.drop = () => { d.up = false; d.gatt.connected = false; d.dispatchEvent(new Event("gattserverdisconnected")); }; return d; };
      window.bike = device("BIKE"); window.strap = device("STRAP"); window.asked = 0;
      Object.defineProperty(navigator, "bluetooth", { configurable: true, value: { requestDevice: async o => { asked++; return o.filters[0].services?.[0] === 0x180d ? strap : bike; } } });
      window.pedal = (w, rpm) => { const b = new DataView(new ArrayBuffer(8)); b.setUint16(0, 0x44, true); b.setUint16(2, 3000, true); b.setUint16(4, rpm * 2, true); b.setInt16(6, w, true); bike.chars[0x2ad2].cb({ target: { value: b } }); };
    });
    await p.click("#chip-trainer"); await p.click("#c-ble"); await p.clock.runFor(200); await p.click("#chip-hr"); await p.clock.runFor(200);
    await p.evaluate(() => { setWorkout(null); pedal(180, 85); }); await p.click("#btn-start");
    for(let i = 0; i < 8; i++){ await p.evaluate(() => pedal(180, 85)); await p.clock.runFor(1000); }
    assert.equal(await p.evaluate(() => S.samples.at(-1)[1]), 180);
    await p.evaluate(() => { bike.drop(); strap.drop(); }); await p.clock.runFor(10000);
    assert.equal(await p.evaluate(() => S.samples.at(-1)[1]), 0, "not the last reading over and over");
    await p.clock.runFor(30000); const asked = await p.evaluate(() => window.asked);
    await p.click("#chip-trainer"); assert.ok(await p.evaluate(() => $("#dlg-connect").open), "the trainer can be picked again"); await p.evaluate(() => $("#dlg-connect").close());
    await p.click("#chip-hr"); await p.clock.runFor(200); assert.equal(await p.evaluate(() => window.asked), asked + 1, "and the heart rate strap");
  });

  await test("ride: another route or workout on the way keeps the distance and the laps", async () => {
    const p = await open({ speed: 200 });
    await p.click("#chip-trainer"); await p.click("#c-sim"); await p.evaluate(() => setWorkout(null)); await p.click("#btn-start"); await p.waitForFunction(() => S.dist > 1500, null, { timeout: 20000 });
    assert.ok(await p.evaluate(() => { const d = S.dist; setRoute(allRoutes()[0]); return S.dist >= d; }), "distance"); await p.waitForFunction(() => S.lap?.n);
    assert.ok(await p.evaluate(() => S.laps.concat(lapSummary(S.lap)).every(l => l.km >= 0)), "no lap of a negative length");
    await p.evaluate(() => setWorkout(allWorkouts().find(w => w.id === "b-ss"))); await wait(400);
    assert.equal(await p.evaluate(() => { const n = S.laps.length; setWorkout(allWorkouts().find(w => w.id === "b-vo2")); return S.laps.length - n; }), 1, "the interval under way is in the report");
    assert.equal(await p.evaluate(() => { const r = { id: "r-1", samples: [[1, 100], [2, 100]] }; powerCurve(r); r.samples.push([3, 400]); return powerCurve(r)[0]; }), 400, "the power curve follows a ride that goes on after End");
  });

  await test("sync: a second device gets the ride and plan progress", async () => {
    const a = await open(), b = await open();
    await a.click("#chip-trainer"); await a.click("#c-sim"); await ride(a, 1000); await a.click("#sum-save"); await a.waitForTimeout(300);
    await a.evaluate(() => store.set("plan", { id: PLAN.id, start: ymd(new Date()), done: { "w1-mon": true }, skipped: {} }));
    await a.evaluate(() => syncNow()); await b.evaluate(() => syncNow()); await b.waitForTimeout(800);
    assert.equal(await b.evaluate(async () => (await dbAll()).length), 1, "the ride arrived");
    assert.deepEqual(await b.evaluate(() => plan()?.done), { "w1-mon": true }, "the plan arrived");
  });

  await test("sync: a change made during a slow sync stays, undoing and ending the plan reach the other device", async () => {
    const a = await open(), b = await open(), both = async () => { await a.evaluate(() => syncNow()); await b.evaluate(() => syncNow()); };
    await a.evaluate(m => { store.set("plan", { id: PLAN.id, start: m, done: {}, skipped: {} }); planUpdate(p => { p.done = { "w1-tue": true }; }); }, await monday(a)); await both();
    await a.evaluate(() => planUpdate(p => { delete p.done["w1-tue"]; })); await both();
    assert.deepEqual(await Promise.all([a, b].map(p => p.evaluate(() => plan().done))), [{}, {}], "undone on both");
    await a.route("**/api/sync", async r => { await wait(500); await r.continue(); });
    const slow = a.evaluate(() => syncNow()); await wait(150);
    await a.evaluate(() => planUpdate(p => { p.done = { "w1-thu": true }; })); await slow; await a.unroute("**/api/sync");
    assert.ok(await a.evaluate(() => plan().done["w1-thu"]), "ticked off while the request was on its way"); await wait(700); await both();
    assert.ok(await b.evaluate(() => plan().done["w1-thu"]), "and it goes up next time");
    await a.evaluate(() => store.set("plan", null)); await both();
    assert.equal(await b.evaluate(() => plan()), null, "an ended plan ends on the other device too");
  });

  await test("backup: plans and settings without the API keys, and a deleted ride that is put back stays", async () => {
    const p = await open();
    const copy = await p.evaluate(async () => {
      const samples = [[1, 100, 80, 0, 1, 1], [2, 100, 80, 0, 1, 1]];
      await dbPut({ id: "r-5", start: Date.now() - 1e6, name: "X", ftp: 200, m: metrics(samples, 200), samples }); await syncNow();
      Object.assign(settings, { icuKey: "KEY-ICU", ytKey: "KEY-YT", ftp: 211 }); store.set("settings", settings);
      store.set("plans", { "c-1": { id: "c-1", name: "Moj", at: 1, weeks: [{ items: [{ u: "s1", d: 2, sport: "run", min: 20 }] }] } }); store.set("plan", { id: "c-1", run: "x", start: "2031-01-06", done: {}, skipped: {} });
      let text; const real = URL.createObjectURL; URL.createObjectURL = b => { text = b.text(); return real.call(URL, b); }; await exportBackup(); URL.createObjectURL = real; return text; });
    assert.doesNotMatch(copy, /KEY-/, "no API keys in the file"); assert.equal(JSON.parse(copy).rides.length, 1);
    await p.evaluate(async t => { await dbDel("r-5"); store.set("syncDeleted", ["r-5"]); store.set("plan", null); store.set("plans", {}); await syncNow(); await importBackup(new File([t], "k.json")); await syncNow(); }, copy);
    assert.deepEqual(await p.evaluate(async () => [(await dbAll()).map(r => r.id), settings.ftp, planSessions().map(x => x.w.name)]), [["r-5"], 211, ["Trčanje"]]);
  });

  await test("voice: everything English without a Croatian voice, Croatian with one; YouTube is turned down while speaking", async () => {
    const en = await open({ voices: [["Samsung English", "en-US"]] });
    await en.click('[data-view="settings"]'); await en.click("#btn-voice-test"); await en.waitForTimeout(300);
    assert.equal((await en.evaluate(() => __spoken))[0], "In 10 seconds: 3 minutes at 265 watts, cadence 90 to 100.");
    await en.evaluate(() => setVideo("dQw4w9WgXcQ")); await en.waitForTimeout(800);
    await en.evaluate(() => say("Test.", true)); await en.waitForTimeout(1200);
    assert.deepEqual(await en.evaluate(() => __rec), ["setVolume(18)", "setVolume(70)"]);
    const hr = await open({ voices: [["Google hrvatski", "hr-HR"], ["Samsung English", "en-US"]] });
    await hr.click('[data-view="settings"]'); await hr.click("#btn-voice-test"); await hr.waitForTimeout(300);
    assert.match((await hr.evaluate(() => __spoken))[0], /^Za 10 sekundi: 3 minute na 265 vata/);
    await en.context().close(); await hr.context().close();
  });

  await test("English: a browser in English gets the whole app in English, Croatian stays for Croatian", async () => {
    const p = await open({ locale: "en-US", speed: 200 });
    const croatian = /[čćžšđ]|\b(je|na|ili|se|za|od|nije|treba|nema|vožnj\w*|trening\w*|Postavke|Spoji|Kreni|Tjedan|Zona|Puls|Kadenca|Brzina|Glazba|Snaga|Vrijeme|Još|Sljedeće|Kopija|Kopiraj|Uredi|Spremi|Odustani|Ukloni|Dodaj|Odbaci|Novi|Prazan|Naziv|Broj|Vrsta|Razina|Krug|Opis|Trajanje|Dan|Danas|Moji|Gotovi|Trenutni|Nastavi|Natrag|Svi|Umetni|Isprazni|Ponovi|Promijeni|Odaberi|Neobavezno|minuta|sekundi|tjedana)\b/i;
    const visible = () => p.evaluate(() => { const out = [], w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for(let n; (n = w.nextNode());){ const e = n.parentElement; if(e.closest("script,style,[data-notr]") || !e.getClientRects().length) continue; const t = n.nodeValue.trim(); if(t) out.push(t); }
      document.querySelectorAll("[placeholder],[aria-label]").forEach(e => out.push(e.getAttribute("placeholder") || e.getAttribute("aria-label")));
      return out; });
    const left = [];
    const check = async where => { for(const t of await visible()) if(croatian.test(t) && !/^(Učka|Sljeme|Biokovo)/.test(t)) left.push(where + ": " + t); };
    await check("ride");
    for(const v of ["plan", "workouts", "history", "progress", "settings"]){ await p.click(`[data-view="${v}"]`); await p.waitForTimeout(300); await check(v); }
    // making a plan: every kind of session, then the finished plan while it runs
    await p.click('[data-view="plan"]'); await p.click("#plan-new"); await check("empty plan");
    for(const kind of ["ride", "z2", "strength", "run", "swim", "out", "own", "other"]){
      await p.locator("#pe-days .pe-day > .btn").first().click(); await p.selectOption('#item-form [name="kind"]', kind); if(kind !== "ride" && kind !== "strength") await p.fill('#item-form [name="min"]', "30"); await p.check('#item-form [name="rep"]');
      await check("session: " + kind); await p.click('#dlg-item [type="submit"]'); }
    await check("filled plan"); await p.click("#pe-save"); await p.waitForTimeout(200); await check("own plan in the list");
    await p.locator('[data-own] [data-go]').click(); await p.waitForTimeout(200); await check("own plan started");
    await p.click("#plan-all"); await p.click('[data-go="odrzivi14"]'); await p.waitForTimeout(300); await check("plan started");
    await p.locator("#plan-weeks .sess button").first().click(); await check("session of the plan"); await p.locator("#sess-acts button").first().click();
    await p.click("#chip-trainer"); await check("connect"); await p.click("#c-sim");
    await p.evaluate(() => setWorkout(allWorkouts().find(w => w.id === "d-hilo"))); await p.click("#btn-start"); await p.waitForTimeout(2500); await check("riding");
    await p.click("#btn-end"); await p.waitForTimeout(1200); await check("summary"); await p.click("#sum-save"); await p.waitForTimeout(600);
    await p.click('[data-view="history"]'); await p.waitForTimeout(300); await p.locator("[data-rep]").first().click(); await p.waitForTimeout(1000); await check("report");
    assert.deepEqual(left, []);
    assert.equal(await p.textContent('[data-view="workouts"]'), "Workouts");
    assert.equal(await p.evaluate(async () => (await dbAll()).sort((a, b) => b.start - a.start)[0].name), "High and low cadence", "ride saved under its English name");
    await p.context().close();
    const hr = await open({ locale: "en-US", settings: { ftp: 230 } });
    assert.equal(await hr.textContent('[data-view="workouts"]'), "Treninzi", "a device that already used Pedala stays Croatian");
    await hr.click('[data-view="settings"]'); await hr.selectOption('[name="uiLang"]', "en"); await hr.waitForLoadState("load"); await hr.waitForTimeout(400);
    assert.equal(await hr.textContent('[data-view="workouts"]'), "Workouts", "switching the language in Settings");
    await hr.context().close();
  });

  await test("Zwift Click v2: each pod is its own + or − device, or both directions on one pod", async () => {
    const p = await open();
    await p.evaluate(() => {
      const mk = (id, role = null) => { const z = new ZwiftClick(role); z.device = { id, gatt: { connected: true } }; z.kind = "ride"; S.clicks.push(z); return z; };
      window.__r = mk("podRIGHT"); window.__l = mk("podLEFT1");
      // a press and release of button bit 5, then of bit 1: both pods may report the same bits
      window.__press = (z, bit = 5) => { const v = 0x3ffff & ~(1 << bit); z.frame(Uint8Array.from([0x23, 0x08, (v & 0x7f) | 0x80, ((v >> 7) & 0x7f) | 0x80, v >> 14]), false); z.frame(Uint8Array.from([0x23, 0x08, 0xff, 0xff, 0x0f]), false); };
      startCalibration(); __press(__r); __press(__l); S.workout = null; S.gear = 10;
    });
    assert.deepEqual(await p.evaluate(() => store.get("devices").clickRoles), { podRIGHT: "plus", podLEFT1: "minus" });
    assert.deepEqual(await p.evaluate(() => [$("#chip-click-p").textContent, $("#chip-click-p").className, $("#chip-click-m").textContent, $("#chip-click-m").className]),
      ["Click +", "chip on", "Click −", "chip on"]);
    for(const [z, bit] of [["__r", 5], ["__l", 5], ["__l", 1], ["__l", 9]]){ await p.evaluate(([z, bit]) => __press(window[z], bit), [z, bit]); await wait(300); }
    assert.equal(await p.evaluate(() => S.gear), 8, "+1 −1 −1 −1 from 10");
    // picking the other pod with Click +: the two swap roles
    await p.evaluate(async () => {
      if(!navigator.bluetooth) Object.defineProperty(navigator, "bluetooth", { value: {} });
      let next = ""; ZwiftClick.prototype.connect = async function(){ this.device = { id: next, gatt: { connected: false } }; this.kind = "ride"; };
      S.clicks.forEach(z => z.device.gatt.connected = false);
      next = "podLEFT1"; await connectClick("plus");
    });
    assert.deepEqual(await p.evaluate(() => store.get("devices").clickRoles), { podRIGHT: "minus", podLEFT1: "plus" });
    assert.equal(await p.evaluate(() => S.clicks.length), 2, "the same pod is replaced, not added twice");
    // the left pod often sends no presses: both directions on one pod, by button
    await p.evaluate(() => { const r = S.clicks.find(z => z.device.id === "podRIGHT"); window.__r2 = r; startCalibration(); __press(r, 5); __press(r, 1); S.gear = 10; });
    assert.equal(await p.evaluate(() => store.get("devices").clickRoles.podRIGHT), "keys");
    for(const bit of [5, 1, 1, 9]){ await p.evaluate(bit => __press(__r2, bit), bit); await wait(300); }
    assert.equal(await p.evaluate(() => S.gear), 9, "+1 −1 −1 and an unset button does nothing");
    assert.equal(await p.textContent("#chip-click-p"), "Click ±");
    // one tap: Y (bit 6) and the shift button (bit 12) up, B (bit 5) down
    await p.click("[data-view=\"settings\"]"); await p.click("#btn-click-yb"); await p.evaluate(() => { S.gear = 10; });
    for(const bit of [6, 12, 5, 5, 5]){ await p.evaluate(bit => __press(__r2, bit), bit); await wait(300); }
    assert.equal(await p.evaluate(() => S.gear), 9, "Y +1, shift +1, B −3");
    // connecting that pod again with Click + keeps its keys, and the other pod is not asked to shift
    await p.evaluate(async () => { ZwiftClick.prototype.connect = async function(){ this.device = { id: "podRIGHT", gatt: { connected: true } }; this.kind = "ride"; }; await connectClick("plus"); });
    assert.deepEqual(await p.evaluate(() => [store.get("devices").clickRoles.podRIGHT, store.get("devices").clickKeys.podRIGHT]), ["keys", { b6: 1, b12: 1, b5: -1 }]);
    // keys set up before pods had roles still tell which pod is which
    await p.evaluate(() => { settings.clickMap = { "dOLDPD:b5": -1 }; });
    assert.equal(await p.evaluate(() => clickRoleOf("pod-dOLDPD")), "minus");
    await p.context().close();
  });

  await test("coach: a saved ride and a run from intervals.icu each get a comment, Pedala's own upload does not", async () => {
    srv.setEnv({ ANTHROPIC_API_KEY: "sk-test" }); srv.claude.length = 0;
    const p = await open({ settings: { ftp: 160, maxHr: 185, weight: 100, coachAbout: "vozim navečer, cilj je utrka", coachMode: "each" } });
    await p.click('[data-view="settings"]'); await p.fill("#icu-key", "goodkey"); await p.click("#btn-icu"); await p.waitForTimeout(600);
    assert.match(await p.textContent("#coach-status"), /uključen \(ANTHROPIC_API_KEY/);
    await p.click("#chip-trainer"); await p.click("#c-sim"); await p.evaluate(() => setWorkout(allWorkouts().find(w => w.id === "b-ss")));
    await p.click("#btn-start"); await p.waitForTimeout(4000); await p.click("#btn-end"); await p.waitForTimeout(500); await p.click("#sum-save");
    await p.waitForFunction(() => Object.entries(store.get("coach", {})).some(([k, n]) => k.startsWith("ride:") && n.text), null, { timeout: 15000 });
    const ride = srv.claude.find(b => b.messages[0].content.includes("Pedala, trenažer"));
    assert.ok(ride, "the ride was sent to the coach");
    assert.equal(ride.model, "claude-opus-5-5"); assert.equal(ride.fallbacks, "default");
    assert.match(ride.messages[0].content, /vozim navečer, cilj je utrka/); assert.match(ride.messages[0].content, /po_minutama/);
    assert.match(ride.messages[0].content, /Jutarnje trčanje/, "the last six weeks from intervals.icu are included");
    // the run from the watch gets its own comment when the app checks intervals.icu
    await p.evaluate(() => { coachCheck.at = 0; return coachCheck(); });
    await p.waitForFunction(() => store.get("coach", {})["icu:i777"]?.text, null, { timeout: 15000 });
    assert.ok(!(await p.evaluate(() => store.get("coach", {})["icu:i555"])), "Pedala's own upload is not commented twice");
    await p.click('[data-view="progress"]'); await p.waitForTimeout(500);
    assert.equal(await p.locator("#coach-box .item").count(), 2);
    assert.match(await p.textContent("#coach-box"), /Dobar trening/);
    await p.click('[data-view="history"]'); await p.waitForTimeout(400); await p.locator("[data-rep]").first().click(); await p.waitForTimeout(600);
    assert.match(await p.textContent("#rep-coach"), /Dobar trening/);
    srv.setEnv({ ANTHROPIC_API_KEY: null }); await p.context().close();
  });

  await test("coach: a question gets an answer, a proposed plan change is applied only after confirming", async () => {
    srv.setEnv({ ANTHROPIC_API_KEY: "sk-test" }); srv.claude.length = 0;
    const p = await open();
    await p.evaluate(() => { settings.coachMode = "off"; });   // no weekly review in the middle of this test
    const first = await p.evaluate(() => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      store.set("plan", { id: PLAN.id, start: ymd(d), done: {}, skipped: {}, times: { wk: "18:00", sun: "09:00" }, remind: 120 }); return planSessions()[0].id; });
    await p.click('[data-view="progress"]'); await p.waitForTimeout(800);
    await p.fill("#coach-q", "Prehlađen sam, što s ovim tjednom?"); await p.click("#coach-form button");
    await p.waitForFunction(() => coachChat().at(-1)?.a, null, { timeout: 15000 });
    const sent = srv.claude.at(-1);
    assert.equal(sent.output_config.format.type, "json_schema");
    assert.match(sent.messages[0].content, /Prehlađen sam/); assert.match(sent.messages[0].content, /"workout_id":"p-rec"|"id":"p-rec"/);
    assert.match(await p.textContent("#coach-thread"), /Odmori se/);
    assert.match(await p.textContent("#coach-thread"), /≈ \$0\.0[0-9]{2}/, "what the answer cost"); assert.match(await p.textContent("#coach-month"), /≈ \$0\.0/);
    assert.equal(await p.locator("#coach-thread li").count(), 1, "a change for a session that does not exist is dropped");
    assert.ok(!(await p.evaluate(() => plan().swap)), "nothing changes before confirming");
    await p.click("#coach-thread [data-apply]");
    assert.deepEqual(await p.evaluate(() => plan().swap), { [first]: "p-rec" });
    assert.equal(await p.evaluate(id => planSessions().find(x => x.id === id).w.name, first), "Aktivni oporavak");
    assert.match(await p.textContent("#coach-thread"), /Primijenjeno/);
    // a plain question: this week of the plan, no list of swaps, less effort
    await p.evaluate(() => coachQuestion("Kako napredujem?")); const plain = srv.claude.at(-1);
    assert.doesNotMatch(plain.messages[0].content, /Mogući treninzi/); assert.match(plain.messages[0].content, /Plan za ovaj tjedan/);
    assert.equal(plain.output_config.effort, "low");
    assert.ok((plain.messages[0].content.match(/"id":"w\d+-/g) || []).length <= 14, "one or two weeks of the plan");
    srv.setEnv({ ANTHROPIC_API_KEY: null }); await p.context().close();
  });

  await test("coach: an answer that never came can be asked for again, as the same question", async () => {
    srv.setEnv({ ANTHROPIC_API_KEY: "sk-test" }); const p = await open();
    await p.evaluate(() => { settings.coachMode = "off"; const old = Date.now() - 36e5;                  // the app was closed before the answers came
      store.set("coach", { ["week:" + ymd(lastSaturday())]: { pending: true, at: old, title: "Tjedni pregled", date: old } }); store.set("coachChat", [{ q: "Kako dalje?", at: old, pending: true }]); });
    await p.click('[data-view="progress"]'); await p.waitForTimeout(300);
    assert.doesNotMatch(await p.textContent("#coach-box"), /Trener piše/); srv.setEnv({ ANTHROPIC_API_KEY: null });
    await p.click("[data-again]"); await p.waitForFunction(() => coachChat()[0].error); await p.evaluate(() => syncNow());
    srv.setEnv({ ANTHROPIC_API_KEY: "sk-test" });
    await p.click("[data-again]"); await p.waitForFunction(() => coachChat()[0].a); await p.evaluate(() => syncNow());
    assert.deepEqual(await p.evaluate(() => coachChat().map(x => [x.q, !!x.a, x.error])), [["Kako dalje?", true, null]].map(([q, a]) => [q, a, undefined]));
    await p.click("#coach-list [data-retry]"); await p.waitForFunction(() => Object.values(store.get("coach"))[0].text);
  });

  await test("plan: swims and runs are in the plan and tick off from intervals.icu, the coach sees the day's target", async () => {
    srv.setEnv({ ANTHROPIC_API_KEY: "sk-test" }); srv.claude.length = 0;
    const p = await open();
    await p.evaluate(() => { settings.icuKey = "goodkey"; settings.coachMode = "each"; store.set("settings", settings);
      const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - 4);   // today is the Friday of week 1
      store.set("plan", { id: PLAN.id, start: ymd(d), done: {}, skipped: {}, extra: true }); });
    const wk1 = await p.evaluate(() => planSessions().filter(x => x.week === 1).map(x => x.id.split("-")[1] + ":" + (x.w.sport || "ride")));
    assert.deepEqual(wk1, ["mon:swim", "tue:ride", "tue2:run", "wed:swim", "thu:ride", "fri:run", "sun:ride"]);
    assert.match(await p.evaluate(() => planSessions().find(x => x.id === "w1-mon").w.desc), /klizanje na prsima/);
    assert.equal(await p.evaluate(() => planSessions().find(x => x.id === "w5-fri").w.name), "Trčanje · 2,5 km lagano");
    assert.deepEqual(await p.evaluate(() => planSessions().filter(x => x.week === 14 && !x.w.segs).map(x => x.w.name)),
      ["Test · 400 m plivanja", "Brick · 15 min trčanja", "Plivanje · lagano (neobavezno)", "Test · 5 km trčanja"], "week 14: tests for the next block");
    assert.ok(await p.evaluate(() => planSessions().find(x => x.id === "w1-wed").optional), "Wednesday swim is optional");
    await p.click('[data-view="plan"]'); await p.waitForFunction(() => plan().done?.["w1-fri"], null, { timeout: 10000 });
    assert.equal(await p.locator(".sess .opt.missed").count(), 0, "a past optional swim is not missed"); assert.equal(await p.locator(".sess .opt").count() > 0, true);
    assert.equal(await p.evaluate(() => plan().done["w1-fri"]), "icu:i777", "today's run from the watch ticks off Friday's run");
    assert.deepEqual(await p.evaluate(() => ["Run", "TrailRun", "Swim", "OpenWaterSwim", "Ride", "WeightTraining", "Walk", null].map(icuSport)), ["run", "run", "swim", "swim", "ride", "strength", "other", null]);
    await p.evaluate(() => { store.set("coach", {}); coachCheck.at = 0; return coachCheck(); });   // comments synced from the earlier coach test
    await p.waitForFunction(() => store.get("coach", {})["icu:i777"]?.text, null, { timeout: 15000 });
    assert.match(srv.claude.find(b => b.messages[0].content.includes("Jutarnje trčanje") && b.messages[0].content.includes("Trening koji komentiraš (intervals.icu)")).messages[0].content, /Što je plan tražio[\s\S]*1 km lagano/);
    // swims and runs added to a running plan count only from the day they were added
    assert.equal(await p.evaluate(() => { const q = { ...plan(), extraFrom: ymd(new Date()) }; return planSessions(q).filter(x => !x.w.segs && x.d < q.extraFrom).length; }), 0);
    await p.evaluate(() => planUpdate(q => { q.extra = false; }));
    assert.equal(await p.evaluate(() => planSessions().length), 42, "swims and runs can be switched off");
    srv.setEnv({ ANTHROPIC_API_KEY: null }); await p.context().close();
  });

  await test("coach: a weekly review instead of a comment after every session", async () => {
    srv.setEnv({ ANTHROPIC_API_KEY: "sk-test" }); srv.claude.length = 0;
    const p = await open(); await p.waitForTimeout(600);
    await p.evaluate(() => { settings.coachMode = "week"; store.set("settings", settings); });   // settings synced from earlier tests say "each"
    await p.evaluate(() => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      store.set("plan", { id: PLAN.id, start: ymd(d), done: {}, skipped: {}, extra: true, extraFrom: ymd(d) }); });
    await p.click("#chip-trainer"); await p.click("#c-sim"); await p.click("#btn-start"); await p.waitForTimeout(3000); await p.click("#btn-end"); await p.waitForTimeout(400); await p.click("#sum-save"); await p.waitForTimeout(800);
    assert.ok(!srv.claude.some(b => b.messages[0].content.includes("Pedala, trenažer")), "no comment after the ride");
    await p.evaluate(() => coachWeek(true));
    const key = await p.evaluate(() => "week:" + ymd(lastSaturday()));
    assert.match(await p.evaluate(k => store.get("coach", {})[k]?.text, key), /Dobar trening/);
    const sent = srv.claude.find(b => b.system.includes("pregled proteklih sedam dana"));
    assert.ok(sent, "the weekly review prompt was used"); assert.match(sent.messages[0].content, /Plan: proteklih 7 dana/); assert.match(sent.messages[0].content, /Vožnje u Pedali proteklih 7 dana/);
    assert.equal(await p.evaluate(() => coachWeek()), null, "only once a week");
    srv.setEnv({ ANTHROPIC_API_KEY: null }); await p.context().close();
  });

  await test("strength at home: a 12-week plan of three circuits, a guided session ticks itself off", async () => {
    const p = await open({ speed: 200, voices: [["Google hrvatski", "hr-HR"]] });
    await p.evaluate(() => { settings.voice = true; const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      store.set("plan", { id: STRENGTH.id, start: ymd(d), done: {}, skipped: {} }); });
    const ss = await p.evaluate(() => planSessions().map(x => x.id.split("-")[1] + ":" + x.w.strength));
    assert.equal(ss.length, 36); assert.deepEqual(ss.slice(0, 3), ["mon:A", "wed:B", "fri:C"]);
    const [w1, w9, w12] = await p.evaluate(() => [0, 8, 11].map(i => { const w = strengthWorkout("A", i); return [w.min, w.steps.filter(s => s.kind === "work").length]; }));
    assert.deepEqual([w1[1], w9[1], w12[1]], [18, 24, 18], "3 rounds, then 4, then an easier last week");
    assert.ok(w1[0] >= 20 && w9[0] <= 45, "20 to 45 minutes");
    await p.click('[data-view="plan"]'); await p.waitForTimeout(300);
    assert.match(await p.textContent("#plan-body"), /Snaga kod kuće/);
    // run Monday's session in the player (200x faster): it announces the exercises and ticks Monday off
    await p.evaluate(() => { const x = planSessions()[0]; startStrength(x.w, x.id); });
    assert.equal(await p.evaluate(() => $("#dlg-strength").open), true);
    await p.waitForFunction(() => !$("#dlg-strength").open, null, { timeout: 30000 });
    assert.match(await p.evaluate(() => plan().done["w1-mon"]), /^app:/);
    const spoken = await p.evaluate(() => __spoken.join(" | "));
    assert.match(spoken, /Čučanj, 30 sekundi/); assert.match(spoken, /Odmor\. Sljedeće: Iskorak unazad/); assert.match(spoken, /Trening je gotov/);
    assert.ok(await p.evaluate(() => findWorkout("s-B-5")?.name.startsWith("Snaga B")), "the coach can swap a session for another circuit");
    await p.context().close();
  });

  await test("strength player and voice: skipping, closing, and two announcements in a row", async () => {
    const p = await open({ clock: true, speed: 1, voices: [["Google hrvatski", "hr-HR"]] });
    await p.evaluate(m => store.set("plan", { id: STRENGTH.id, start: m, done: {}, skipped: {} }), await monday(p));
    const begin = () => p.evaluate(() => { const x = planSessions()[0]; startStrength(x.w, x.id); });
    await begin(); await p.clock.runFor(1000); const first = await p.textContent("#wk-name");
    await p.click("#wk-pause"); await p.click("#wk-skip"); assert.notEqual(await p.textContent("#wk-name"), first, "skipping works in a pause too"); await p.click("#wk-pause");
    await p.evaluate(() => { while(WK.i >= 0) $("#wk-skip").click(); });
    assert.deepEqual(await p.evaluate(() => plan().done), {}, "a session skipped to the end does not count as done");
    await begin(); await p.clock.runFor(1000); await p.evaluate(() => $("#dlg-strength").close()); const said = await p.evaluate(() => __spoken.length);      // as Android's back gesture does
    await p.clock.runFor(120000); assert.equal(await p.evaluate(() => __spoken.length), said, "nothing goes on in a closed player");
    // the video stays turned down until the last announcement ends
    await p.evaluate(() => { window.__u = []; speechSynthesis.speak = u => { __u.push(u); }; say("Prva.", true); }); await p.clock.runFor(800);
    await p.evaluate(() => { __u[0].onend(); }); await p.clock.runFor(700); await p.evaluate(() => say("Druga, dosta duža najava koja još uvijek traje.", true)); await p.clock.runFor(3000);
    assert.equal(await p.evaluate(() => duck.n), 1); await p.evaluate(() => __u.at(-1).onend()); await p.clock.runFor(3000); assert.equal(await p.evaluate(() => duck.n), 0);
  });

  await test("profiles: a second person has her own data on her own phone", async () => {
    srv.setEnv({ PEDALA_USER2: "ana", PEDALA_PASSWORD2: "x" });
    const p = await open({ cookies: [["pedala_ns", "ana"], ["pedala_session", "ana.test"]] });
    await p.evaluate(() => syncNow()); await p.waitForTimeout(800);
    assert.equal(await p.evaluate(() => LS), "pedala.ana.");
    assert.equal(await p.evaluate(async () => (await dbAll()).length), 0, "none of the main user's rides");
    assert.equal(await p.evaluate(() => plan()), null, "and not his plan");
    await p.evaluate(() => { store.set("plan", { id: STRENGTH.id, start: "2031-01-06", done: {}, skipped: {} }); return syncNow(); }); await p.waitForTimeout(500);
    assert.ok([...srv.blobs.keys()].some(k => k === "u/ana/state.json"), "her data is stored under her name");
    const main = await open(); await main.evaluate(() => syncNow()); await main.waitForTimeout(800);
    assert.notEqual(await main.evaluate(() => plan()?.start), "2031-01-06", "the main user does not get her plan");
    srv.setEnv({ PEDALA_USER2: null, PEDALA_PASSWORD2: null }); await p.context().close(); await main.context().close();
  });

  await test("Polar: the numbers for adding a session by hand in Polar Flow", async () => {
    const p = await open({ speed: 100 });
    await p.click("#chip-trainer"); await p.click("#c-sim"); await ride(p, 4000); await p.click("#sum-save"); await p.waitForTimeout(800);
    await p.click('[data-view="history"]'); await p.waitForTimeout(400); await p.locator("[data-polar]").first().click();
    const rows = await p.evaluate(() => [...document.querySelectorAll("#polar-rows > div")].map(d => d.textContent));
    assert.deepEqual(rows.map(r => r.replace(/[0-9.:]+.*$/, "")), ["Duration", "Distance", "Speed max", "Speed avg", "HR max", "HR avg", "HR min", "Calories", "Cadence max", "Cadence avg"]);
    assert.match(rows[0], /Duration\d\d:\d\d:\d\d/, "hh:mm:ss like the Polar form");
    assert.match(rows[4], /HR max\d{2,3} bpm/);
    await p.context().close();
  });

  await test("feed: favourite channel videos and own playlist", async () => {
    srv.setEnv({ YOUTUBE_API_KEY: "AIzaSERVER" });
    const p = await open();
    await p.fill("#feed-ch", "https://www.youtube.com/@bikeworld"); await p.click("#feed-ch-form button"); await p.waitForTimeout(800);
    assert.equal(await p.locator("#feed-ch-videos .vcard").count(), 3);
    await p.fill("#feed-pl", "https://www.youtube.com/playlist?list=PLmine123456"); await p.click("#feed-pl-form button"); await p.waitForTimeout(800);
    assert.equal(await p.locator("#feed-pl-PLmine123456 .vcard").count(), 3, "private video skipped");
    srv.setEnv({ YOUTUBE_API_KEY: null }); await p.context().close();
  });

  await test("phone layout: nothing wider than the screen, the ride view does not scroll", async () => {
    for(const viewport of [{ width: 360, height: 640 }, { width: 384, height: 832 }, { width: 832, height: 384 }]){
      const p = await open({ viewport, mobile: true });
      await p.evaluate(() => setVideo("dQw4w9WgXcQ")); await p.click("#chip-trainer"); await p.click("#c-sim"); await p.click("#btn-start"); await p.waitForTimeout(800);
      const m = await p.evaluate(() => ({ wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        scroll: document.querySelector("#view-ride").scrollHeight > document.querySelector("#view-ride").clientHeight + 1,
        over: document.querySelector(".hud").scrollHeight - document.querySelector(".hud").clientHeight }));
      assert.deepEqual(m, { wide: false, scroll: false, over: 0 }, `${viewport.width}x${viewport.height}`);
      // the four device chips in one row above the tabs, no tab cut off; the plan editor and its session dialog fit
      assert.deepEqual(await p.evaluate(() => [new Set([...document.querySelectorAll(".top .chip")].map(c => Math.round(c.getBoundingClientRect().top))).size, [...document.querySelectorAll(".tabs button")].filter(b => b.scrollWidth > b.clientWidth).length]), [1, 0], "header " + viewport.width);
      await p.evaluate(() => { S.started = false; showView("plan"); openPlanEditor(copyPlan({ id: PLAN.id, start: "2026-01-05", extra: true })); });
      const fits = id => p.evaluate(id => { const d = $(id), r = d.getBoundingClientRect(); return d.scrollWidth <= d.clientWidth && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; }, id);
      assert.ok(await fits("#dlg-plan"), "plan editor " + viewport.width);
      for(const kind of ["ride", "run"]){ await p.locator("#pe-days .pe-day > .btn").first().click(); await p.selectOption('#item-form [name="kind"]', kind); await p.check('#item-form [name="rep"]'); assert.ok(await fits("#dlg-item"), `${kind} ${viewport.width}`); await p.evaluate(() => $("#dlg-item").close()); }
      await p.context().close();
    }
  });

  await browser.close(); await srv.close();
  if(!results.length) results.push(["FAIL", `no test matches "${arg}"`, new Error("nothing to run"), 0]);
  if(pageErrors.length) results.push(["FAIL", "no JavaScript errors in the page", new Error(pageErrors.join("; ")), 0]);
  for(const [s, n, e, ms] of results) console.log(`${s === "ok" ? "✓" : "✗"} ${n} (${(ms / 1000).toFixed(1)} s)${e ? "\n    " + e.message : ""}`);
  const failed = results.filter(r => r[0] !== "ok").length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
const cores = Math.min(4, os.availableParallelism());
if(!arg && cores > 1) all(cores); else main();
