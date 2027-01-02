/*
  DUSC hub on the web: the lock, the saved data, and saving.

  This page is public, so it carries no club information. Everything it shows is read from a private
  GitHub repository with a token that only this device holds. The token is kept encrypted with a
  passcode, in the same place and the same way as the DUSC Action Board, so a device that is set up
  for one is set up for both.

  Once the device is unlocked this file reads the data, then loads hub.js and gives it what Claude
  gives it inside a chat: a database (the to-dos and projects) and lookups (calls, notes, steps).
  To-dos live in the board's own cards.json, so the board and this page are one list.
*/
(function () {
  "use strict";

  var API = "https://api.github.com";
  var REPO = "kushalpatel-DUSC/dusc-board", BRANCH = "main";
  var LOCK = "dusc-board-lock", OPEN = "dusc-board-unlocked", OLD_TOKEN = "dusc-board-gh-token", THEME = "dusc-theme";
  var QUEUE = "dusc-hub-queue";                    // changes made here that GitHub does not have yet
  var FILES = ["cards", "hub-projects", "hub", "meta", "meetings", "series", "notes", "plan", "hub-planning", "hub-runs", "money", "income", "programs", "steps", "spend"];
  var NEEDED = ["cards", "hub-projects", "hub"];
  var FILE_OF = { cards: "cards", projects: "hub-projects", plan: "hub-planning", runs: "hub-runs" };
  var HUB_JS = document.currentScript ? document.currentScript.getAttribute("data-hub") : "hub.js";
  var ZONE = "America/New_York";

  try {
    var theme = localStorage.getItem(THEME);
    if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme);
  } catch (e) { /* no storage: follow the device */ }

  /* ==========================================================================
     1. Small helpers
     ========================================================================== */

  function el(id) { return document.getElementById(id); }
  function wait(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }
  function json(r) { return r.json(); }
  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function values(o) { return Object.keys(o || {}).map(function (k) { return o[k]; }); }
  function plural(n, word) { return n + " " + word + (n === 1 ? "" : "s"); }

  function node(tag, attrs) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { if (attrs[k] != null && attrs[k] !== false) n.setAttribute(k, attrs[k] === true ? "" : attrs[k]); });
    for (var i = 2; i < arguments.length; i++) if (arguments[i] != null) n.append(arguments[i]);
    return n;
  }

  function toB64(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }
  function fromB64(s) { return Uint8Array.from(atob(String(s || "").replace(/\s/g, "")), function (c) { return c.charCodeAt(0); }); }

  /* The form the board's own scripts write: keys in order, one space of indent, a line break at the end. */
  function inOrder(v) {
    if (Array.isArray(v)) return v.map(inOrder);
    if (!v || typeof v !== "object") return v;
    var out = {};
    Object.keys(v).sort().forEach(function (k) { out[k] = inOrder(v[k]); });
    return out;
  }
  function asText(data) { return JSON.stringify(inOrder(data), null, 1) + "\n"; }

  function read(store, key) { try { return store.getItem(key); } catch (e) { return null; } }
  function drop(store, key) { try { store.removeItem(key); } catch (e) { /* nothing stored, then */ } }

  /* ==========================================================================
     2. GitHub
     ========================================================================== */

  var token = "";

  function fault(code, status) { var e = new Error(code); e.code = code; e.status = status || 0; return e; }

  function api(path, opts) {
    opts = opts || {};
    var headers = { Authorization: "Bearer " + (opts.token || token), Accept: opts.accept || "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    if (opts.body) headers["Content-Type"] = "application/json";
    return fetch(API + "/repos/" + REPO + path, { method: opts.method || "GET", headers: headers, body: opts.body, cache: "no-store" }).then(function (r) {
      if (r.ok) return r;
      var s = r.status, spent = s === 429 || (s === 403 && r.headers.get("x-ratelimit-remaining") === "0");
      throw fault(spent ? "limit" : s === 401 ? "auth" : s === 403 ? "denied" : s === 404 ? "missing" : s === 409 || s === 422 ? "conflict" : "trouble", s);
    }, function () { throw fault("offline"); });
  }

  /* A file as { sha, data }. A file that can't be understood is an error, never "empty": saving over it would lose it. */
  function getFile(name) {
    var path = "/contents/data/" + name + ".json?ref=" + BRANCH;
    var understand = function (text) {
      var data;
      try { data = JSON.parse(text); } catch (e) { throw fault("shape"); }
      if (Array.isArray(data)) {
        var map = {};
        data.forEach(function (d) { var id = d && (d.id || d.eventId || d.key); if (id) map[id] = d; });
        data = map;
      }
      if (!data || typeof data !== "object") throw fault("shape");
      return data;
    };
    return api(path).then(json).then(function (j) {
      if (j.encoding === "base64" && j.content) return { sha: j.sha, data: understand(new TextDecoder().decode(fromB64(j.content))) };
      return api(path, { accept: "application/vnd.github.raw+json" }).then(function (r) { return r.text(); })
        .then(function (t) { return { sha: j.sha, data: understand(t) }; });
    });
  }

  /* ==========================================================================
     3. The data, with changes that are still on their way laid over it
     ========================================================================== */

  var base = {}, shas = {}, savedAt = {}, listeners = {}, memory = [];
  var state = { loadedAt: 0, problem: null, saving: false, tries: 0 };

  function readQueue() {
    var raw = read(localStorage, QUEUE);
    if (raw == null) return memory;
    try { var q = JSON.parse(raw); return Array.isArray(q) ? q : []; } catch (e) { return []; }
  }
  function writeQueue(q) {
    memory = q;
    try { if (q.length) localStorage.setItem(QUEUE, JSON.stringify(q)); else localStorage.removeItem(QUEUE); } catch (e) { /* kept in memory */ }
  }

  function apply(data, op) {
    if (op.op === "delete") delete data[op.id];
    else if (op.op === "set") data[op.id] = op.patch;
    else if (op.op === "act") { if (has(data, op.id)) data[op.id] = withAct(data[op.id], op.patch); }
    else if (has(data, op.id)) data[op.id] = Object.assign({}, data[op.id], op.patch);   // gone meanwhile: nothing to change
  }

  /* A note with one of its follow-ups changed. The rest of the note is whatever the newest copy says. */
  function withAct(note, change_) {
    return Object.assign({}, note, { actions: (note.actions || []).map(function (a) {
      return a && (change_.id ? a.id === change_.id : a.text === change_.text) ? Object.assign({}, a, change_.set) : a;
    }) });
  }

  function view(file) {
    var out = Object.assign({}, base[file]);
    readQueue().forEach(function (o) { if (o.file === file) apply(out, o); });
    return out;
  }

  function emit(file) {
    (listeners[file] || []).forEach(function (fn) { fn(); });
    tell();
    draw();
  }

  /* One thing at a time: a reload never lands in the middle of a save. */
  var line = Promise.resolve();
  function enqueue(job) {
    var p = line.then(job, job);
    line = p.catch(function () { /* the next job still runs */ });
    return p;
  }
  /* Two tabs of this page share one list of waiting changes, so only one of them saves at a time. */
  function alone(job) {
    return navigator.locks && navigator.locks.request ? navigator.locks.request("dusc-hub-save", job) : job();
  }

  function loadAll() {
    return Promise.all(FILES.map(function (name) {
      return getFile(name).then(function (got) { base[name] = got.data; shas[name] = got.sha; }, function (e) {
        if (e.code !== "missing" || NEEDED.indexOf(name) !== -1) throw e;
        base[name] = {};
      });
    })).then(function () { state.loadedAt = Date.now(); state.problem = null; });
  }

  /* Read again only what changed since. */
  function refresh() {
    return enqueue(function () {
      return api("/contents/data?ref=" + BRANCH).then(json).then(function (list) {
        var now = {};
        (Array.isArray(list) ? list : []).forEach(function (f) { now[f.name] = f.sha; });
        var stale = FILES.filter(function (n) {
          var sha = now[n + ".json"];
          return sha && sha !== shas[n] && Date.now() - (savedAt[n] || 0) > 15000;   // just saved here: the list can lag a moment
        });
        return Promise.all(stale.map(function (n) {
          return getFile(n).then(function (got) { base[n] = got.data; shas[n] = got.sha; });
        })).then(function () { return stale; });
      });
    }).then(function (stale) {
      state.loadedAt = Date.now();
      if (state.problem && !readQueue().length) state.problem = null;
      stale.forEach(emit);
      tell();
      if (readQueue().length) save();
    }, function (e) { state.problem = e; tell(); throw e; });
  }

  var saveTimer = null;
  function saveSoon(ms) { clearTimeout(saveTimer); saveTimer = setTimeout(save, ms); }

  function save() {
    clearTimeout(saveTimer);
    if (!readQueue().length) { tell(); return Promise.resolve(); }
    state.saving = true;
    tell();
    return enqueue(function () {
      return alone(function () {
        var files = [];
        readQueue().forEach(function (o) { if (files.indexOf(o.file) === -1) files.push(o.file); });
        return files.reduce(function (p, f) { return p.then(function () { return saveFile(f, 0); }); }, Promise.resolve());
      });
    }).then(function () {
      state.saving = false; state.problem = null; state.tries = 0;
      if (readQueue().length) saveSoon(300);
      tell();
    }, function (e) {
      state.saving = false; state.problem = e;
      if (e.code === "offline" || e.code === "trouble" || e.code === "conflict" || e.code === "limit") {
        saveSoon(Math.min(120000, 5000 * Math.pow(2, state.tries++)));
      }
      tell();
    });
  }

  /* Take the newest copy, change only the records that were changed here, put it back. If someone else
     (the board, or a scheduled update) saved in between, GitHub refuses and it starts over from their copy. */
  function saveFile(file, attempt) {
    return getFile(file).catch(function (e) {
      if (e.code === "missing" && (file === "hub-planning" || file === "hub-runs")) return { data: {} };      // the first tick makes the file
      throw e;
    }).then(function (got) {
      var ops = readQueue().filter(function (o) { return o.file === file; });
      if (!ops.length) return;
      var before = asText(got.data);
      ops.forEach(function (o) { apply(got.data, o); });
      var after = asText(got.data);
      var settle = function (sha) {
        var ids = {};
        ops.forEach(function (o) { ids[o.key] = true; });
        base[file] = got.data; shas[file] = sha;
        writeQueue(readQueue().filter(function (o) { return !ids[o.key]; }));
        emit(file);
      };
      if (before === after) { settle(got.sha); return; }
      return api("/contents/data/" + file + ".json", {
        method: "PUT",
        body: JSON.stringify({ message: "hub: " + plural(ops.length, "change") + " to " + file, branch: BRANCH, sha: got.sha, content: toB64(new TextEncoder().encode(after)) })
      }).then(json).then(function (j) { savedAt[file] = Date.now(); settle(j.content && j.content.sha); });
    }).catch(function (e) {
      if (e.code !== "conflict" || attempt >= 4) throw e;
      return wait(300 * Math.pow(2, attempt) + Math.random() * 400).then(function () { return saveFile(file, attempt + 1); });
    });
  }

  function change(file, id, op, patch) {
    if (op === "update" && !has(view(file), id)) return Promise.reject(fault("invalid_argument"));
    var q = readQueue().slice();
    q.push({ key: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), file: file, id: id, op: op, patch: patch || null });
    writeQueue(q);
    emit(file);
    saveSoon(700);                                   // a few quick ticks go up as one change
    return Promise.resolve();
  }

  /* ==========================================================================
     4. What hub.js asks for: a database and lookups
     ========================================================================== */

  var db = {
    collection: function (name) {
      var file = FILE_OF[name];
      return {
        onSnapshot: function (next) {
          var send = function () {
            var data = view(file);
            next({
              docs: Object.keys(data).map(function (id) { return { id: id, exists: true, data: function () { return data[id]; } }; }),
              metadata: { fromCache: false }
            });
          };
          (listeners[file] = listeners[file] || []).push(send);
          setTimeout(send, 0);
          return function () { listeners[file] = listeners[file].filter(function (f) { return f !== send; }); };
        },
        doc: function (id) {
          return {
            set: function (d) { return change(file, id, "set", d); },
            update: function (d) { return change(file, id, "update", d); },
            delete: function () { return change(file, id, "delete"); }
          };
        }
      };
    }
  };

  var P = null;                                       // the hub's private settings, once unlocked

  function syncedAt() { var t = Date.parse(((base.meta || {}).sync || {}).lastRun || ""); return isNaN(t) ? state.loadedAt : t; }
  function today() { return new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
  function plusDays(day, n) { return new Date(Date.parse(day + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10); }
  function seriesId(m) { return String(m.recurringEventId || "").replace(/_R\d{8}T\d{6}Z?$/, ""); }
  function docId(url) { var m = /\/d\/([\w-]{20,})/.exec(String(url || "")); return m ? m[1] : ""; }
  function callName(title) { return String(title || "").split(" \u2014 ")[0].replace(/\s*\((running notes|gemini notes)\)\s*$/i, "").trim(); }

  function onCalendar() {
    return values(base.meetings).filter(function (m) { return m && m.start && m.status !== "cancelled"; })
      .sort(function (a, b) { return Date.parse(a.start) - Date.parse(b.start); });
  }

  function eventOf(m) {
    var allDay = m.start.length <= 10;
    var at = function (v) { return allDay ? { date: v } : { dateTime: v }; };
    return {
      summary: m.title, status: "confirmed", start: at(m.start), end: at(m.end || m.start), htmlLink: m.htmlLink, conferenceUrl: m.meetUrl,
      recurringEventId: m.recurringEventId || "",
      attendees: [{ self: true }].concat((m.attendees || []).filter(function (a) { return a && !P.mine.test((a.name || "") + " " + String(a.email || "").split("@")[0]); })
        .map(function (a) { return { displayName: a.name, email: a.email }; }))
    };
  }

  function events(input) {
    var from = String((input || {}).startTime || today()).slice(0, 10), to = String((input || {}).endTime || plusDays(from, 7)).slice(0, 10);
    var day = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
    return { events: onCalendar().filter(function (m) {
      var d = m.start.length <= 10 ? m.start : day.format(new Date(m.start));
      return d >= from && d < to;
    }).map(eventOf) };
  }

  function isOpen(a) { return !!(a && a.text && !a.done && !a.claimed && !a.archived); }

  /* What is known about one recurring call, in the shape hub.js gets from a running-notes doc: the next
     agenda, what is owed, what was decided, and where things stand. */
  function notesFor(key) {
    var conf = P.meetings.filter(function (m) { return m.notes === key; })[0];
    if (!conf) return { fileContent: "", parsed: { title: "", entries: [] } };
    var mine = values(base.meetings).filter(function (m) {
      return m && m.start && (conf.series.indexOf(seriesId(m)) !== -1 || (conf.match && conf.match.test(String(m.title || "").trim())));
    }).sort(function (a, b) { return Date.parse(a.start) - Date.parse(b.start); });
    var last = mine[mine.length - 1], series = (last && (base.series || {})[last.seriesKey]) || {};
    var next = mine.filter(function (m) { return m.status !== "cancelled" && Date.parse(m.end || m.start) > Date.now(); })[0];
    var titles = {};
    mine.forEach(function (m) { titles[String(m.title).trim().toLowerCase()] = true; });
    var known = view("notes"), held = series.lastHeld || {}, notes = Object.keys(known).filter(function (id) {
      var n = known[id];
      return n && (n.fileId === key || id === held.noteId || titles[callName(n.title).toLowerCase()]);
    }).map(function (id) { return known[id]; }).sort(function (a, b) { return String(a.date) < String(b.date) ? 1 : -1; });

    var entries = [], entry = function (day, x) {
      return Object.assign({ day: String(day || "").slice(0, 10), date: "", title: next ? next.title : callName((notes[0] || {}).title), attendees: "", last: null,
        agenda: [], suggested: false, decisions: [], actions: [], recap: "" }, x);
    };
    if (next) {
      var prep = next.prep || {}, agenda = (next.agenda || []).filter(function (a) { return a && a.text && !a.done; }).map(function (a) { return a.text; });
      var from = prep.basedOn || held;
      entries.push(entry(next.start, {
        agenda: (agenda.length ? agenda : prep.suggested || []).map(function (t) { return { text: String(t), notes: 0 }; }), suggested: !agenda.length && !!(prep.suggested || []).length,
        last: from && /^https:/.test(from.url || "") ? { label: from.title || "", url: from.url } : null
      }));
    }

    var files = {}, cards = view("cards"), acts = [], seen = {}, since = plusDays(today(), -45);
    notes.forEach(function (n) { if (n.fileId) files[n.fileId] = true; });
    var add = function (owner, text) {
      var k = String(text).toLowerCase();
      if (!text || seen[k]) return;
      seen[k] = true;
      acts.push({ owner: owner, text: String(text), done: false });
    };
    values(cards).filter(function (c) {
      return c && ["todo", "doing", "waiting"].indexOf(c.status) !== -1 && c.triage !== "new" && files[docId(c.sourceUrl)] && (!c.owner || P.mine.test(c.owner));
    }).sort(function (a, b) { return (a.due || "9") < (b.due || "9") ? -1 : 1; }).forEach(function (c) { add(P.owner, c.title); });
    notes.filter(function (n) { return n.date >= since; }).forEach(function (n) {
      (n.actions || []).forEach(function (a) { if (isOpen(a)) add(a.owner || "", a.text); });
    });
    var newest = notes[0], decided = notes.filter(function (n) { return (n.decisions || []).length; })[0];
    if (newest && acts.length) entries.push(entry(newest.date, { title: callName(newest.title), actions: acts }));
    if (decided) entries.push(entry(decided.date, { title: callName(decided.title), decisions: decided.decisions.map(String) }));
    if (series.summary) entries.push(entry(series.updatedAt, { title: series.name || "", recap: String(series.summary), recapTitle: "Where it stands" }));
    return { fileContent: "", viewUrl: (series.notesDoc || {}).url || "", parsed: { title: (series.notesDoc || {}).title || "", entries: entries } };
  }

  /* Gemini's notes, from the digests the scheduled update writes. */
  function geminiNotes(title) {
    return { files: Object.keys(base.notes || {}).map(function (id) { return base.notes[id]; }).filter(function (n) {
      return n && /gemini/i.test(n.kind || "") && n.date && (!title || callName(n.title).toLowerCase() === title);
    }).sort(function (a, b) { return a.date < b.date ? 1 : -1; }).map(function (n) {
      return { id: n.fileId, title: callName(n.title) + " - " + n.date.replace(/-/g, "/") + " - Notes by Gemini", viewUrl: n.url, modifiedTime: n.modified };
    }) };
  }
  function geminiSteps(id) {
    var n = values(view("notes")).filter(function (x) { return x && x.fileId === id; })[0], by = {};
    ((n && n.actions) || []).forEach(function (a) { if (isOpen(a)) (by[a.owner || "Someone"] = by[a.owner || "Someone"] || []).push("- " + a.text); });
    return { fileContent: "### Next steps\n" + Object.keys(by).map(function (o) { return "#### " + o + "\n" + by[o].join("\n"); }).join("\n") };
  }

  function answer(tool, input) {
    if (tool === "list_events") return events(input);
    if (tool === "read") return { rows: stepsCopy().rows || {} };
    if (tool === "company_get_context") return base.income.start ? { books_closed_through: base.income.closed } : null;
    if (tool === "reports_profit_and_loss") return base.income.start ? { parsed: base.income } : null;
    if (tool === "transactions_search") {                // one week of the morning's copy, in the form hub.js draws
      var all = (base.spend || {}).rows;
      return !Array.isArray(all) ? null : { parsed: { more: false, rows: all.filter(function (r) { return r && r.amount && r.day >= input.date_from && r.day <= input.date_to; }).map(function (r) {
        return { id: String(r.id), type: r.type, day: r.day, payee: r.payee || "", amount: r.amount, who: r.who || "", from: r.who || r.type !== "Purchase" ? "" : "Bank", fromId: "", what: r.what || "", cats: r.cats || {} };
      }) } };
    }
    if (tool === "read_file_content") {
      if (input.fileId === "rosters") return { parsed: base.programs.rosters };
      var day = (base.programs.days || []).filter(function (d) { return "day " + d.day === input.fileId; })[0];
      if (day) return { parsed: day.programs };
      if (P.calendar && input.fileId === P.calendar.file) return base.plan && base.plan.rows ? { fileContent: "", parsed: { rows: base.plan.rows, steps: base.plan.steps } } : null;
      return P.meetings.some(function (m) { return m.notes === input.fileId; }) ? notesFor(input.fileId) : geminiSteps(input.fileId);
    }
    if (tool === "search_files") {
      if (/'Roster_Summary'/.test(input.query)) return { files: base.programs.rosters ? [{ id: "rosters", title: base.programs.rosters.asOf }] : [] };
      if (/'Financial_Summary'/.test(input.query)) return { files: (base.programs.days || []).map(function (d) { return { id: "day " + d.day, title: d.day }; }) };
      var named = /^title contains '((?:[^'\\]|\\.)*)' and title contains 'Notes by Gemini'/.exec(input.query || "");
      return geminiNotes(named ? named[1].replace(/\\(.)/g, "$1").trim().toLowerCase() : "");
    }
    return null;
  }

  /* The copy is made each morning; say so when it has stopped. */
  function calendarLabel() {
    var day = (base.plan || {}).copied || "";
    return "Copied from Drive " + kit.showDate(day, true) + (day < plusDays(today(), -2) ? ". The daily copy has stopped, so newer changes may be missing." : "");
  }
  /* The steps come from their own daily copy; the one that came with the settings stands in until there is one. */
  function stepsCopy() { return base.steps.rows ? base.steps : base.hub.steps || {}; }
  function stepsLabel() {
    var s = stepsCopy(), day = s.copied || s.asOf || "";
    return !day ? "" : "Copied from the steps sheet " + kit.showDate(day, true) + (day < plusDays(today(), -2) ? ". The daily copy has stopped, so newer changes may be missing." : "");
  }
  function incomeLabel() {
    var at = new Date(base.income.updatedAt);
    return Date.now() - at > 50 * 3600000 ? "The daily copy hasn't run since " + kit.showDate(kit.dayKey(at), false) + ", so these figures may be out of date."
      : "From QuickBooks, " + kit.showDate(kit.dayKey(at), false) + " at " + kit.time.format(at);
  }
  function spendLabel() {
    var at = new Date(base.spend.updatedAt);
    return Date.now() - at > 50 * 3600000 ? "The daily copy hasn't run since " + kit.showDate(kit.dayKey(at), false) + ", so newer bills and purchases are missing."
      : "From QuickBooks, " + kit.showDate(kit.dayKey(at), false) + " at " + kit.time.format(at);
  }
  function rostersLabel() {
    var day = base.programs.rosters.asOf;
    return "From the PlayMetrics export of " + kit.showDate(day, true) + (day < plusDays(today(), -2) ? ". Nothing newer has been copied, so these counts may be out of date." : "");
  }
  function labelOf(w) {
    if (w.tool === "read") return stepsLabel();
    if (w.tool === "reports_profit_and_loss") return incomeLabel();
    if (w.tool === "transactions_search") return spendLabel();
    if (w.tool === "read_file_content" && w.input.fileId === "rosters") return rostersLabel();
    return P.calendar && w.input.fileId === P.calendar.file ? calendarLabel() : "";
  }

  var watchers = [];
  function feed(w) {
    var payload = answer(w.tool, w.input), label = payload ? labelOf(w) : "", key = JSON.stringify([payload, label]);
    if (!w.on || key === w.last) return;
    w.last = key;
    if (!payload) { w.cb({ type: "error", error: { code: "blocked_by_policy" } }); return; }
    w.cb({ type: "data", result: { payload: payload, cache: { storedAt: syncedAt(), label: label } } });
  }
  function feedAll() { watchers.slice().forEach(feed); }

  var mcp = {
    watchTool: function (server, tool, input, cb) {
      var w = { tool: tool, input: input || {}, cb: cb, on: true, last: null };
      watchers.push(w);
      setTimeout(function () { feed(w); }, 0);
      return function () { w.on = false; watchers = watchers.filter(function (x) { return x !== w; }); };
    },
    callTool: function (server, tool, input) { return Promise.resolve({ payload: answer(tool, input || {}) }); },
    invalidate: function () {                         // the page marks its sections "Refreshing" first, then hears back
      var again = function () { setTimeout(function () { watchers.forEach(function (w) { w.last = null; }); feedAll(); }, 50); };
      return refresh().then(again, again);
    }
  };

  /* ==========================================================================
     5. The parts of the page only this version has
     ========================================================================== */

  var kit = null, more = { dates: false, themes: false };

  function gmail(query) { return (base.hub.gmail || "https://mail.google.com/mail/#search/") + encodeURIComponent(query); }

  function mailLink(query) {
    if (!query) return null;
    var a = node("a", { href: gmail(query), rel: "noopener noreferrer" }, "Latest in Gmail");
    return node("div", { class: "linkrow" }, a);
  }

  function clock(hm) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(hm || "");
    return m ? (+m[1] % 12 || 12) + ":" + m[2] + (+m[1] < 12 ? " AM" : " PM") : "";
  }

  /* Said once, above the page: what is wrong and what can be done about it. */
  function tell() {
    var box = el("web-notice"), mark = el("linkstate");
    if (!box || !mark || !kit) return;
    var n = readQueue().length, e = state.problem, text = "", act = null;
    if (e && e.code === "auth") {
      text = "GitHub no longer accepts the token saved on this device." + (n ? " " + plural(n, "change") + " will be saved once you set it up again." : "");
      act = ["Set up again", function () { forget(); }];
    } else if (e && n && (e.code === "denied" || e.code === "missing")) {
      text = "GitHub refused to save. This device's token needs Contents: read and write on the board's repository. " + plural(n, "change") + " kept on this device.";
      act = ["Try again", save];
    } else if (e && e.code === "shape") {
      text = "A saved file couldn't be read, so nothing is being saved over it.";
      act = ["Try again", function () { save(); }];
    } else if (Date.now() - syncedAt() > 40 * 3600000) {
      text = "The scheduled update last ran " + kit.when(new Date(syncedAt())) + ", so calls and the brief may be out of date.";
    }
    var key = text + (act ? act[0] : "");
    if (box.getAttribute("data-key") !== key) {
      box.setAttribute("data-key", key);
      box.className = "notice" + (text ? " on" : "");
      kit.swap(box, text ? [text, act ? kit.button(act[0], act[1]) : null] : null);
    }
    var waiting = plural(n, "change") + " waiting";
    mark.textContent = state.saving ? "Saving\u2026" : n ? (e && e.code === "offline" ? "Offline, " + waiting : waiting)
      : e && e.code === "offline" ? "Offline" : "Synced " + kit.time.format(new Date(state.loadedAt));
  }

  /* The brief the morning update writes: a few sentences to lead Today, and what is good to know under them.
     Today's plan itself is drawn by hub.js with the to-dos (plan(), below). */
  function drawBrief() {
    var h = kit.h, meta = base.meta || {}, sync = meta.sync || {}, plan = meta.dayplan || {}, fresh = plan.date === today();
    var lead = el("web-brief-lead"), text = (fresh && plan.summary) || sync.headline || "";
    var wrote = sync.lastRun ? kit.dayKey(new Date(sync.lastRun)) : "", old = !!wrote && wrote !== today();      // not written yet today: its "today" was another day
    lead.hidden = !text;
    kit.swap(lead, text ? [h("span", { class: "kicker" }, "Daily briefing" + (sync.lastRun ? " \u00b7 " + (old ? "last written " : "written ") + kit.when(new Date(sync.lastRun)) : "")), text] : null);

    var plain = function (label, say) { return h("li", null, h("div", { class: "plain" }, h("b", null, label), h("span", null, say))); };
    var soon = (sync.brief || []).filter(function (x) { return x && x.text && !(fresh && /^today$/i.test(x.label || "")); });
    var themes = (sync.themes || []).filter(function (x) { return x && x.text; }), shown = more.themes ? themes : themes.slice(0, 3);
    var waits = (sync.waitingLong || []).filter(Boolean), parts = [];
    if (soon.length) parts.push(h("h3", { class: "sub" }, fresh ? "Coming up" : old ? "From the last update" : "From the morning update"),
      h("ul", { class: "needs" }, soon.map(function (x) { return plain(old && /^today$/i.test(x.label || "") ? kit.dayLabel(wrote) : x.label || "", x.text); })));
    if (themes.length) {
      parts.push(h("h3", { class: "sub" }, "Where things stand"), h("ul", { class: "needs" }, shown.map(function (x) { return plain(x.name || "", x.text); })));
      if (themes.length > 3) parts.push(h("div", { class: "sortbtns" }, kit.button(more.themes ? "Show fewer" : "Show all " + themes.length, function () { more.themes = !more.themes; drawBrief(); })));
    }
    if (waits.length) {
      parts.push(h("h3", { class: "sub" }, "Waiting a long time"), h("ul", { class: "needs" }, waits.map(function (t) {
        return h("li", null, h("a", { href: "#followups" }, h("span", null, String(t))));
      })));
    }
    kit.swap(el("web-know"), parts.length ? parts : h("div", { class: "empty" }, "No brief has been written yet."));
    kit.swap(el("web-mail"), [h("span", null, "In Gmail:"), kit.link(gmail(P.mail.act), "Money and approvals"), kit.link(gmail(P.mail.unread), "All unread")]);
  }

  /* Today's to-dos in the order the morning update suggests, each with its time and reason. */
  function plan() {
    var p = (base.meta || {}).dayplan || {};
    return p.date !== today() ? [] : (p.items || []).filter(function (x) { return x && x.cardId; }).map(function (x) {
      return { cardId: x.cardId, note: [clock(x.start), x.mins ? x.mins + " min" : "", x.why].filter(Boolean).join(" \u00b7 ") };
    });
  }

  function dateRow(when, title, meta) {
    var h = kit.h;
    return h("li", { class: "daterow" }, h("div", { class: "when" }, when), h("div", { class: "main" }, h("div", { class: "title" }, title), meta ? h("div", { class: "meta" }, meta) : null));
  }

  function drawDates() {
    var list = (((base.meta || {}).sync || {}).deadlines || []).filter(function (d) { return d && d.date >= today(); });
    var shown = more.dates ? list : list.slice(0, 10);
    kit.swap(el("web-dates-body"), list.length ? kit.h("ul", { class: "rows" }, shown.map(function (d) { return dateRow(kit.dayLabel(d.date), d.label, d.who); }))
      : kit.h("div", { class: "empty" }, "No dates have been picked out yet."));
    kit.swap(el("web-dates-foot"), list.length > 10 ? kit.button(more.dates ? "Show fewer" : "Show all " + list.length, function () { more.dates = !more.dates; drawDates(); }) : null);
  }

  function linkCard(title, items) {
    var h = kit.h;
    return h("section", { class: "card" }, h("header", null, h("h2", null, title)), h("ul", { class: "rows" }, items.map(function (it) {
      return kit.row(kit.link(it[1], it[0]), it[2] || null, null);
    })));
  }

  function drawPlaces() {
    var hub = base.hub, h = kit.h;
    drawMoney();
    kit.swap(el("web-money"), (hub.money || []).map(function (c) { return linkCard(c.title, c.items); }));
    kit.swap(el("web-systems"), (hub.systems || []).map(function (s) { return kit.link(s[1], s[0]); }));
    el("web-cycle-lede").textContent = hub.cycleLede || "";
    el("web-money-lede").textContent = hub.moneyLede || "";

    el("web-programs-lede").textContent = hub.programsLede || "";
    el("web-income").hidden = !base.income.start;       // nothing copied yet: just the links
    document.querySelector('#fin-views [data-fin="expenses"]').hidden = !Array.isArray((base.spend || {}).rows);
    ["web-roster-tiles", "sec-rosters"].forEach(function (id) { el(id).hidden = !base.programs.rosters; });
    el("sec-registrations").hidden = !(base.programs.days || []).length;
    kit.swap(el("web-programs"), (hub.programs || []).map(function (c) { return linkCard(c.title, c.items); }));
  }

  /* The Board's categories, and the one a card gets from its project when it has none of its own */
  function cats() { return ((base.meta || {}).categories || {}).items || []; }
  function catsOf(card) {
    var p = card.project && (((base.meta || {}).projects || {}).items || []).filter(function (x) { return x && x.name === card.project; })[0];
    return p && p.cat ? [p.cat] : [];
  }

  /* ---- Money: the once-a-day copy of the balances in QuickBooks (data/money.json) ---- */

  function drawMoney() {
    var m = base.money || {}, h = kit.h, host = el("web-figures");
    if (!m.cash || !m.cards || !m.bills) { kit.swap(host, null); return; }
    var at = new Date(m.updatedAt), stale = Date.now() - at > 50 * 3600000, bills = m.bills, ages = bills.ages || [];
    var before = (m.days || []).filter(function (d) { return d.day <= plusDays(m.asOf, -7); }).pop();
    var since = function (now, then) {
      if (!before || then == null) return "";
      var d = Math.round(now - then);
      return (Math.abs(d) < 500 ? "about the same as " : (d > 0 ? "up " : "down ") + kit.short(Math.abs(d)) + " since ") + kit.showDate(before.day, false);
    };
    var late = ages.reduce(function (sum, a) { return a.key === "current" ? sum : sum + a.amount; }, 0);
    var tile = function (label, value, sub) {
      return h("div", { class: "tile" }, h("div", { class: "label" }, label), h("div", { class: "value" }, value), h("div", { class: "sub" }, sub || "\u00a0"));
    };
    var most = ages.reduce(function (top, a) { return Math.max(top, Math.abs(a.amount)); }, 0);
    kit.swap(host, [
      h("div", { class: stale ? "notice on" : "stamp" }, (stale ? "The daily QuickBooks update hasn't run since " : "From QuickBooks, ") + kit.showDate(kit.dayKey(at), false) + " at " + kit.time.format(at) + (stale ? ", so these figures may be out of date." : "")),
      h("div", { class: "board" },
        tile("Cash on hand", kit.short(m.cash.total), since(m.cash.total, before && before.cash) || plural(m.cash.accounts.length, "account")),
        tile("Card balance", kit.short(m.cards.owed), since(m.cards.owed, before && before.cards) || "owed on the club's cards"),
        tile("Bills to pay", kit.short(bills.total), since(bills.total, before && before.bills) || (bills.vendors ? plural(bills.vendors, "vendor") + " owed" : "")),
        tile("Past due", kit.short(late), late > 0 ? "part of the bills to pay" : "nothing past due")),
      h("div", { class: "grid" },
        h("section", { class: "card" }, h("header", null, h("h2", null, "Cash and cards"), h("span", { class: "aside" }, "Book balances")),
          h("ul", { class: "rows" }, m.cash.accounts.map(function (a) { return kit.row(a.name, null, kit.money(a.balance)); }).concat([
            kit.row("Total cash", null, h("strong", null, kit.money(m.cash.total))), kit.row("Credit cards", "Balance owed", kit.money(m.cards.owed))])),
          h("p", { class: "footnote" }, "These are QuickBooks balances, including anything dated ahead. The bank's own balance can differ until the account is reconciled.")),
        h("section", { class: "card" }, h("header", null, h("h2", null, "Bills to pay"), h("span", { class: "aside" }, "As of " + kit.showDate(m.asOf, false))),
          h("div", { class: "pad" }, h("ul", { class: "bars" }, ages.map(function (a) {
            return kit.barRow(a.key === "current" ? "Not yet due" : a.key.replace("-", "\u2013") + " days late", a.amount, most, a.key === "current" ? "" : /^(1|31)-/.test(a.key) ? "warn" : "bad");
          }))),
          h("ul", { class: "rows" }, kit.row("Total", null, h("strong", null, kit.money(bills.total)))),
          ages.some(function (a) { return a.amount < 0; }) ? h("p", { class: "footnote" }, "A minus figure is vendor credits that haven't been used yet.") : null))
    ]);
    kit.live.acct = { cash: m.cash.total, cardOwed: m.cards.owed };     // quoted beside the finance calls on Meetings
    kit.live.aging = { empty: !bills.total, total: bills.total };
    kit.meetings();
  }

  /* ---- Follow-ups: what other people said they would do, from every note, gathered by person ---- */

  var follow = { who: "", open: {}, all: {}, typing: "", older: false, hidden: 0 }, NOBODY = "nobody";
  function followSince() { var d = String(base.hub.followSince || ""); return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : ""; }

  /* A short name and a full one can be the same person (sameAs, in the private data); "TBD" is nobody yet. */
  function personKey(name) {
    var s = String(name || "").trim();
    if (!s || /^(tbd|tbc|unknown|none|n\/a|\?+)$/i.test(s)) return NOBODY;
    var first = s.toLowerCase().split(/[\s,+\/&(]+/)[0];
    return (base.hub.sameAs || {})[first] || first;
  }

  function followGroups() {
    var by = {}, notes = view("notes"), cards = view("cards"), late = today();
    // a fresh start: what was raised before the chosen day is left out, and counted, unless the older ones were asked for
    var since = follow.older ? "" : followSince(), hidden = 0;
    var before = function (day) { if (!since || !day || day >= since) return false; hidden++; return true; };
    var into = function (key, name, item) {
      var g = by[key] = by[key] || { key: key, name: "", items: [] };
      if (key === NOBODY) g.name = "Needs an owner";
      else if (!g.name || name.length < g.name.length) g.name = name;
      g.items.push(item);
    };
    Object.keys(notes).forEach(function (id) {
      var n = notes[id];
      ((n && n.actions) || []).forEach(function (a) {
        var raised = String((a && a.raised) || n.date || "").slice(0, 10);
        if (isOpen(a) && !before(raised)) into(personKey(a.owner), String(a.owner || "").trim(), { key: id + "/" + (a.id || a.text), noteId: id, note: n, a: a, text: String(a.text), due: a.due || "", raised: raised });
      });
    });
    Object.keys(cards).forEach(function (id) {
      var c = kit.cardOf(id, cards[id]), who = c.waitingOn.trim();
      if (c.status !== "waiting" || c.isNew || before(c.waitingSince.slice(0, 10))) return;
      into(who ? personKey(who) : "board", who || "On your Board", { key: "card/" + id, card: c, text: c.title, due: c.due, raised: c.waitingSince.slice(0, 10) });
    });
    follow.hidden = hidden;
    return Object.keys(by).map(function (k) {
      var g = by[k];
      g.late = g.items.filter(function (i) { return i.due && i.due < late; }).length;
      g.items.sort(function (x, y) { return (x.due || "9") !== (y.due || "9") ? ((x.due || "9") < (y.due || "9") ? -1 : 1) : x.raised > y.raised ? -1 : x.raised < y.raised ? 1 : 0; });
      return g;
    }).sort(function (x, y) { return (x.key === NOBODY) - (y.key === NOBODY) || y.items.length - x.items.length || (x.name < y.name ? -1 : 1); });
  }

  function names() {
    var seen = {};
    values(view("notes")).forEach(function (n) { ((n && n.actions) || []).forEach(function (a) {
      var k = personKey(a && a.owner), name = String((a && a.owner) || "").trim();
      if (k !== NOBODY && (!seen[k] || name.length < seen[k].length)) seen[k] = name;
    }); });
    return values(seen).filter(function (n) { return !P.me.test(n); }).sort();
  }

  function setAct(it, set, say, back) {
    change("notes", it.noteId, "act", { id: it.a.id || null, text: it.a.text, set: set });
    if (say) kit.toast(say, back ? function () { setAct(it, back, "Put back"); } : null);
  }
  function stopTyping() { follow.typing = ""; if (el("web-follow").contains(document.activeElement)) document.activeElement.blur(); }
  function giveTo(it, name) {
    stopTyping();
    setAct(it, { owner: name }, "Given to " + name, { owner: it.a.owner || "TBD" });
    drawFollow();
  }
  function makeMine(it) {
    var n = it.note;
    kit.addCard({ title: it.text, due: it.due, cats: n.cats, note: it.a.note, source: n.title, sourceUrl: n.url, raised: it.raised }).then(function () {
      setAct(it, { claimed: true }, "Added to your Board");
    }, function () { kit.toast("That couldn't be added. Try again."); });
  }

  function ownerPicker(it) {
    var h = kit.h;
    if (follow.typing === it.key) {
      var box = h("input", { type: "text", class: "whobox", "aria-label": "Who is doing this", placeholder: "Name", maxlength: 60 });
      var form = h("form", { class: "whoform" }, box, h("button", { type: "submit" }, "Save"));
      form.addEventListener("submit", function (ev) { ev.preventDefault(); if (box.value.trim()) giveTo(it, box.value.trim()); });
      box.addEventListener("keydown", function (ev) { if (ev.key === "Escape") { stopTyping(); drawFollow(); } });
      setTimeout(function () { box.focus(); }, 0);
      return form;
    }
    var pick = h("select", { class: "whopick", "aria-label": "Give to: " + it.text }, h("option", { value: "" }, "Give to\u2026"), names().map(function (n) { return h("option", { value: n }, n); }),
      h("option", { value: "+" }, "Someone else\u2026"));
    pick.addEventListener("change", function () {
      var to = pick.value;
      pick.blur();
      if (to === "+") { follow.typing = it.key; drawFollow(); } else if (to) giveTo(it, to);
    });
    return pick;
  }

  function followRow(it, unowned) {
    var h = kit.h, box, name = h("button", { class: "cardname", type: "button" }, it.text), t = today(), end = [];
    if (it.card) {
      box = kit.tick(it.card);
      name.addEventListener("click", function () { kit.openCard(it.card.id); });
    } else {
      box = h("input", { type: "checkbox", class: "tick", "aria-label": "Done: " + it.text });
      box.addEventListener("change", function () { setAct(it, { done: true, doneAt: new Date().toISOString() }, "Done", { done: false, doneAt: null }); });
      name.setAttribute("aria-expanded", follow.open[it.key] ? "true" : "false");
      name.addEventListener("click", function () { follow.open[it.key] = !follow.open[it.key]; drawFollow(); });
    }
    if (it.due) end.push(h("span", { class: "pill" + (it.due < t ? " bad" : it.due === t ? " warn" : "") }, it.due < t ? plural(Math.round((Date.parse(t) - Date.parse(it.due)) / 86400000), "day") + " late" : it.due === t ? "Today" : "Due " + kit.showDate(it.due, false)));
    if (unowned) end.push(ownerPicker(it));
    var from = it.card ? "On your Board" + (it.raised ? ", waiting since " + kit.showDate(it.raised, false) : "")
      : [it.raised ? kit.showDate(it.raised, false) : "", callName(it.note.title)].filter(Boolean).join(" \u00b7 ");
    var more = !it.card && follow.open[it.key] ? h("div", { class: "followmore" }, it.a.note ? h("p", null, it.a.note) : null,
      h("div", { class: "sortbtns" }, kit.button("Make mine", function () { makeMine(it); }),
        kit.button("Not needed", function () { setAct(it, { archived: true, archivedAt: new Date().toISOString() }, "Removed", { archived: false, archivedAt: null }); }),
        unowned ? null : ownerPicker(it), /^https:/.test(it.note.url || "") ? kit.link(it.note.url, "Open the notes") : null)) : null;
    return h("li", { class: "todo" }, box, h("div", { class: "main" }, name, h("div", { class: "meta" }, from), more), h("div", { class: "end" }, end));
  }

  function copyList(g) {
    var text = (g.key === NOBODY ? "Needs an owner" : g.name + ", open items") + " (" + kit.showDate(today(), false) + ")\n" +
      g.items.map(function (i) { return "- " + i.text + (i.due ? " (due " + kit.showDate(i.due, false) + ")" : ""); }).join("\n");
    var no = function () { kit.toast("This browser wouldn't copy the list."); };
    if (!navigator.clipboard) { no(); return; }
    navigator.clipboard.writeText(text).then(function () { kit.toast("Copied " + plural(g.items.length, "item")); }, no);
  }

  function drawFollow() {
    var host = el("web-follow"), h = kit.h, focus = document.activeElement;
    if (host.contains(focus) && /^(SELECT|INPUT)$/.test(focus.tagName) && focus.type !== "checkbox") return;     // a name is being picked
    var groups = followGroups(), total = groups.reduce(function (n, g) { return n + g.items.length; }, 0);
    if (follow.who && !groups.some(function (g) { return g.key === follow.who; })) follow.who = "";
    var chip = function (key, label, n) {
      var b = h("button", { class: "chip", type: "button", "aria-pressed": follow.who === key ? "true" : "false" }, label + " ", h("span", null, String(n)));
      b.addEventListener("click", function () { follow.who = follow.who === key ? "" : key; drawFollow(); });
      return b;
    };
    kit.swap(el("follow-chips"), total ? [chip("", "Everyone", total)].concat(groups.map(function (g) { return chip(g.key, g.name, g.items.length); })) : null);
    var since = followSince(), older = follow.older && since
      ? h("p", { class: "footnote follownote" }, "Showing the older follow-ups too.", kit.button("Hide them again", function () { follow.older = false; drawFollow(); }))
      : follow.hidden ? h("p", { class: "footnote follownote" }, plural(follow.hidden, "older follow-up") + ", raised before " + kit.showDate(since, false) + (follow.hidden === 1 ? ", is hidden." : ", are hidden."),
        kit.button("Show them", function () { follow.older = true; drawFollow(); })) : null;
    if (!total) {
      kit.swap(host, [h("section", { class: "card wide" }, h("div", { class: "empty" }, follow.hidden ? "Nothing open has been raised since " + kit.showDate(since, false) + "." : "Nobody owes you anything right now.")), older]);
      return;
    }
    kit.swap(host, groups.filter(function (g) { return !follow.who || g.key === follow.who; }).map(function (g) {
      var unowned = g.key === NOBODY, cap = unowned ? 8 : 5, one = !!follow.who, all = one || follow.all[g.key], n = g.items.length;
      return h("section", { class: "card" + (one || unowned ? " wide" : "") },
        h("header", null, h("h2", null, g.name), h("span", { class: "aside" }, (g.late ? g.late + " late, " : "") + n + " open")),
        h("ul", { class: "rows" }, (all ? g.items : g.items.slice(0, cap)).map(function (it) { return followRow(it, unowned); })),
        h("footer", null, kit.button("Copy list", function () { copyList(g); }),
          !one && n > cap ? kit.button(all ? "Show fewer" : "Show all " + n, function () { follow.all[g.key] = !all; drawFollow(); }) : null));
    }).concat([older]));
  }

  /* What the search box finds in the parts only this version has. */
  function find(fits, leave) {
    var out = [];
    followGroups().forEach(function (g) {
      g.items.forEach(function (it) {
        if (it.card || !fits(it.text, g.name, it.a.note, it.note.title)) return;       // a waiting to-do is found as a to-do
        out.push({ kind: "Follow-ups", title: it.text, meta: [g.name, it.raised ? kit.showDate(it.raised, false) : "", callName(it.note.title)].filter(Boolean).join(" \u00b7 "),
          run: function () { follow.who = g.key; leave("followups"); drawFollow(); } });
      });
    });
    ((((base.meta || {}).sync || {}).deadlines) || []).forEach(function (d) {
      if (d && d.date >= today() && fits(d.label, d.who)) out.push({ kind: "Dates ahead", title: d.label, meta: kit.dayLabel(d.date) + (d.who ? " \u00b7 " + d.who : ""), run: function () { leave("today"); } });
    });
    return out;
  }

  function drawDevice() {
    kit.swap(el("devicebar"), kit.button("Lock this device", function () { drop(sessionStorage, OPEN); location.reload(); }));
  }

  var drawing = null;
  function draw() {                                   // several files can land together: draw once
    if (!kit || drawing) return;
    drawing = setTimeout(function () { drawing = null; drawBrief(); drawDates(); drawPlaces(); drawFollow(); kit.today(); feedAll(); }, 0);
  }

  function ready(k) {
    kit = k;
    drawDevice();
    draw();
    tell();
    var look = function () {
      if (document.visibilityState !== "visible") return;
      if (today() !== kit.live.today && !kit.live.cards.editing && !kit.live.proj.editing) { location.reload(); return; }   // left open overnight
      if (Date.now() - state.loadedAt > 60000) refresh().catch(function () { /* said by tell() */ });
    };
    document.addEventListener("visibilitychange", look);
    window.addEventListener("online", function () { save(); look(); });
    window.addEventListener("offline", function () { state.problem = fault("offline"); tell(); });
    window.addEventListener("storage", function (ev) { if (ev.key === QUEUE) { emit("cards"); emit("hub-projects"); emit("notes"); emit("hub-planning"); emit("hub-runs"); } });
    setInterval(function () { look(); tell(); }, 300000);
    if (readQueue().length) save();
  }

  /* ==========================================================================
     6. The lock
     ========================================================================== */

  function lockKey(pass, salt) {
    return crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]).then(function (k) {
      return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: salt, iterations: 600000 }, k, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    });
  }
  function getLock() { try { return JSON.parse(localStorage.getItem(LOCK) || "null"); } catch (e) { return null; } }
  function openLock(pass) {
    var l = getLock();
    return lockKey(pass, fromB64(l.salt)).then(function (k) { return crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(l.iv) }, k, fromB64(l.ct)); })
      .then(function (b) { return new TextDecoder().decode(b); });
  }
  function saveLock(tok, pass) {
    var salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    return lockKey(pass, salt).then(function (k) { return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, k, new TextEncoder().encode(tok)); })
      .then(function (ct) { localStorage.setItem(LOCK, JSON.stringify({ salt: toB64(salt), iv: toB64(iv), ct: toB64(new Uint8Array(ct)) })); });
  }
  /* Forget the token on this device. Changes that are still waiting stay, and go up after the next set-up. */
  function forget() { drop(localStorage, LOCK); drop(localStorage, OLD_TOKEN); drop(sessionStorage, OPEN); location.reload(); }

  function gate(kids) { var form = el("gate-form"); form.replaceChildren(); form.append.apply(form, kids.filter(Boolean)); }
  function field(id, label, ac) { return node("div", { class: "field" }, node("label", { for: id }, label), node("input", { id: id, type: "password", autocomplete: ac, required: true })); }
  function heading() { return [node("img", { src: "crest.png", alt: "", width: 64, height: 64 }), node("h1", {}, "DUSC hub")]; }
  function goButton(text) { return node("button", { class: "button primary", type: "submit", id: "gate-go" }, text); }

  function ask(wrong) {
    var locked = !!getLock(), old = read(localStorage, OLD_TOKEN);
    document.body.classList.add("locked");
    var say = node("p", { class: "wrong", role: "alert" }, wrong || "");
    var busy = function (text) { el("gate-go").disabled = true; el("gate-go").textContent = text; say.textContent = ""; };
    var no = function (text) { say.textContent = text; el("gate-go").disabled = false; el("gate-go").textContent = locked ? "Unlock" : "Save and open"; };

    if (locked) {
      var again = node("button", { class: "plainbtn", type: "button" }, "Forgot it? Set this device up again");
      again.addEventListener("click", function () {
        if (window.confirm("This removes the saved token from this browser, for the Action Board too. You'll need your GitHub token to set it up again.")) forget();
      });
      gate(heading().concat([node("p", {}, "Enter your passcode. It's the one you use for the Action Board on this device."), say, field("gate-pass", "Passcode", "current-password"), goButton("Unlock"), again]));
    } else {
      gate(heading().concat([node("p", {}, old ? "Choose a passcode for this device." : "Set up this device once: paste your GitHub token and choose a passcode. After that you only type the passcode."), say,
        old ? null : field("gate-token", "GitHub token", "off"), field("gate-pass", "New passcode, 8 or more characters", "new-password"), field("gate-again", "The passcode again", "new-password"), goButton("Save and open")]));
    }
    var first = el("gate-token") || el("gate-pass");
    if (first && window.matchMedia("(hover: hover)").matches) first.focus();

    el("gate-form").onsubmit = function (ev) {
      ev.preventDefault();
      var pass = el("gate-pass").value;
      if (locked) {
        busy("Unlocking\u2026");
        openLock(pass).then(enter, function () { no("That isn't the passcode for this device."); el("gate-pass").select(); });
        return;
      }
      var tok = old || el("gate-token").value.trim();
      if (!tok) { no("Paste your GitHub token first."); return; }
      if (pass.length < 8) { no("Use at least 8 characters for the passcode."); return; }
      if (pass !== el("gate-again").value) { no("The two passcodes don't match."); return; }
      busy("Checking\u2026");
      api("/contents/data/meta.json?ref=" + BRANCH, { token: tok }).then(function () {
        return saveLock(tok, pass).then(function () { drop(localStorage, OLD_TOKEN); return enter(tok); }, function () { no("This browser blocks storage, so it can't keep a passcode."); });
      }, function (e) {
        if (old && e.code === "auth") drop(localStorage, OLD_TOKEN);
        no(e.code === "offline" ? "Couldn't reach GitHub. Check your connection."
          : "GitHub didn't accept that token for the board's repository. It needs Contents: read and write on it.");
      });
    };
  }

  function stuck(text, label, action) {
    var b = node("button", { class: "button primary", type: "button" }, label);
    b.addEventListener("click", action);
    gate(heading().concat([node("p", { class: "wrong", role: "alert" }, text), b]));
  }

  function enter(tok) {
    token = tok;
    try { sessionStorage.setItem(OPEN, tok); } catch (e) { /* asked again next time */ }
    gate(heading().concat([node("p", { role: "status" }, "Opening\u2026")]));
    return loadAll().then(start, function (e) {
      if (e.code === "auth") stuck("GitHub no longer accepts the token saved on this device.", "Set up again", forget);
      else if (e.code === "missing" || e.code === "denied") stuck("This device's token can't open the hub's data.", "Set up again", forget);
      else if (e.code === "shape") stuck("The hub's saved data couldn't be read.", "Try again", function () { enter(tok); });
      else stuck(e.code === "limit" ? "GitHub is asking for a pause. Try again in a few minutes." : "Couldn't reach GitHub. Check your connection.", "Try again", function () { enter(tok); });
    });
  }

  /* { "re": "^ops", "flags": "i" } -> /^ops/i */
  function revive(v) {
    if (Array.isArray(v)) return v.map(revive);
    if (!v || typeof v !== "object") return v;
    if (typeof v.re === "string") return new RegExp(v.re, v.flags || "");
    var out = {};
    Object.keys(v).forEach(function (k) { out[k] = revive(v[k]); });
    return out;
  }

  function start() {
    P = revive(base.hub.settings);
    window.HUB_PRIVATE = P;
    window.HUB_WEB = { mailLink: mailLink, ready: ready, cats: cats, catsOf: catsOf, find: find, plan: plan, spendFrom: function () { return (base.spend || {}).from || ""; } };
    window.claude = { use: function (what) { return Promise.resolve(what === "db" ? db : what === "mcp" ? mcp : null); } };
    var s = node("script", { src: HUB_JS });
    s.onload = function () { document.body.classList.remove("locked"); };
    s.onerror = function () { stuck("The page didn't finish loading.", "Try again", function () { location.reload(); }); };
    document.body.append(s);
  }

  document.addEventListener("DOMContentLoaded", function () {
    var open = read(sessionStorage, OPEN);
    if (open) enter(open);
    else ask();
  });
})();
