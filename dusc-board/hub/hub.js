/* DUSC hub: page logic. Built from the hub's own files; web.js unlocks it and brings the data. */
(function () {
  "use strict";

  var PRIVATE = window.HUB_PRIVATE;                      // the club's own settings, read after unlocking


  /* The version outside Claude (web/) sets this before it loads the file. It has the club's saved data
     but none of the connectors, so the lookups that need them are left out. */
  var WEB = (typeof window !== "undefined" && window.HUB_WEB) || null;
  var LISTS = typeof document !== "undefined" && !!document.getElementById("view-board");   // to-dos, projects and ticked steps: on the web only, so there is one list
  var ON_WEB = "https://kushalpatel-dusc.github.io/dusc-board/hub/#";
  var SPAN = WEB ? "two weeks" : "four weeks";           // how far ahead the calls are known

  var CONFIG = {
    timeZone: "America/New_York",
    fiscalStartMonth: 6,                                 // the fiscal year starts in June
    exportFolderId: PRIVATE.exportFolderId,              // Drive folder the daily PlayMetrics export lands in
    exportDays: 7,                                       // how many daily payment summaries to add up
    mailPage: 12,
    books: "Intuit QuickBooks",
    mail: "Gmail",
    cal: "Google Calendar",
    drive: "Google Drive",
    docs: "Claude Docs",

    workflowSheet: PRIVATE.workflowSheet,                // the finance steps sheet: steps, owners, frequency
    workflowTab: PRIVATE.workflowTab,
    me: PRIVATE.sheetMe,                                 // how that sheet names the person this hub belongs to
    cycleDays: 42,                                       // how far ahead the cycle calendar looks
    rhythm: PRIVATE.rhythm
  };

  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  /* ==========================================================================
     1. Reading what the connectors return. No DOM in this part.
     ========================================================================== */

  function num(v) {
    if (typeof v === "number") return isFinite(v) ? v : 0;
    if (typeof v === "string") {
      var n = parseFloat(v.replace(/[$,\s]/g, ""));
      return isFinite(n) ? n : 0;
    }
    return 0;
  }

  function isDay(s) { return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s); }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  /* A connector may wrap its answer; find the object that actually holds `key`. */
  function shaped(payload, key) {
    var tries = [payload, payload && payload.details, payload && payload.data, payload && payload.result];
    for (var i = 0; i < tries.length; i++) {
      if (tries[i] && typeof tries[i] === "object" && key in tries[i]) return tries[i];
    }
    return payload && typeof payload === "object" ? payload : {};
  }

  /* Drive hands text files back lightly Markdown-escaped (Program\_Name) with trailing spaces. */
  function unescapeText(text) {
    return String(text == null ? "" : text).replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, "$1");
  }

  function splitCsvLine(line) {
    var out = [], cur = "", quoted = false;
    for (var i = 0; i < line.length; i++) {
      var ch = line.charAt(i);
      if (quoted) {
        if (ch === '"') {
          if (line.charAt(i + 1) === '"') { cur += '"'; i++; } else { quoted = false; }
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === ",") {
        out.push(cur.trim()); cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }

  /* CSV text -> array of records keyed by the lower-cased header row. */
  function csvRecords(text) {
    var lines = unescapeText(text).split(/\r?\n/);
    var rows = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/\s+$/, "");
      if (line) rows.push(splitCsvLine(line));
    }
    if (!rows.length) return [];
    var head = rows[0].map(function (s) { return s.toLowerCase(); });
    return rows.slice(1).map(function (r) {
      var o = {};
      head.forEach(function (k, j) { o[k] = r[j] == null ? "" : r[j]; });
      return o;
    });
  }

  /* Roster_Summary_<date>.csv: one row per team, counts only. */
  function parseRoster(text) {
    var teams = [], asOf = "";
    csvRecords(text).forEach(function (r) {
      if (!r.team) return;
      if (isDay(r.as_of) && r.as_of > asOf) asOf = r.as_of;
      teams.push({
        team: r.team,
        group: r.group || "Other",
        invited: num(r.invited),
        accepted: num(r.accepted),
        declined: num(r.declined),
        pending: num(r.pending),
        returning: num(r.returning),
        fresh: num(r["new"]),
        min: num(r.roster_min),
        max: num(r.roster_max)
      });
    });
    return { asOf: asOf, teams: teams };
  }

  /* Financial_Summary_<date>.csv: a row naming the program, then its Payments, Service Fees
     and Registrations Total rows. Returns one record per program for that day. */
  function parseFinancial(text) {
    var programs = [], cur = null;
    csvRecords(text).forEach(function (r) {
      if (r.program_name) {
        cur = { program: r.program_name, payments: 0, collected: 0, refunds: 0, fees: 0, net: 0, hasTotal: false };
        programs.push(cur);
      }
      var type = (r.type || "").toLowerCase();
      if (!cur || !type) return;
      if (type === "payments") cur.payments += num(r.count);
      if (type.indexOf("total") !== -1) {
        cur.collected = num(r.revenue); cur.refunds = num(r.refunds); cur.fees = num(r.fees); cur.net = num(r.net);
        cur.hasTotal = true;
      } else if (!cur.hasTotal) {
        cur.collected += num(r.revenue); cur.refunds += num(r.refunds); cur.fees += num(r.fees); cur.net += num(r.net);
      }
    });
    return programs;
  }

  /* accounts_search for Bank and Credit Card accounts. A card that is owed reads negative. */
  function parseAccounts(payload) {
    var p = shaped(payload, "items");
    var items = Array.isArray(p.items) ? p.items.filter(function (a) { return a && a.active !== false; }) : [];
    var ids = {}, parents = {};
    items.forEach(function (a) {
      ids[String(a.id)] = true;
      if (a.parent && a.parent.id != null) parents[String(a.parent.id)] = true;
    });
    var out = { banks: [], cash: 0, cardOwed: 0, cards: 0, count: items.length, cardNames: {} };
    items.forEach(function (a) {
      var isTop = !(a.parent && a.parent.id != null && ids[String(a.parent.id)]);
      var isLeaf = !parents[String(a.id)];
      var own = num(a.current_balance);
      var whole = a.current_balance_with_sub_accounts != null ? num(a.current_balance_with_sub_accounts) : own;
      if (a.type === "Bank") {
        if (isTop) out.cash += whole;              // top-level accounts carry their sub-accounts
        if (isLeaf && own !== 0) out.banks.push({ name: String(a.name || ""), kind: spaced(a.sub_type), balance: own });
      } else if (a.type === "Credit Card") {
        out.cardNames[String(a.id)] = String(a.name || "");   // a card each, under the one statement account
        if (isTop) out.cardOwed += -whole;
        if (isLeaf) out.cards++;
      }
    });
    out.banks.sort(function (x, y) { return y.balance - x.balance; });
    return out;
  }

  /* transactions_search, with lines: what was spent. A bill counts when it is entered, a purchase when it is made;
     a vendor credit or a card refund counts against them. */
  function parseSpend(payload) {
    var given = shaped(payload, "parsed").parsed;        // the web version's copy is already in this form
    if (given && Array.isArray(given.rows)) return given;
    var p = shaped(payload, "items"), items = Array.isArray(p.items) ? p.items : [];
    return { more: !!p.next_cursor, rows: items.filter(function (t) { return t && !t.voided && t.txn_date; }).map(function (t) {
      var sign = t.type === "VendorCredit" || /credit$/i.test(t.subtype || "") ? -1 : 1, lines = Array.isArray(t.lines) ? t.lines : [], cats = {}, said = "";
      lines.forEach(function (l) {
        var name = String((l && l.account && l.account.name) || (l && l.item && l.item.name) || "No category");
        cats[name] = (cats[name] || 0) + sign * num(l && l.amount);
        if (!said && l && l.description) said = String(l.description);
      });
      if (!lines.length) cats["No category"] = sign * num(t.total);
      return { id: String(t.id), type: String(t.type || ""), day: String(t.txn_date).slice(0, 10), payee: String((t.contact && t.contact.name) || ""), amount: sign * num(t.total),
        from: String((t.account && t.account.name) || ""), fromId: String((t.account && t.account.id) || ""), what: said || String(t.memo || ""), cats: cats };
    }) };
  }

  function spaced(s) { return String(s || "").replace(/([a-z])([A-Z])/g, "$1 $2"); }

  /* reports_run AgedPayables: one row per vendor, one money column per age bucket, then Total. */
  function parseAging(payload) {
    var p = shaped(payload, "rows");
    var cols = Array.isArray(p.columns) ? p.columns.filter(Boolean) : [];
    var rows = Array.isArray(p.rows) ? p.rows.filter(Boolean) : [];
    var totals = Array.isArray(p.totals) ? p.totals.filter(Boolean) : [];
    var money = cols.filter(function (c) { return c.type === "Money"; });
    var totalCol = money.filter(isTotalCol)[0] || null;
    var buckets = money.filter(function (c) { return c !== totalCol; });
    function isGrand(r) { return r.kind === "Summary" && (r.group === "GrandTotal" || /^total$/i.test(String(r.label || ""))); }
    function val(r, c) { return r && r.values && c ? num(r.values[c.key]) : 0; }
    function rowTotal(r) {
      if (totalCol) return val(r, totalCol);
      return buckets.reduce(function (s, c) { return s + val(r, c); }, 0);
    }
    var vendors = rows.filter(function (r) { return r.kind === "Data"; }).map(function (r) {
      var oldest = "";
      buckets.forEach(function (c) { if (val(r, c) > 0) oldest = c.key; });
      return { name: String(r.label || ""), total: rowTotal(r), oldest: oldest };
    });
    var grand = totals.filter(isGrand)[0] || rows.filter(isGrand)[0] || null;
    var out = {
      asOf: p.meta && p.meta.period && isDay(p.meta.period.end) ? p.meta.period.end : "",
      empty: !!(p.meta && p.meta.no_data) || (!vendors.length && !grand),
      buckets: buckets.map(function (c) {
        var v = grand ? val(grand, c) : vendors.length ? rows.filter(function (r) { return r.kind === "Data"; })
          .reduce(function (s, r) { return s + val(r, c); }, 0) : 0;
        return { key: c.key, current: c.col_key === "current" || /current/i.test(c.key), value: v };
      }),
      total: grand ? rowTotal(grand) : vendors.reduce(function (s, v) { return s + v.total; }, 0),
      vendors: vendors
    };
    out.late = out.buckets.reduce(function (s, b) { return b.current ? s : s + b.value; }, 0);
    return out;
  }

  function isTotalCol(c) { return c.col_key === "total" || /^total$/i.test(String(c.key || "")); }

  /* reports_profit_and_loss, split by month: money columns per month, then Total. */
  function parsePnl(payload) {
    var p = shaped(payload, "rows");
    var cols = Array.isArray(p.columns) ? p.columns.filter(Boolean) : [];
    var rows = Array.isArray(p.rows) ? p.rows.filter(Boolean) : [];
    var totals = Array.isArray(p.totals) ? p.totals.filter(Boolean) : [];
    var money = cols.filter(function (c) { return c.type === "Money"; });
    var totalCol = money.filter(isTotalCol)[0] || null;
    if (!totalCol && money.length === 1) totalCol = money[0];
    var monthCols = money.filter(function (c) { return c !== totalCol; });

    function top(group) {
      function hit(r) { return r.kind === "Summary" && r.level === 0 && r.group === group; }
      return totals.filter(hit)[0] || rows.filter(hit)[0] || null;
    }
    function val(r, c) { return r && r.values && c ? num(r.values[c.key]) : 0; }
    function whole(r) {
      if (!r) return 0;
      if (totalCol) return val(r, totalCol);
      return monthCols.reduce(function (s, c) { return s + val(r, c); }, 0);
    }
    function lines(group) {
      return rows.filter(function (r) {
        return r.level === 1 && r.group === group && (r.kind === "Summary" || r.kind === "Data");
      }).map(function (r) {
        return { label: tidyAccount(r.label), value: whole(r) };
      }).filter(function (x) { return x.value !== 0; })
        .sort(function (a, b) { return b.value - a.value; });
    }

    var inc = top("Income"), exp = top("Expenses"), net = top("NetIncome") || top("NetOperatingIncome");
    var period = p.meta && p.meta.period ? p.meta.period : {};
    return {
      start: isDay(period.start) ? period.start : "",
      end: isDay(period.end) ? period.end : "",
      basis: p.meta && typeof p.meta.basis === "string" ? p.meta.basis : "",
      empty: !!(p.meta && p.meta.no_data) || (!inc && !exp),
      months: monthCols.map(function (c) {
        return { key: String(c.key || ""), revenue: val(inc, c), expenses: val(exp, c), net: net ? val(net, c) : val(inc, c) - val(exp, c) };
      }),
      revenue: whole(inc),
      expenses: whole(exp),
      net: net ? whole(net) : whole(inc) - whole(exp),
      income: lines("Income"),
      spend: lines("Expenses")
    };
  }

  /* "Total 123456 Ticket Sales" -> "Ticket Sales" */
  function tidyAccount(label) {
    return String(label || "").replace(/^Total\s+/i, "").replace(/^\d{3,}\s+/, "");
  }

  /* The i-th month of a fiscal year that starts on `start` (YYYY-MM-DD). */
  function monthAt(start, i) {
    var m = /^(\d{4})-(\d{2})/.exec(String(start || ""));
    if (!m) return null;
    var index = (+m[1]) * 12 + (+m[2] - 1) + i;
    var y = Math.floor(index / 12), mo = index % 12 + 1;
    var last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    return { year: y, month: mo, label: MONTHS[mo - 1], end: y + "-" + pad2(mo) + "-" + pad2(last) };
  }

  function fiscalStart(today) {
    var m = /^(\d{4})-(\d{2})/.exec(String(today || ""));
    if (!m) return "";
    var y = +m[1], mo = +m[2];
    return (mo >= CONFIG.fiscalStartMonth ? y : y - 1) + "-" + pad2(CONFIG.fiscalStartMonth) + "-01";
  }

  /* Gmail search_threads, summary view: the latest message stands for the thread. */
  function parseThreads(payload) {
    var p = shaped(payload, "threads");
    var list = Array.isArray(p.threads) ? p.threads.filter(Boolean) : [];
    return list.map(function (t) {
      var msgs = Array.isArray(t.messages) ? t.messages.filter(Boolean) : [];
      var m = msgs[msgs.length - 1] || {};
      var from = String(m.sender || "");
      (Array.isArray(m.addressDisplayNames) ? m.addressDisplayNames : []).forEach(function (n) {
        if (n && n.displayName && n.emailAddress === m.sender) from = String(n.displayName);
      });
      var labels = Array.isArray(m.labelIds) ? m.labelIds : [];
      return {
        subject: String(m.subject || "(no subject)"),
        from: from,
        date: String(m.date || ""),
        snippet: String(m.snippet || ""),
        unread: labels.indexOf("UNREAD") !== -1,
        count: num(t.messageCount) || msgs.length,
        url: String(t.viewUrl || m.viewUrl || "")
      };
    });
  }

  /* Google Calendar list_events. */
  function parseEvents(payload) {
    var p = shaped(payload, "events");
    var list = Array.isArray(p.events) ? p.events.filter(Boolean) : [];
    return list.map(function (e) {
      var s = e.start || {}, en = e.end || {};
      var people = Array.isArray(e.attendees) ? e.attendees.filter(Boolean) : [];
      var me = people.filter(function (a) { return a.self; })[0];
      return {
        title: String(e.summary || "(no title)"),
        allDay: !s.dateTime,
        start: String(s.dateTime || s.date || ""),
        end: String(en.dateTime || en.date || ""),
        reply: me ? String(me.responseStatus || "") : "",
        cancelled: e.status === "cancelled",
        people: people.length,
        others: people.filter(function (a) { return !a.self; }).map(function (a) {
          return String(a.displayName || prettyName(a.email));
        }).filter(Boolean),
        series: String(e.recurringEventId || "").replace(/_R\d{8}T\d{6}Z?$/, ""),
        desc: String(e.description || ""),
        url: String(e.htmlLink || ""),
        join: String(e.conferenceUrl || "")
      };
    }).filter(function (e) { return e.start && !e.cancelled; });
  }

  /* Drive search_files. */
  function parseFiles(payload) {
    var p = shaped(payload, "files");
    var list = Array.isArray(p.files) ? p.files.filter(Boolean) : [];
    return list.filter(function (f) { return f.id && !f.trashed; }).map(function (f) {
      var day = /(\d{4})[-\/](\d{2})[-\/](\d{2})/.exec(String(f.title || ""));
      var target = f.shortcutDetails && f.shortcutDetails.targetFileId;   // a shortcut points at the real file
      return {
        id: String(f.id), title: String(f.title || ""), day: day ? day[1] + "-" + day[2] + "-" + day[3] : "",
        modified: String(f.modifiedTime || ""), url: String(f.viewUrl || ""), readId: String(target || f.id)
      };
    });
  }

  function fileText(payload) {
    var p = shaped(payload, "fileContent");
    return typeof p.fileContent === "string" ? p.fileContent : "";
  }

  /* ---- Calendar-day arithmetic on YYYY-MM-DD strings ---- */

  function dayParts(day) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ""));
    return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
  }

  function mkDay(y, m, d) { return y + "-" + pad2(m) + "-" + pad2(d); }

  function shiftDay(day, n) {
    var p = dayParts(day);
    if (!p) return "";
    var d = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
    return mkDay(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  /* 0 = Sunday ... 6 = Saturday */
  function weekday(day) {
    var p = dayParts(day);
    return p ? new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay() : -1;
  }

  function ordinal(n) {
    var tail = n % 100;
    if (tail >= 11 && tail <= 13) return n + "th";
    return n + (["th", "st", "nd", "rd"][n % 10] || "th");
  }

  var LANE_ORDER = ["payroll", "ap", "cards", "close", "tax"];
  var WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  /* A weekday the banks are closed, by the Federal Reserve's rule: a holiday that falls on a Sunday is kept
     on the Monday, and one that falls on a Saturday is not moved. Gives the holiday's name, or "". */
  function bankHoliday(day) {
    var p = dayParts(day), wd = weekday(day);
    if (!p || wd === 0 || wd === 6) return "";
    var fixed = { "1-1": "New Year's Day", "6-19": "Juneteenth", "7-4": "Independence Day", "11-11": "Veterans Day", "12-25": "Christmas Day" };
    if (fixed[p.m + "-" + p.d]) return fixed[p.m + "-" + p.d];
    var nth = Math.ceil(p.d / 7);                                  // the first, second, third ... of its weekday in the month
    if (wd === 1) {
      var before = dayParts(shiftDay(day, -1));
      if (fixed[before.m + "-" + before.d]) return fixed[before.m + "-" + before.d] + " (observed)";
      if (p.m === 1 && nth === 3) return "Martin Luther King Jr. Day";
      if (p.m === 2 && nth === 3) return "Presidents' Day";
      if (p.m === 5 && dayParts(shiftDay(day, 7)).m === 6) return "Memorial Day";
      if (p.m === 9 && nth === 1) return "Labor Day";
      if (p.m === 10 && nth === 2) return "Columbus Day";
    }
    return wd === 4 && p.m === 11 && nth === 4 ? "Thanksgiving Day" : "";
  }
  function isWorkingDay(day) { var wd = weekday(day); return wd !== 0 && wd !== 6 && !bankHoliday(day); }
  /* n working days before a day. With 0: the day itself, or the working day before it. */
  function workingDayBack(day, n) {
    while (!isWorkingDay(day)) day = shiftDay(day, -1);
    for (; n > 0; n--) { day = shiftDay(day, -1); while (!isWorkingDay(day)) day = shiftDay(day, -1); }
    return day;
  }
  function whyMoved(day) { return "the " + ordinal(+day.slice(8)) + " is " + (bankHoliday(day) || "a " + WEEKDAY_NAMES[weekday(day)]); }

  /* One round of a cycle: the payroll for one pay day, one week's payables, one card statement, one month's close.
     `from` is the day work on it starts and `due` the day it has to be finished. `key` names it where its ticks are kept. */
  var RUN_LEAD = 2;                                                // a weekly run is worked on from two days before its day
  function cycleRuns(kind, today, r) {
    var t = dayParts(today), out = [], i;
    var month = function (off) { var index = t.y * 12 + t.m - 1 + off; return { y: Math.floor(index / 12), m: index % 12 + 1 }; };
    if (kind === "payroll") {
      for (i = -2; i <= 2; i++) (function (a) {
        var last = new Date(Date.UTC(a.y, a.m, 0)).getUTCDate();
        r.payDays.forEach(function (d) {
          var set = mkDay(a.y, a.m, d === "last" ? last : d), pay = workingDayBack(set, 0);
          out.push({ key: set, from: workingDayBack(pay, r.payrollLead), due: pay });
        });
      })(month(i));
    } else if (kind === "weekly") {
      var next = shiftDay(today, (r.payablesWeekday - weekday(today) + 7) % 7);
      for (i = -4; i <= 2; i++) out.push({ key: shiftDay(next, 7 * i), from: shiftDay(next, 7 * i - RUN_LEAD), due: shiftDay(next, 7 * i) });
    } else {
      for (i = -6; i <= 1; i++) (function (a, b) {
        out.push(kind === "cards" ? { key: a.y + "-" + pad2(a.m), from: mkDay(a.y, a.m, r.cardClose), due: mkDay(b.y, b.m, r.cardDetailsDue), year: a.y, month: a.m }
          : { key: a.y + "-" + pad2(a.m), from: mkDay(b.y, b.m, 1), due: mkDay(b.y, b.m, r.closeTarget), year: a.y, month: a.m });
      })(month(i), month(i + 1));
    }
    return out.sort(function (x, y) { return x.from < y.from ? -1 : x.from > y.from ? 1 : 0; });
  }

  /* The dated events of the finance cycle from `today` for `days` days, worked out from the
     team's rhythm `r` (see CONFIG.rhythm). Each: { day, id, lane, title, note }. */
  function cycleEvents(today, days, r) {
    var t = dayParts(today);
    if (!t) return [];
    var end = shiftDay(today, days), out = [];
    function add(day, id, lane, title, note) {
      if (day >= today && day <= end) out.push({ day: day, id: id, lane: lane, title: title, note: note || "" });
    }

    for (var i = 0; i <= Math.ceil(days / 28) + 1; i++) {
      var index = t.y * 12 + (t.m - 1) + i;
      var y = Math.floor(index / 12), m = index % 12 + 1;
      var last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      var before = MONTH_NAMES[(index + 11) % 12];

      r.payDays.forEach(function (d) {
        var set = mkDay(y, m, d === "last" ? last : d), pay = workingDayBack(set, 0);   // never a weekend or a bank holiday
        add(pay, "payday", "payroll", "Payroll pay day", pay === set ? "" : "Moved up: " + whyMoved(set));
        add(workingDayBack(pay, r.payrollLead), "payreview", "payroll", "Payroll file out for review and approval",
          r.payrollLead + " working days before pay day");
      });
      add(mkDay(y, m, r.cardClose), "cardclose", "cards", "Card statement closes");
      add(mkDay(y, m, r.cardDetailsDue), "carddue", "cards", "Cardholder details and receipts due",
        "For the statement that closed on the " + ordinal(r.cardClose));
      add(mkDay(y, m, r.closeTarget), "close", "close", before + " financials due",
        "Target: the " + ordinal(r.closeTarget) + " of each month");
      if (m === 1) {
        var due = mkDay(y, 1, 31);                       // 1099-NEC: January 31, or the next working day
        while (weekday(due) === 0 || weekday(due) === 6) due = shiftDay(due, 1);
        add(due, "tax1099", "tax", "1099-NEC forms due", "For payments made in " + (y - 1));
      }
    }

    for (var day = today; day <= end; day = shiftDay(day, 1)) {
      if (weekday(day) === r.payablesWeekday) add(day, "payables", "ap", "Payables log out and payments released", bankHoliday(day) ? bankHoliday(day) + ": the bank is closed" : "");
    }

    return out.sort(function (a, b) {
      if (a.day !== b.day) return a.day < b.day ? -1 : 1;
      return LANE_ORDER.indexOf(a.lane) - LANE_ORDER.indexOf(b.lane);
    });
  }

  /* ---- The Finance Workflows sheet: one row per step ---- */

  /* What a sheet cell shows, as plain text. Cells arrive as strings, numbers, or small objects. */
  function cellText(c) {
    if (c == null) return "";
    if (typeof c === "string") return (c.charAt(0) === "'" ? c.slice(1) : c).trim();
    if (typeof c === "number" || typeof c === "boolean") return String(c);
    if (Array.isArray(c)) return c.map(cellText).filter(Boolean).join(", ");
    if (typeof c === "object") {
      if (typeof c.shown === "string") return c.shown;
      if (typeof c.markdown === "string") {
        return c.markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|~~|<\/?u>/g, "").trim();
      }
      if (typeof c.name === "string") return c.name;          // a person chip
      if (typeof c.date === "string") return c.date;
      if ("value" in c) return cellText(c.value);
      if (typeof c.number === "number") return String(c.number);
    }
    return "";
  }

  /* Every { sheet, rows: { "1": [...], ... } } block in an answer, wherever it sits. */
  function findGrids(node, depth, out) {
    if (!node || typeof node !== "object" || depth > 6) return out;
    if (node.rows && typeof node.rows === "object" && !Array.isArray(node.rows)) out.push(node);
    Object.keys(node).forEach(function (k) {
      if (k !== "rows" && node[k] && typeof node[k] === "object") findGrids(node[k], depth + 1, out);
    });
    return out;
  }

  function parseWorkflow(payload) {
    var grids = findGrids(payload, 0, []);
    for (var g = 0; g < grids.length; g++) {
      var rows = grids[g].rows;
      var nums = Object.keys(rows).map(Number).filter(function (n) { return isFinite(n); }).sort(function (a, b) { return a - b; });
      for (var hI = 0; hI < Math.min(nums.length, 5); hI++) {
        var head = (rows[nums[hI]] || []).map(function (c) { return cellText(c).toLowerCase(); });
        var col = {
          id: head.indexOf("id"),
          area: head.indexOf("area"),
          step: head.indexOf("step"),
          owner: -1,
          frequency: head.indexOf("frequency"),
          systems: head.indexOf("systems")
        };
        head.forEach(function (name, j) {
          if (col.owner === -1 && /^done( today)? by$|owner/.test(name)) col.owner = j;
        });
        if (col.step === -1 || col.area === -1) continue;

        var steps = [];
        nums.slice(hI + 1).forEach(function (n) {
          var r = rows[n] || [];
          var pick = function (j) { return j === -1 ? "" : cellText(r[j]); };
          if (!pick(col.step)) return;
          steps.push({ id: pick(col.id), area: pick(col.area), step: pick(col.step), owner: pick(col.owner),
            frequency: pick(col.frequency), systems: pick(col.systems) });
        });
        return { found: true, steps: steps };
      }
    }
    return { found: false, steps: [] };
  }

  /* The workbook's node id, needed to ask a sheet for specific cells. */
  function sheetNode(payload) {
    var p = shaped(payload, "files");
    var files = Array.isArray(p.files) ? p.files : [];
    for (var i = 0; i < files.length; i++) {
      var c = files[i] && files[i].content;
      if (c && c.id && (c.engine === "workbook" || files.length === 1)) return String(c.id);
    }
    return "";
  }

  /* ---- Meeting notes kept in Google Docs ---- */

  /* "first.last@example.org" -> "First Last", for calendar guests that carry no display name */
  function prettyName(email) {
    var local = String(email || "").split("@")[0];
    if (!local || /\d/.test(local)) return "";
    return local.split(/[._-]+/).filter(Boolean).map(function (w) {
      return w.charAt(0).toUpperCase() + w.slice(1);
    }).join(" ");
  }

  /* One line of Markdown as plain words: links become their label, emphasis marks go,
     and characters the source escaped (P\&L, 1\.) come back as themselves. */
  function mdToText(line) {
    var kept = [];
    var s = String(line == null ? "" : line).replace(/\\([^A-Za-z0-9\s])/g, function (_, ch) {
      kept.push(ch);
      return "\u0000" + (kept.length - 1) + "\u0000";
    });
    s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
      .replace(/\*\*\*|\*\*|__|~~/g, "")
      .replace(/\*(\S(?:[^*]*\S)?)\*/g, "$1")
      .replace(/^\s*#+\s*/, "");
    s = s.replace(/\u0000(\d+)\u0000/g, function (_, i) { return kept[+i]; });
    return s.replace(/\s+/g, " ").trim();
  }

  /* A line that looks like it carries a password or sign-in detail is never shown. */
  function looksSecret(text) {
    return /\b(pw|pwd|pass|password|passcode|passphrase|pin|login|log-in|username)\b\s*[:=]/i.test(String(text || ""));
  }

  function headingOf(line) {
    var m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) return { level: m[1].length, text: mdToText(m[2]) };
    var t = line.trim(), b = /^\*\*([^*]+)\*\*$/.exec(t);
    if (b && t.length < 60) return { level: 7, text: mdToText(b[1]) };   // a bold line standing in for a heading
    return null;
  }

  var MONTH_INDEX = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

  /* "Mon Dec 28, 2026" -> "2026-12-28" */
  function parseLongDate(s) {
    var m = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(String(s || ""));
    var mo = m ? MONTH_INDEX[m[1].toLowerCase()] : 0;
    return mo ? mkDay(+m[3], mo, +m[2]) : "";
  }

  var NOTE_SECTIONS = {
    "agenda and notes": "agenda", "agenda": "agenda", "add your items": "extra",
    "decisions": "decisions", "action items": "actions", "recap": "recap"
  };

  /* A running-notes doc: one "## <date> · <meeting>" entry per call, newest first, each with
     Agenda and notes / Decisions / Action items / Recap. Returns { title, entries }. */
  function parseRunningNotes(text) {
    var lines = String(text == null ? "" : text).split(/\r?\n/);
    var out = { title: "", entries: [] }, cur = null, section = "", lastItem = null;
    var entryHead = /^((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\.?,?\s+[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})\s*[\u00b7\u2022\-\u2013\u2014|:]\s*(.+)$/;
    var placeholder = /^\((decisions|action items|recap)\b[^)]*\)$/i;

    lines.forEach(function (raw) {
      var line = raw.replace(/\s+$/, "");
      if (!line.trim()) return;
      var hd = headingOf(line);

      if (hd && hd.level <= 6) {
        var eh = hd.level === 2 ? entryHead.exec(hd.text) : null;
        if (eh) {
          cur = { day: parseLongDate(eh[1]), date: eh[1], title: eh[2].trim(), attendees: "", last: null,
            agenda: [], decisions: [], actions: [], recap: "" };
          out.entries.push(cur);
          section = ""; lastItem = null;
          return;
        }
        if (hd.level <= 2) {                      // any other top heading closes the entry
          if (hd.level === 1 && !out.title && !/^(meeting log|open items)$/i.test(hd.text)) out.title = hd.text;
          cur = null; section = "";
          return;
        }
        section = NOTE_SECTIONS[hd.text.toLowerCase()] || "";
        lastItem = null;
        return;
      }
      if (hd && hd.level === 7 && cur && NOTE_SECTIONS[hd.text.toLowerCase()]) {
        section = NOTE_SECTIONS[hd.text.toLowerCase()];
        lastItem = null;
        return;
      }
      if (!cur) return;

      var indent = /^\s*/.exec(line)[0].length;
      var body = line.trim();
      if (/^(\d+\\?[.)]|[-*])$/.test(body)) return;   // a list marker with nothing written after it
      if (!section) {
        var who = /^Attendees:\s*(.+)$/i.exec(body);
        if (who) { cur.attendees = mdToText(who[1]); return; }
        var prev = /^(?:Last time|Source|Gemini notes):\s*\[([^\]]*)\]\((https:\/\/[^)\s]+)\)/i.exec(body);
        if (prev && !cur.last) cur.last = { label: mdToText(prev[1]), url: prev[2] };
        return;
      }

      var numbered = /^(\d+)\\?[.)]\s+(.*)$/.exec(body);
      var bullet = /^[-*]\s+(.*)$/.exec(body);
      var item = mdToText(numbered ? numbered[2] : bullet ? bullet[1] : body);
      if (!item || looksSecret(item)) return;
      if (placeholder.test(item)) {
        if (section === "recap") section = "";    // nothing recapped yet: loose lines below are not a recap
        return;
      }

      if (section === "agenda") {
        if ((numbered || bullet) && indent < 3) {
          lastItem = { text: item, notes: 0 };
          cur.agenda.push(lastItem);
        } else if (lastItem) {
          lastItem.notes++;                       // a note taken under the item: counted, not copied
        }
      } else if (section === "decisions") {
        if (bullet && indent < 4) cur.decisions.push(item);
      } else if (section === "actions") {
        if (bullet && indent < 4) {
          var ticked = /^\[x\]/i.test(bullet[1]), struck = /^~~/.test(bullet[1]);   // struck through or ticked: done
          if (struck) item = item.replace(/^[~\s]+|[~\s]+$/g, "");
          item = item.replace(/^\[.?\]\s*/, "");
          var own = /^([A-Z][^:]{0,48}):\s+(.+)$/.exec(item);
          cur.actions.push({ owner: own ? own[1].trim() : "", text: own ? own[2].trim() : item, done: ticked || struck });
        }
      } else if (section === "recap") {
        if (!numbered && !bullet) cur.recap += (cur.recap ? " " : "") + item;
      }
    });
    return out;
  }

  /* "Notes by Gemini" docs from Google Meet: the people and bullets under "Next steps". */
  function parseGeminiSteps(text) {
    var lines = String(text == null ? "" : text).split(/\r?\n/);
    var steps = [], owner = "", on = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/\s+$/, "");
      if (!line.trim()) continue;
      var hd = headingOf(line);
      if (hd) {
        if (/^(suggested )?next steps$/i.test(hd.text)) {
          if (on) break;                          // the same list repeats further down the doc
          on = true; owner = "";
          continue;
        }
        if (!on) continue;
        if (hd.level === 1 || /^(details|summary|decisions|transcript|want to see more)/i.test(hd.text)) break;
        owner = hd.text;
        continue;
      }
      if (!on) continue;
      if (/^\**want to see more/i.test(line.trim())) break;
      var b = /^\s*[-*]\s+(.*)$/.exec(line);
      if (!b) continue;
      var t = mdToText(b[1]).replace(/^\[.?\]\s*/, "");
      if (!t || looksSecret(t)) continue;
      var lead = /^(?:\[.?\]\s*)?\*\*(.+?)\*\*\s*(.*)$/.exec(b[1]);   // Gemini opens each step with a short bold phrase
      steps.push({ owner: owner, text: t, lead: lead ? mdToText(lead[1]) : "", rest: lead ? mdToText(lead[2]) : "" });
    }
    return steps;
  }

  /* "Notes by Gemini" files -> one record per call, newest first, each with its dated notes. */
  function groupGemini(files) {
    var by = {}, out = [];
    files.forEach(function (f) {
      var m = /^(.*?)\s+-\s+\d{4}\/\d{2}\/\d{2}\b.*notes by gemini\s*$/i.exec(f.title);
      if (!m || !f.day) return;
      var name = m[1].replace(/\s+/g, " ").trim(), key = name.toLowerCase();
      if (!by[key]) { by[key] = { name: name, notes: [] }; out.push(by[key]); }
      by[key].notes.push({ day: f.day, url: f.url });
    });
    out.forEach(function (c) { c.notes.sort(function (a, b) { return a.day < b.day ? 1 : a.day > b.day ? -1 : 0; }); });
    return out.sort(function (a, b) { return a.notes[0].day < b.notes[0].day ? 1 : a.notes[0].day > b.notes[0].day ? -1 : 0; });
  }

  /* A quick-add line: "call auditors friday !!" -> { title, due, urgent }. The date is read from the end. */
  var DAY_WORDS = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
  function parseQuick(raw, today) {
    var t = String(raw || "").replace(/^\s*(?:[-*\u2022]|\d{1,2}[.)]|\[[ xX]?\])\s+/, "").replace(/\s+/g, " ").trim();
    if (!t) return null;
    var urgent = false, m = /^(.+?)\s*(?:!+|\burgent)$/i.exec(t);
    if (m) { urgent = true; t = m[1].trim(); }
    var w = t.split(" "), n = w.length, now = dayParts(today), due = "", take = 0;
    var clean = function (x) { return String(x || "").toLowerCase().replace(/[.,;:]+$/, ""); };
    var last = clean(w[n - 1]), prev = clean(w[n - 2]), md;
    var pick = function (mo, da, y) {                        // a month and day with no year means the next one coming
      var last_ = new Date(Date.UTC(y || now.y, mo, 0)).getUTCDate();
      if (mo < 1 || mo > 12 || da < 1 || da > last_) return "";
      var d = mkDay(y || now.y, mo, da);
      return !y && d < shiftDay(today, -7) ? mkDay(now.y + 1, mo, da) : d;
    };
    if (n > 1 && now) {
      if (last === "today") { due = today; take = 1; }
      else if (last === "tomorrow" || last === "tmrw") { due = shiftDay(today, 1); take = 1; }
      else if (last === "week" && prev === "next" && n > 2) { due = shiftDay(today, ((8 - weekday(today)) % 7) || 7); take = 2; }
      else if (Object.prototype.hasOwnProperty.call(DAY_WORDS, last)) {
        var add = (DAY_WORDS[last] - weekday(today) + 7) % 7;
        take = 1;
        if (n > 2 && (prev === "next" || prev === "this")) { take = 2; if (prev === "next") add += 7; }
        due = shiftDay(today, add);
      } else if ((md = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/.exec(last))) {
        due = pick(+md[1], +md[2], md[3] ? (+md[3] < 100 ? 2000 + +md[3] : +md[3]) : 0);
        take = due ? 1 : 0;
      } else if (n > 2 && /^\d{1,2}(st|nd|rd|th)?$/.test(last) && MONTH_INDEX[prev.slice(0, 3)] && /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)$/.test(prev)) {
        due = pick(MONTH_INDEX[prev.slice(0, 3)], parseInt(last, 10), 0);
        take = due ? 2 : 0;
      }
      if (take) {
        if (n - take > 1 && /^(by|on|due|before)$/.test(clean(w[n - take - 1]))) take++;
        t = w.slice(0, n - take).join(" ").replace(/[\s,;:\u2013\u2014-]+$/, "");
      }
    }
    return t ? { title: t.charAt(0).toUpperCase() + t.slice(1), due: due, urgent: urgent } : null;
  }

  /* ---- The master calendar: a workbook with one row per date (Master) and one per prep step (Planning) ----
     Drive hands the workbook back as text: each tab's rows as CSV, one after another with only a space
     between them. So rows are told apart by their width, and the last cell of a row arrives joined to the
     first cell of the next one (1051 "Jan 9, 2027"). */
  function rawCells(text) {
    var out = [], from = 0, quoted = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (ch === '"') quoted = !quoted;
      else if (ch === "," && !quoted) { out.push(text.slice(from, i)); from = i + 1; }
    }
    out.push(text.slice(from));
    return out;
  }
  function cellValue(raw) {
    raw = String(raw == null ? "" : raw).trim();
    return (/^"[\s\S]*"$/.test(raw) ? raw.slice(1, -1).replace(/""/g, '"') : raw).replace(/\s+/g, " ").trim();
  }

  /* One tab, found by its first two headings and its last one. Returns rows as { heading: text }. */
  function tabRows(cells, first, second, last) {
    var at = -1, j;
    for (j = 0; j < cells.length - 1; j++) {
      if (new RegExp("(^|\\s)" + first + "$").test(cells[j].trim()) && cells[j + 1].trim() === second) { at = j; break; }
    }
    if (at === -1) return [];
    var names = [first], end = new RegExp("^" + last + "(?=\\s|$)"), carry = "";
    for (j = at + 1; j < cells.length && names.length < 60; j++) {
      if (end.test(cells[j].trim())) { names.push(last); carry = cells[j].trim().slice(last.length); break; }
      names.push(cellValue(cells[j]));
    }
    if (names[names.length - 1] !== last) return [];
    var rows = [], blank = 0, w = names.length - 1;
    for (j = j + 1; j + w - 1 <= cells.length && blank < 3; j += w) {
      var got = {}, tail = /^\s*(\d*)([\s\S]*)$/.exec(cells[j + w - 1] || "");
      names.forEach(function (n, k) { got[n] = k === 0 ? cellValue(carry) : k === w ? tail[1] : cellValue(cells[j + k - 1]); });
      carry = tail[2];
      var filled = names.slice(1, w).some(function (n) { return got[n]; });
      blank = filled ? 0 : blank + 1;
      if (filled) rows.push(got);
    }
    return rows;
  }

  function sheetDay(s) { return isDay(s) ? s : parseLongDate(s); }

  /* The workbook as { rows, steps }. Due dates are worked out here from the key date and the lead time, as the
     workbook's own formula does, so they are right even in a copy that hasn't been recalculated. */
  function parseMaster(text) {
    var cells = rawCells(unescapeText(text).replace(/[\r\n]+/g, " "));
    var rows = tabRows(cells, "Start", "End", "ID").filter(function (r) { return r.ID && r.Event; }).map(function (r) {
      return { id: r.ID, start: sheetDay(r.Start), end: sheetDay(r.End), event: r.Event, program: r.Program || "", group: r["Group / team"] || "",
        type: r.Type || "", status: r.Status || "", target: r["Target (if no date)"] || "", notes: r["Internal notes"] || "" };
    });
    var steps = tabRows(cells, "Due", "Day", "Master row").filter(function (r) { return r.Checkpoint && r["Key date ID"]; }).map(function (r) {
      return { id: r["Key date ID"], step: r.Checkpoint, team: r.Team || "", lead: num(r["Lead (days before)"]), from: r["Counts from"] === "End" ? "End" : "Start",
        done: /^y/i.test(r.Done || ""), owner: r.Owner || "", rule: r.Rule || "", notes: r.Notes || "" };
    });
    if (rows.length < 20 || !steps.length) throw new Error("shape");
    return { rows: rows, steps: steps };
  }

  /* A name for a date that makes sense away from its row: "Registration opens" needs to say for what. */
  function programOf(r, conf) {
    for (var i = 0; i < conf.programs.length; i++) if (conf.programs[i].name === r.program) return conf.programs[i];
    return { name: r.program || "Other", color: "none", cat: "" };
  }
  function softFirst(s) { return /^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s; }
  function whose(r, conf) {
    var p = programOf(r, conf), group = /^all( \w+)?$/i.test(r.group) ? "" : r.group;
    if (!p.lead || p.lead.test(r.event)) return "";
    if (p.byGroup) return /^(Season|Registration|Decision|Tryouts)/.test(r.type) ? group || p.name : "";
    return p.name + (group ? ", " + group : "");
  }
  function dateTitle(r, conf) {
    var who = whose(r, conf);
    return who ? who + (r.event.indexOf(":") === -1 ? ": " + softFirst(r.event) : " \u00b7 " + r.event) : r.event;
  }

  /* The same, short enough for a list or a card: the season when there is one, otherwise the whole name. */
  function shortTitle(r, conf) {
    var who = whose(r, conf);
    return /\b(spring|summer|fall|winter)\b/i.test(who) ? who : dateTitle(r, conf).replace(": ", " ");
  }

  function stepKey(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60); }

  /* For a date nobody has set yet: the month it is aimed at, or the earliest its season can start. */
  function likelyDay(r, conf, today) {
    var m = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/.exec(r.target), y = /\b(20\d\d)\b/.exec(r.target);
    if (m && y) return { day: mkDay(+y[1], MONTH_INDEX[m[1].toLowerCase()], 1), rough: true, why: "aimed at " + r.target };
    var s = r.type === "Season" && /\b(spring|summer|fall|winter)\b(?: (20\d\d))?/i.exec(r.group + " " + r.event), known = s && conf.seasons[s[1].toLowerCase()];
    if (!known) return null;
    var year = s[2] ? +s[2] : +today.slice(0, 4) + (today.slice(5) > known.day ? 1 : 0);
    return { day: year + "-" + known.day, rough: false, why: known.why };
  }

  /* Every date that has prep steps, with its start-planning day: the earliest step's.
     ticks: { row id: { step key: day ticked } }. state: now | soon | later | nodate | ready. */
  function planItems(data, ticks, today, conf) {
    var by = {}, out = [], games = null;
    data.steps.forEach(function (s) { (by[s.id] = by[s.id] || []).push(s); });
    data.rows.forEach(function (r) {
      if (!by[r.id] || r.status === "Cancelled") return;
      var ends = by[r.id].some(function (s) { return s.from === "End"; }), day = ends ? r.end || r.start : r.start;
      var guess = day ? null : likelyDay(r, conf, today), base = day || (guess && guess.day) || "", mine = ticks[r.id] || {};
      var steps = by[r.id].map(function (s) {
        var key = stepKey(s.step);
        return { id: r.id, key: key, step: s.step, team: s.team, owner: s.owner, lead: s.lead, due: base ? shiftDay(base, -s.lead) : "", done: s.done || !!mine[key], fixed: s.done };
      }).sort(function (a, b) { return b.lead - a.lead; });
      if (r.type === conf.matches.type) {               // one step each: gathered into one line
        if (day < today) return;
        games = games || { id: "matches", row: r, title: conf.matches.title, short: conf.matches.title, program: programOf(r, conf), day: "", ends: false, guess: null, games: true, steps: [] };
        games.steps.push(Object.assign(steps[0], { step: r.event, when: day }));
        return;
      }
      out.push({ id: r.id, row: r, title: dateTitle(r, conf), short: shortTitle(r, conf), program: programOf(r, conf), day: day, ends: ends, guess: guess, steps: steps });
    });
    if (games) { games.steps.sort(function (a, b) { return a.due < b.due ? -1 : 1; }); out.push(games); }
    return out.filter(function (x) {
      return x.games || !x.day || x.day >= today || x.steps.some(function (s) { return !s.done && s.lead < 0 && s.due >= today; });
    }).map(function (x) {
      var open = x.steps.filter(function (s) { return !s.done; });
      x.open = open.length;
      x.start = x.games ? (open[0] || {}).due || "" : x.steps[0].due;
      if (x.games) x.day = (open[0] || {}).when || "";
      x.late = open.filter(function (s) { return x.day && s.due && s.due < today; });
      x.next = open.filter(function (s) { return s.due >= today; })[0] || null;
      x.state = !open.length ? "ready" : !x.day ? "nodate" : x.start <= today ? "now" : x.start <= shiftDay(today, 30) ? "soon" : "later";
      return x;
    }).sort(function (a, b) {
      var ka = a.start || "9", kb = b.start || "9";
      return a.state === "now" && b.state === "now" ? (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) : ka < kb ? -1 : ka > kb ? 1 : a.day < b.day ? -1 : 1;
    });
  }

  var parse = {
    master: parseMaster, planItems: planItems, dateTitle: dateTitle, calendar: PRIVATE.calendar,
    parseQuick: parseQuick,
    groupGemini: groupGemini,
    prettyName: prettyName, mdToText: mdToText, runningNotes: parseRunningNotes, geminiSteps: parseGeminiSteps,
    parseLongDate: parseLongDate, looksSecret: looksSecret,
    num: num, shaped: shaped, csvRecords: csvRecords, roster: parseRoster, financial: parseFinancial,
    accounts: parseAccounts, spend: parseSpend, aging: parseAging, pnl: parsePnl, monthAt: monthAt, fiscalStart: fiscalStart,
    threads: parseThreads, events: parseEvents, files: parseFiles, fileText: fileText, tidyAccount: tidyAccount,
    cycleEvents: cycleEvents, cycleRuns: cycleRuns, bankHoliday: bankHoliday, workingDayBack: workingDayBack, workflow: parseWorkflow, sheetNode: sheetNode, cellText: cellText,
    shiftDay: shiftDay, weekday: weekday, rhythm: CONFIG.rhythm
  };

  /* Lets the readers above be tested outside a browser. */
  if (typeof module !== "undefined" && module.exports) { module.exports = parse; return; }

  /* ==========================================================================
     2. Small DOM helpers. Text only: nothing here ever parses a string as HTML.
     ========================================================================== */

  function append(el, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (c) { append(el, c); }); return; }
    el.appendChild(typeof child === "object" ? child : document.createTextNode(String(child)));
  }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null || v === false) return;
        if (k === "class") el.className = v;
        else el.setAttribute(k, v === true ? "" : String(v));
      });
    }
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }

  function swap(el, children) {
    while (el.firstChild) el.removeChild(el.firstChild);
    append(el, children);
  }

  /* A link only when the address is https; otherwise the same words as plain text. */
  function link(url, text) {
    if (typeof url === "string" && /^https:\/\//i.test(url)) return h("a", { href: url, rel: "noopener noreferrer" }, text);
    return h("span", null, text);
  }

  function button(label, onClick) {
    var b = h("button", { type: "button" }, label);
    b.addEventListener("click", onClick);
    return b;
  }

  /* Mail snippets arrive with HTML entities (&#39;). Decode them in an inert document, keep text only. */
  function plain(s) {
    s = String(s == null ? "" : s);
    if (s.indexOf("&") === -1) return s;
    try {
      return new DOMParser().parseFromString(s, "text/html").documentElement.textContent || "";
    } catch (e) {
      return s;
    }
  }

  function clip(s, n) {
    s = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1).trim() + "\u2026" : s;
  }

  function plural(n, word) { return n + " " + word + (n === 1 ? "" : "s"); }

  /* ==========================================================================
     3. Formatting
     ========================================================================== */

  var TZ = CONFIG.timeZone;
  var F = {
    parts: new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }),
    time: new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }),
    monthDay: new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" }),
    long: new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric" }),
    weekdayLong: new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long" }),
    dow: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }),
    dayOnly: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }),
    dateOnly: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }),
    dateYear: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }),
    whole: new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }),
    count: new Intl.NumberFormat("en-US")
  };
  try {
    F.short = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumSignificantDigits: 3 });
  } catch (e) {
    F.short = F.whole;
  }

  function money(n) { return F.whole.format(Math.round(n) || 0).replace("-", "\u2212"); }
  function short(n) { return F.short.format(Math.round(n) || 0).replace("-", "\u2212"); }
  function count(n) { return F.count.format(n); }

  /* The calendar day (YYYY-MM-DD) of an instant, in the club's time zone. */
  function dayKey(d) {
    var p = {};
    F.parts.formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
    return p.year + "-" + p.month + "-" + p.day;
  }

  function utcNoon(day) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ""));
    return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)) : null;
  }

  function showDate(day, withYear) {
    var d = utcNoon(day);
    return d ? (withYear ? F.dateYear : F.dateOnly).format(d) : "";
  }

  function addDays(day, n) {
    var d = utcNoon(day);
    if (!d) return "";
    d.setUTCDate(d.getUTCDate() + n);
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
  }

  function daysBetween(a, b) {
    var x = utcNoon(a), y = utcNoon(b);
    return x && y ? Math.round((y - x) / 86400000) : 0;
  }

  function validDate(s) {
    var d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  /* "3:42 PM" for today, "Dec 27, 3:42 PM" for another day. */
  function when(d) {
    if (!d) return "";
    return dayKey(d) === live.today ? F.time.format(d) : F.monthDay.format(d) + ", " + F.time.format(d);
  }

  function shortWhen(s) {
    var d = validDate(s);
    if (!d) return "";
    return dayKey(d) === live.today ? F.time.format(d) : F.monthDay.format(d);
  }

  /* ==========================================================================
     4. State, sections, tiles, status rows
     ========================================================================== */

  var live = {
    mcp: null,          // the connector namespace, once claude.use("mcp") resolves
    none: false,        // true when this view cannot reach connectors at all
    halted: false,
    today: dayKey(new Date()),
    view: "today",
    week: [],           // the next 7 days of calendar
    briefKey: "",
    fyStart: "",
    closed: "",         // books_closed_through
    pnl: null,          // last profit and loss payload, kept so it can be redrawn
    pnlByMonth: true,
    mailTab: "act",
    group: "All",
    roster: null,
    rosterFile: null,
    exportFiles: [],    // the daily payment summaries being read
    exportDays: {},     // file id -> { state, programs }
    workflow: { state: "loading", text: "", steps: [] },   // the Finance Workflows sheet
    acct: null, aging: null, pnlData: null, regNet: null,  // last parsed figures, for the numbers on meeting cards
    meet: {
      cal: { state: "loading", text: "", events: [], stamp: "" },   // four weeks of calendar
      docs: {},       // running-notes doc id -> { state, notes, url, text, stamp }
      gem: {},        // call title -> { state, file, steps } for calls with Gemini notes only
      open: "",       // which call is open in the list
      more: {},       // which folded parts of it are open
      allMine: false  // whether "For you" shows everything
    },
    plan: {
      state: "loading", text: "", stamp: "", data: null,     // the master calendar: { rows, steps }
      ticks: {}, canTick: false,                             // row id -> { step key: day ticked }
      view: "plan", prog: "", open: "", all: {}, month: dayKey(new Date()).slice(0, 7), day: ""
    },
    gemAll: { state: "idle", text: "", calls: [], more: false, all: false },   // every Gemini note, for the Library
    cards: {
      state: "loading", text: "", slow: false, timer: null,
      rows: [], view: "cats", cat: "", owner: "all", q: "", open: {}, drag: "", dragFrom: "",
      editing: "", formFor: "", draft: null, busy: false
    },
    proj: {
      db: null, unsub: null, state: "loading", text: "", note: "", slow: false, dead: false, timer: null,
      rows: [],           // the stored projects
      filter: "open",
      editing: "",        // "" | "new" | the id of the project whose form is open
      draft: null,        // what is typed in that form, kept so a reload can put it back
      busy: false, confirm: "", readOnly: false,
      cards: {}, newEl: null, saving: {},
      mail: {}            // project id -> the mail lookup for its watch words
    },
    find: { back: "", all: {}, count: null },            // the search: where to go back to, which groups are opened up, how many matches
    spend: { week: "", who: "", all: false, state: "idle", rows: [], more: false, feed: null },   // one week of expenses
    runs: { ticks: {}, canTick: false, open: {} },          // ticked steps: run -> { step: day ticked } (the web version only)
    fin: "cycle",       // which half of Finance is on show: "cycle" or "money"
    pkgKey: "",         // which month's package is being looked for
    pkgTarget: null,
    pkgFiles: [],
    started: {}
  };
  live.fyStart = fiscalStart(live.today);

  var sections = [];   // every Section on the page, so page-wide states can reach them all

  function Section(root) {
    this.root = (typeof root === "string" ? document.getElementById(root) : root) ||
      h("div", null, h("div", { "data-body": true }), h("div", { "data-foot": true }));   // not on this page: drawn, never seen
    this.body = this.root.querySelector("[data-body]");
    this.foot = this.root.querySelector("[data-foot]");
    this.aside = this.root.querySelector("[data-aside]");
    this.filled = false;
    sections.push(this);
  }
  Section.prototype.wait = function () {
    if (this.filled) { this.note("Refreshing\u2026"); return; }
    swap(this.body, [h("div", { class: "skel" }), h("div", { class: "skel short" })]);
    this.note("Loading\u2026");
  };
  Section.prototype.show = function (nodes) { swap(this.body, nodes); this.filled = true; };
  Section.prototype.blank = function (text) { swap(this.body, h("div", { class: "empty" }, text)); this.filled = false; };
  Section.prototype.note = function (text, tone, extra) {
    this.foot.className = tone || "";
    swap(this.foot, text ? [h("span", null, text), extra || null] : extra || null);
  };
  Section.prototype.setAside = function (text) { if (this.aside) this.aside.textContent = text || ""; };

  var S = {
    calendar: new Section("sec-calendar"),
    mailAct: new Section("mail-act"),
    mailUnread: new Section("mail-unread"),
    cash: new Section("sec-cash"),
    payables: new Section("sec-payables"),
    pnl: new Section("sec-pnl"),
    income: new Section("sec-income"),
    spend: new Section("sec-spend"),
    rosters: new Section("sec-rosters"),
    registrations: new Section("sec-registrations"),
    xPeople: new Section("sec-x-people"),
    xCats: new Section("sec-x-cats"),
    xList: new Section("sec-x-list"),
    timeline: new Section("sec-timeline"),
    mine: new Section("sec-mine"),
    unowned: new Section("sec-unowned"),
    meetMine: new Section("sec-meet-mine"),
    meetOther: new Section("sec-meet-other")
  };

  function each(selector, fn) { Array.prototype.forEach.call(document.querySelectorAll(selector), fn); }

  /* Scoreboard tiles. The same figure can sit on more than one view. */
  function setTile(key, value, sub, tone) {
    each('[data-tile="' + key + '"]', function (tile) {
      var v = tile.querySelector("[data-v]"), s = tile.querySelector("[data-s]");
      v.className = "value" + (tile.getAttribute("data-kind") === "text" ? " text" : "") + (tone ? " " + tone : "");
      v.textContent = value;
      s.textContent = sub || "\u00a0";
    });
  }
  function emptyTile(key, sub) { setTile(key, "\u2014", sub, "wait"); }

  /* The fixed rows under "Where things stand" and "Source files". */
  function setStatus(key, meta, pillText, pillTone, url) {
    each('[data-status="' + key + '"]', function (row) {
      row.querySelector("[data-s-meta]").textContent = meta;
      swap(row.querySelector("[data-s-end]"), [
        pillText ? h("span", { class: "pill" + (pillTone ? " " + pillTone : "") }, pillText) : null,
        url && /^https:\/\//i.test(url) ? h("span", { class: "meta" }, link(url, "Open")) : null
      ]);
    });
  }

  var noticeEl = document.getElementById("notice");
  var stateEl = document.getElementById("linkstate");
  var refreshBtn = document.getElementById("refresh");

  function notice(text, actionLabel, action) {
    if (!text) { noticeEl.className = "notice"; swap(noticeEl, null); return; }
    noticeEl.className = "notice on";
    swap(noticeEl, [text, actionLabel ? button(actionLabel, action) : null]);
  }

  /* ==========================================================================
     5. Feeds. One feed is one watched connector call, with its own failure state.
     ========================================================================== */

  var feeds = [];

  /*
    spec: server, tool, input, stale (ms), keep (ms), poll (ms, optional), core (counts toward page state),
          sections ([Section] that show loading and failure), tiles ([key] cleared when data is withdrawn),
          silent (don't stamp the sections on data), render(payload), onGone(text) (optional).
  */
  function Feed(spec) {
    this.spec = spec;
    this.unsub = null;
    this.timer = null;
    this.hasData = false;
    this.code = null;
    this.autoRetried = false;
    feeds.push(this);
  }

  Feed.prototype.start = function () {
    var self = this, spec = this.spec;
    this.stop();
    if (!live.mcp || live.halted || live.none) return;
    this.code = null;
    spec.sections.forEach(function (s) { s.wait(); });
    var opts = { cache: { staleTime: spec.stale, gcTime: spec.keep } };
    if (spec.poll) opts.refetchInterval = spec.poll;
    try {
      this.unsub = live.mcp.watchTool(spec.server, spec.tool, spec.input == null ? null : spec.input, function (ev) {
        if (live.halted || !ev) return;
        if (ev.type === "data") self.data(ev.result);
        else if (ev.type === "error") self.fail(ev.error || {});
      }, opts);
    } catch (e) {
      this.fail({ code: "bad_request", message: String(e && e.message ? e.message : e) });
    }
  };

  Feed.prototype.stop = function () {
    if (this.unsub) { try { this.unsub(); } catch (e) { /* already gone */ } this.unsub = null; }
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  };

  Feed.prototype.drop = function () {
    this.stop();
    var i = feeds.indexOf(this);
    if (i !== -1) feeds.splice(i, 1);
  };

  Feed.prototype.data = function (result) {
    var spec = this.spec;
    var fromCache = result && result.cache && typeof result.cache.storedAt === "number";
    var text = result && result.cache && result.cache.label ? result.cache.label : "Updated " + when(new Date(fromCache ? result.cache.storedAt : Date.now())) +
      (result && result.cache && result.cache.revalidating ? " \u00b7 refreshing\u2026" : "");
    this.code = null;
    this.hasData = true;
    if (!(result && result.cache && result.cache.revalidating)) this.autoRetried = false;
    try {
      spec.render(payloadOf(result), text);
      if (!spec.silent) spec.sections.forEach(function (s) { s.note(text); });
    } catch (e) {
      this.hasData = false;
      this.code = "shape";
      spec.sections.forEach(function (s) {
        s.blank("This came back in a form the page doesn't recognise, so nothing is shown.");
        s.note("Not loaded", "bad");
      });
      (spec.tiles || []).forEach(function (k) { emptyTile(k, "Not loaded"); });
    }
    if (this.onSettle) this.onSettle();
    assess();
  };

  Feed.prototype.fail = function (err) {
    var self = this, spec = this.spec;
    var info = explain(err, spec.server);
    this.code = info.code;

    if (info.halt) { live.halted = true; feeds.forEach(function (f) { f.stop(); }); return; }
    if (info.page) { noLive(info.text); return; }
    if (this.onSettle) this.onSettle();

    if (info.retract) {
      // access was refused or withdrawn: take the figures off the page
      this.hasData = false;
      (spec.tiles || []).forEach(function (k) { emptyTile(k, "Not loaded"); });
      if (spec.onGone) spec.onGone(info.text);
    } else if (!this.hasData) {
      (spec.tiles || []).forEach(function (k) { emptyTile(k, "Not loaded"); });
      if (spec.onGone) spec.onGone(info.text);
    }

    spec.sections.forEach(function (s) {
      var act = null;
      if (info.action === "ask") act = button("Allow and load", function () { self.ask(); });
      else if (info.action === "retry") act = button("Try again", function () { self.autoRetried = false; self.start(); });
      if (info.retract || !s.filled) {
        s.blank(info.text);
        s.note("Not loaded", info.tone, act);
      } else {
        s.note(info.text + " Showing what loaded earlier.", info.tone, act);
      }
    });

    // one unattended retry, and only when the error itself says a repeat may work
    if (err && err.retryable === true && !info.retract && !this.autoRetried) {
      this.autoRetried = true;
      var wait = typeof err.retryAfterMs === "number" && err.retryAfterMs > 0 ? Math.min(err.retryAfterMs, 60000) : 0;
      this.timer = setTimeout(function () { self.timer = null; self.start(); }, wait + 1500 + Math.random() * 2500);
    }
    assess();
  };

  /* A watch never asks for approval; this makes the same call once, from a click, so the app can ask. */
  Feed.prototype.ask = function () {
    var self = this, spec = this.spec;
    if (!live.mcp) return;
    spec.sections.forEach(function (s) { s.note("Waiting for your approval\u2026"); });
    live.mcp.callTool(spec.server, spec.tool, spec.input == null ? undefined : spec.input).then(
      function (result) { self.data(result); },
      function (err) { self.fail(err || {}); }
    );
  };

  function payloadOf(result) {
    if (!result) return null;
    var p = result.payload;
    if (p && typeof p === "object") return p;
    if (typeof p === "string") {
      try { return JSON.parse(p); } catch (e) { return { text: p }; }
    }
    var blocks = Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i] && blocks[i].type === "text") {
        try { return JSON.parse(blocks[i].text); } catch (e) { /* try the next block */ }
      }
    }
    return null;
  }

  /* What to say, and what the viewer can do, for each kind of failure. */
  function explain(err, server) {
    var code = err && typeof err.code === "string" ? err.code : "upstream_error";
    var where = "claude.ai Settings \u2192 Connectors";
    switch (code) {
      case "needs_reauth":
        return { code: code, retract: true, tone: "warn", text: server + " needs you to sign in again. Reconnect it in " + where + ", then press Refresh." };
      case "server_not_connected":
      case "selection_required":
      case "server_not_found":
        return { code: code, retract: true, tone: "warn", text: server + " isn't connected for this page. Check " + where + "." };
      case "not_in_manifest":
        return { code: code, retract: true, tone: "warn", text: "This page isn't allowed to read " + server + " in this view." };
      case "consent_required":
        return { code: code, retract: true, tone: "warn", action: "ask", text: "This page hasn't been allowed to read " + server + " yet." };
      case "approval_required":
        return { code: code, retract: true, tone: "warn", action: "ask", text: "Reading " + server + " needs your approval." };
      case "blocked_by_policy":
        return { code: code, retract: true, tone: "warn", text: "This " + server + " lookup isn't available in this view." };
      case "response_too_large":
        return { code: code, tone: "bad", text: "The answer from " + server + " was too large to load here." };
      case "rate_limited":
        return { code: code, tone: "warn", action: "retry", text: "Too many requests to " + server + " just now." };
      case "server_unavailable":
        return { code: code, tone: "warn", action: "retry", text: server + " didn't answer." };
      case "tool_error":
        return { code: code, tone: "bad", action: "retry", text: server + " reported a problem: " + clip(err && err.message, 160) };
      case "not_granted":
      case "capability_disabled":
      case "capability_removed":
        return { code: code, page: true, text: "" };
      case "held_export":
        return { code: code, page: true, text: err && err.message ? String(err.message) : "" };
      case "user_changed":
        return { code: code, halt: true };
      case "bad_request":
      case "transform_error":
      case "self_only":
      case "cancelled":
        return { code: code, tone: "bad", text: "This section couldn't be loaded." };
      default:
        return { code: "upstream_error", tone: "warn", action: "retry", text: "Couldn't reach " + server + "." };
    }
  }

  /* Page-level state: the line above Refresh, and one message when every source fails the same way. */
  function assess() {
    drawBrief();
    if (live.none || live.halted || WEB) return;       // the web version says for itself what is saved and how fresh it is
    var core = feeds.filter(function (f) { return f.spec.core && (f.unsub || f.hasData || f.code); });
    var ok = core.filter(function (f) { return f.hasData; }).length;
    var failed = core.filter(function (f) { return !f.hasData && f.code; });
    var codes = {};
    failed.forEach(function (f) { codes[f.code] = true; });
    var kinds = Object.keys(codes);

    if (core.length > 1 && failed.length === core.length && kinds.length === 1) {
      var text = {
        needs_reauth: "Your connectors need you to sign in again. Reconnect them in claude.ai Settings \u2192 Connectors.",
        server_not_connected: "None of your connectors answered for this page. Check claude.ai Settings \u2192 Connectors.",
        approval_required: "This page needs your approval before it can read your tools.",
        rate_limited: "Too many requests just now. Give it a minute."
      }[kinds[0]] || "Your tools didn't answer just now.";
      notice(text, "Try again", restartAll);
    } else {
      notice(null);
    }

    if (ok + failed.length < core.length) stateEl.textContent = "Loading\u2026";
    else if (!failed.length) stateEl.textContent = "Live";
    else if (!ok) stateEl.textContent = "Not loaded";
    else stateEl.textContent = plural(failed.length, "source") + " didn't load";
  }

  function restartAll() {
    feeds.slice().forEach(function (f) { f.autoRetried = false; f.start(); });
    assess();
  }

  /* This view has no connectors at all: say so once, keep the library usable. */
  function noLive(text) {
    if (live.none) return;
    live.none = true;
    feeds.forEach(function (f) { f.stop(); });
    notice(text || "Live figures aren't available in this view. Open the hub from your artifacts in Claude to see them. The library still works.");
    sections.forEach(function (s) {
      if (!s.filled) s.blank("Not available in this view.");
      s.note("");
    });
    live.workflow = { state: "failed", text: "Not available in this view.", steps: [] };
    drawSteps();
    live.meet.cal = { state: "failed", text: "Not available in this view.", events: [], stamp: "" };
    drawMeetings();
    live.plan.state = "failed";
    live.plan.text = "Not available in this view.";
    drawCalendar();
    drawLibrary();
    ["books", "export", "recon"].forEach(function (k) { setStatus(k, "Not available in this view."); });
    drawBrief();
    stateEl.textContent = "Offline view";
    refreshBtn.disabled = true;
  }

  /* ==========================================================================
     6. Renderers
     ========================================================================== */

  function row(title, meta, end, extra) {
    return h("li", extra && extra.off ? { class: "off" } : null,
      h("div", { class: "main" },
        h("div", { class: "title" }, title),
        meta ? h("div", { class: "meta" }, meta) : null,
        extra && extra.more ? h("div", { class: "meta" }, extra.more) : null),
      h("div", { class: "end" }, end));
  }

  function track(share, tone) {
    var fill = h("i", tone ? { class: tone } : null);
    fill.style.width = Math.max(0, Math.min(100, share * 100)).toFixed(1) + "%";
    return fill;
  }

  function barRow(name, value, max, tone) {
    return h("li", null,
      h("span", { class: "name", title: name }, name),
      h("div", { class: "track" }, track(max > 0 ? Math.max(0, value) / max : 0, tone)),
      h("span", { class: "amt" }, money(value)));
  }

  function barList(items, tone) {
    var max = items.reduce(function (m, x) { return Math.max(m, Math.abs(x.value)); }, 0);
    return h("ul", { class: "bars" }, items.map(function (x) { return barRow(x.label, x.value, max, x.tone || tone); }));
  }

  /* ---- QuickBooks: books status ---- */

  function renderContext(payload) {
    var c = shaped(payload, "books_closed_through");
    live.closed = isDay(c.books_closed_through) ? c.books_closed_through : "";
    if (live.closed) {
      setStatus("books", "Closed through " + showDate(live.closed, true) + ". Figures after that date are preliminary.", "Closed", "good");
    } else {
      setStatus("books", "No closing date is set in QuickBooks, so every period can still change.", "Open", "warn");
    }
    if (live.pnl) drawPnl();
    drawCycleDates();
    syncPackageFeed();
    if (F_.pkg && F_.pkg.hasData) drawCloseEvidence();
    drawMeetingNumbers();
  }

  /* ---- QuickBooks: cash and cards ---- */

  function renderAccounts(payload) {
    var a = parseAccounts(payload);
    live.acct = a.count ? a : null;
    drawMeetingNumbers();
    drawSpend();                                         // which purchases were on a card, and whose
    if (!a.count) {
      emptyTile("cash", "No accounts found");
      emptyTile("card", "No accounts found");
      S.cash.show(h("div", { class: "empty" }, "QuickBooks returned no bank or card accounts."));
      return;
    }
    setTile("cash", short(a.cash), plural(a.banks.length, "account") + " with a balance");
    setTile("card", short(a.cardOwed), a.cards ? "owed across " + plural(a.cards, "card") : "no cards on file");

    var rows = a.banks.map(function (b) { return row(b.name, b.kind, money(b.balance)); });
    rows.push(row("Total cash", null, h("strong", null, money(a.cash))));
    if (a.cards) rows.push(row("Credit cards", plural(a.cards, "card") + ", balance owed", money(a.cardOwed)));
    S.cash.show([
      h("ul", { class: "rows" }, rows),
      h("p", { class: "footnote" }, "Book balances from QuickBooks, including anything dated ahead. The bank's own balance can differ until the account is reconciled.")
    ]);
  }

  /* ---- QuickBooks: one week of expenses, and whose card each charge was on. Read live in Claude; the web version
     shows the copy the morning task makes (data/spend.json), which goes back eight weeks. ---- */

  function cardWho(name) {
    var m = /^(.*?)[\s(]*(\d{4})\)?\s*$/.exec(name);
    return m && m[1].trim() ? { who: m[1].trim(), last4: m[2] } : { who: name, last4: "" };
  }

  function startSpend() {
    var X = live.spend, week = X.week || (X.week = weekStart(live.today));
    if (!live.mcp || live.none || live.halted || !document.getElementById("fin-expenses")) return;
    if (X.feed) X.feed.drop();
    X.state = "loading";
    X.rows = [];
    X.feed = new Feed({
      server: CONFIG.books, tool: "transactions_search",
      input: { types: ["Bill", "Purchase", "VendorCredit"], date_from: week, date_to: shiftDay(week, 6), detail: "brief", include_lines: true, order: "asc", limit: 200 },
      stale: 10 * MIN, keep: DAY, core: false, sections: [S.xPeople, S.xCats, S.xList], tiles: ["x-total", "x-bills", "x-cards", "x-bank"],
      render: function (p) {
        if (X.week !== week) return;
        var got = parseSpend(p);
        X.rows = got.rows; X.more = got.more; X.state = "ok";
        drawSpend();
      },
      onGone: function () { if (X.week === week) { X.state = "failed"; drawSpend(); } }
    });
    X.feed.start();
    drawSpend();
  }

  function spendTotals() {
    var X = live.spend, cards = (live.acct && live.acct.cardNames) || null, t = { total: 0, bills: 0, cards: 0, bank: 0, nBills: 0, nCards: 0, nBank: 0, people: {}, cats: {} };
    X.rows.forEach(function (r) {
      r.card = r.who != null ? (r.who ? { who: r.who, last4: "" } : null)            // the copy says whose card it was
        : r.type === "Purchase" && cards && cards[r.fromId] ? cardWho(cards[r.fromId]) : null;
      t.total += r.amount;
      if (r.type !== "Purchase") { t.bills += r.amount; t.nBills++; }
      else if (r.card) {
        var p = t.people[r.card.who] = t.people[r.card.who] || { who: r.card.who, last4: r.card.last4, amount: 0, n: 0 };
        p.amount += r.amount; p.n++;
        t.cards += r.amount; t.nCards++;
      } else { t.bank += r.amount; t.nBank++; }
      Object.keys(r.cats).forEach(function (c) { t.cats[c] = (t.cats[c] || 0) + r.cats[c]; });
    });
    t.known = !!cards || !!WEB;
    return t;
  }

  function drawSpend() {
    var X = live.spend, nav = document.getElementById("spend-nav");
    if (!nav) return;
    var week = X.week || (X.week = weekStart(live.today)), now = weekStart(live.today), end = shiftDay(week, 6);
    var go = function (w) { X.week = w; X.who = ""; X.all = false; startSpend(); drawBrief(); };
    var oldest = WEB && WEB.spendFrom ? WEB.spendFrom() : "";       // the copy only goes back so far
    swap(nav, [!oldest || shiftDay(week, -7) >= weekStart(oldest) ? button("Earlier", function () { go(shiftDay(week, -7)); }) : null, week === now ? null : button("This week", function () { go(now); }),
      week < now ? button("Later", function () { go(shiftDay(week, 7)); }) : null]);
    document.getElementById("spend-week").textContent = (week === now ? "This week: " : week === shiftDay(now, -7) ? "Last week: " : "") +
      showDate(week, false) + " \u2013 " + showDate(end, end.slice(0, 4) !== live.today.slice(0, 4));
    if (X.state !== "ok") return;                        // the lookup itself says when it is loading or has failed

    var t = spendTotals(), people = Object.keys(t.people).map(function (k) { return t.people[k]; }).sort(function (a, b) { return b.amount - a.amount; });
    setTile("x-total", short(t.total), plural(X.rows.length, "transaction") + (X.more ? ", the first 200" : ""));
    setTile("x-bills", short(t.bills), plural(t.nBills, "bill"));
    if (t.known) {
      setTile("x-cards", short(t.cards), t.nCards ? plural(t.nCards, "charge") + " by " + plural(people.length, "person").replace("persons", "people") : "none recorded yet");
      setTile("x-bank", short(t.bank), t.nBank ? plural(t.nBank, "payment") + " by check, transfer or debit" : "none");
    } else {
      emptyTile("x-cards", "Reading the card accounts");
      setTile("x-bank", short(t.bank), plural(t.nBank, "purchase") + ", cards included for now");
    }

    if (X.who && !t.people[X.who]) X.who = "";
    S.xPeople.setAside(people.length ? money(t.cards) : "");
    S.xPeople.show(people.length ? h("ul", { class: "rows" }, people.map(function (p) {
      var b = h("button", { class: "cardname", type: "button", "aria-pressed": X.who === p.who ? "true" : "false" }, p.who);
      b.addEventListener("click", function () { X.who = X.who === p.who ? "" : p.who; X.all = false; drawSpend(); });
      return row(b, plural(p.n, "charge") + (p.last4 ? " \u00b7 card ending " + p.last4 : ""), money(p.amount));
    })) : h("div", { class: "empty" }, t.known ? "No card charges are recorded for this week yet. They are entered after the statement closes, about the " + ordinal(CONFIG.rhythm.cardClose) + "."
      : "Reading the card accounts\u2026"));

    var cats = Object.keys(t.cats).map(function (k) { return { label: k, value: t.cats[k] }; }).sort(function (a, b) { return b.value - a.value; });
    var top = cats.slice(0, 8), rest = cats.slice(8).reduce(function (sum, c) { return sum + c.value; }, 0);
    if (cats.length > 8) top.push({ label: plural(cats.length - 8, "other category").replace("categorys", "categories"), value: rest });
    S.xCats.setAside(cats.length ? plural(cats.length, "category").replace("categorys", "categories") : "");
    S.xCats.show(cats.length ? h("div", { class: "pad" }, barList(top)) : h("div", { class: "empty" }, "Nothing is recorded for this week yet."));

    var list = X.rows.filter(function (r) { return !X.who || (r.card && r.card.who === X.who); }), shown = X.all ? list : list.slice(0, 25);
    S.xList.setAside(X.who ? X.who + "'s card \u00b7 " + money(t.people[X.who].amount) : X.rows.length ? money(t.total) : "");
    S.xList.show(list.length ? [h("ul", { class: "rows" }, shown.map(function (r) {
      var how = r.type === "Bill" ? "Bill" : r.type === "VendorCredit" ? "Vendor credit" : r.card ? r.card.who + "'s card" : r.from || "Bank";
      return h("li", { class: "spendrow" }, h("div", { class: "date" }, dayLabel(r.day)),
        h("div", { class: "main" }, h("div", { class: "title" }, r.payee || "No payee"), h("div", { class: "meta" }, [clip(r.what, 110), Object.keys(r.cats).join(", ")].filter(Boolean).join(" \u00b7 "))),
        h("div", { class: "end" }, money(r.amount), h("span", { class: "meta" }, how)));
    })), list.length > 25 || X.who ? h("div", { class: "sortbtns" },
      list.length > 25 ? button(X.all ? "Show fewer" : "Show all " + list.length, function () { X.all = !X.all; drawSpend(); }) : null,
      X.who ? button("Show everyone", function () { X.who = ""; X.all = false; drawSpend(); }) : null) : null]
      : h("div", { class: "empty" }, "Nothing is recorded in QuickBooks for this week yet."));
    if (live.view === "finance" && live.fin === "expenses") drawBrief();
  }

  /* ---- QuickBooks: bills to pay ---- */

  function bucketLabel(b) {
    if (b.current) return "Not yet due";
    return b.key.replace(/\s*-\s*/, "\u2013").replace(/\s+and over/i, "+") + " days late";
  }

  function renderPayables(payload) {
    var p = parseAging(payload);
    live.aging = p;
    drawMeetingNumbers();
    S.payables.setAside("As of " + showDate(p.asOf || live.today, true));
    if (p.empty) {
      setTile("ap", money(0), "nothing open");
      S.payables.show(h("div", { class: "empty" }, "No open bills in QuickBooks."));
      return;
    }
    setTile("ap", short(p.total), p.late > 0 ? short(p.late) + " past due" : "none past due");

    var max = p.buckets.reduce(function (m, b) { return Math.max(m, Math.abs(b.value)); }, 0);
    var bars = h("ul", { class: "bars" }, p.buckets.map(function (b, i) {
      return barRow(bucketLabel(b), b.value, max, b.current ? "" : i < 3 ? "warn" : "bad");
    }));

    var owed = p.vendors.filter(function (v) { return v.total > 0; }).sort(function (x, y) { return y.total - x.total; });
    var credits = p.vendors.filter(function (v) { return v.total < 0; });
    var creditSum = credits.reduce(function (s, v) { return s + v.total; }, 0);
    var topRows = owed.slice(0, 6).map(function (v) {
      var late = v.oldest && !/current/i.test(v.oldest);
      return row(v.name, late ? "Oldest bill: " + bucketLabel({ key: v.oldest }) : "Not yet due", money(v.total));
    });

    S.payables.show([
      h("div", { class: "pad" }, bars),
      h("h3", { class: "sub" }, "Largest open balances"),
      topRows.length ? h("ul", { class: "rows" }, topRows) : h("div", { class: "empty" }, "No vendor is owed money."),
      h("p", { class: "footnote" },
        plural(owed.length, "vendor") + " owed" +
        (credits.length ? "; " + plural(credits.length, "vendor credit") + " totalling " + money(creditSum) + " are netted in." : "."))
    ]);
  }

  /* ---- QuickBooks: fiscal year to date ---- */

  function renderPnl(payload) {
    live.pnl = payload;
    drawPnl();
  }

  function drawPnl() {
    var p = live.pnl.parsed || parsePnl(live.pnl);
    live.pnlData = p.empty ? null : p;
    drawMeetingNumbers();
    var range = p.start && p.end ? showDate(p.start, false) + " \u2013 " + showDate(p.end, true) : "";
    S.pnl.setAside([range, p.basis ? p.basis + " basis" : ""].filter(Boolean).join(" \u00b7 "));

    if (p.empty) {
      emptyTile("net", "No activity");
      S.pnl.show(h("div", { class: "empty" }, "QuickBooks has no income or spending in this period."));
      S.income.show(h("div", { class: "empty" }, "No revenue recorded."));
      S.spend.show(h("div", { class: "empty" }, "No spending recorded."));
      return;
    }

    setTile("net", short(p.net), "revenue " + short(p.revenue) + ", spending " + short(p.expenses), p.net < 0 ? "neg" : "");

    var trio = h("div", { class: "trio" },
      h("div", null, h("div", { class: "k" }, "Revenue"), h("div", { class: "v" }, money(p.revenue))),
      h("div", null, h("div", { class: "k" }, "Spending"), h("div", { class: "v" }, money(p.expenses))),
      h("div", null, h("div", { class: "k" }, "Net"), h("div", { class: "v " + (p.net < 0 ? "neg" : "pos") }, money(p.net))));

    var blocks = [h("div", { class: "pad" }, trio)];
    var anyPrelim = false;

    if (p.months.length) {
      var top = p.months.reduce(function (m, x) { return Math.max(m, x.revenue, x.expenses); }, 0);
      var months = p.months.map(function (m, i) {
        var at = monthAt(p.start || live.fyStart, i);
        var label = at ? at.label : m.key;
        var prelim = !!(at && live.closed && at.end > live.closed);
        var partial = !!(at && p.end && at.end > p.end);
        if (prelim) anyPrelim = true;
        return { label: label, prelim: prelim, partial: partial, revenue: m.revenue, expenses: m.expenses, net: m.net };
      });

      var chart = h("div", { class: "months" }, months.map(function (m) {
        var rev = h("i"), exp = h("i", { class: "alt" });
        rev.style.height = (top > 0 ? Math.max(2, Math.round(Math.max(0, m.revenue) / top * 128)) : 2) + "px";
        exp.style.height = (top > 0 ? Math.max(2, Math.round(Math.max(0, m.expenses) / top * 128)) : 2) + "px";
        var tip = m.label + ": revenue " + money(m.revenue) + ", spending " + money(m.expenses) + ", net " + money(m.net);
        return h("div", { class: "month" + (m.prelim ? " prelim" : ""), title: tip, role: "img", "aria-label": tip },
          h("div", { class: "pair" }, rev, exp),
          h("div", { class: "mlabel" }, m.label));
      }));

      var legend = h("div", { class: "legend" },
        h("span", null, h("i"), "Revenue"),
        h("span", null, h("i", { class: "alt" }), "Spending"),
        anyPrelim ? h("span", null, "* preliminary: after the books were closed") : null);

      var table = h("div", { class: "tablewrap" }, h("table", null,
        h("thead", null, h("tr", null, h("th", null, "Month"), h("th", null, "Revenue"), h("th", null, "Spending"), h("th", null, "Net"))),
        h("tbody", null, months.map(function (m) {
          return h("tr", null,
            h("td", null, m.label, " ",
              m.partial ? h("span", { class: "pill" }, "To date") : m.prelim ? h("span", { class: "pill warn" }, "Preliminary") : null),
            h("td", null, money(m.revenue)),
            h("td", null, money(m.expenses)),
            h("td", null, money(m.net)));
        }))));

      blocks.push(h("div", { class: "pad" }, chart, legend), table);
    } else {
      blocks.push(h("p", { class: "footnote" }, "The month-by-month split was too large to load, so only the totals are shown."));
    }

    if (live.closed) {
      blocks.push(h("p", { class: "footnote" },
        "Books are closed through " + showDate(live.closed, true) + ". Months after that can still change as entries are posted."));
    }
    S.pnl.show(blocks);

    S.income.show(p.income.length ? h("div", { class: "pad" }, barList(p.income, "accent")) : h("div", { class: "empty" }, "No revenue recorded."));
    S.spend.show(p.spend.length ? h("div", { class: "pad" }, barList(p.spend, "alt")) : h("div", { class: "empty" }, "No spending recorded."));
  }

  /* ---- Gmail ---- */

  function mailRow(t) {
    var subject = plain(t.subject).replace(/^\[EXTERNAL\]\s*/i, "");
    return h("li", null,
      h("div", { class: "main" },
        h("div", { class: "title" }, link(t.url, clip(subject, 120))),
        h("div", { class: "meta" }, plain(t.from) + (t.count > 1 ? " \u00b7 " + t.count + " messages" : "")),
        h("div", { class: "meta" }, clip(plain(t.snippet), 130))),
      h("div", { class: "end" },
        t.unread ? h("span", { class: "pill accent" }, "Unread") : null,
        h("span", { class: "meta" }, shortWhen(t.date))));
  }

  function renderMail(which, payload) {
    var threads = parseThreads(payload);
    var sec = which === "act" ? S.mailAct : S.mailUnread;
    if (which === "act") {
      var unread = threads.filter(function (t) { return t.unread; }).length;
      document.getElementById("mail-aside").textContent = threads.length
        ? threads.length + (threads.length >= CONFIG.mailPage ? "+" : "") + " in 14 days, " + (unread ? unread + " unread" : "all read") : "Last 14 days";
    }
    if (!threads.length) {
      sec.show(h("div", { class: "empty" }, which === "act"
        ? "Nothing about payroll, payables, approvals or signatures in the last 14 days."
        : "No unread mail from the last 14 days."));
      return;
    }
    sec.show(h("ul", { class: "rows" }, threads.map(mailRow)));
  }

  /* ---- Google Calendar ---- */

  function eventDay(e) { return e.allDay ? e.start.slice(0, 10) : dayKey(new Date(e.start)); }

  function eventTime(e) {
    if (e.allDay) return "All day";
    var s = validDate(e.start), en = validDate(e.end);
    if (!s) return "";
    return F.time.format(s) + (en ? " \u2013 " + F.time.format(en) : "");
  }

  function dayHeading(day) {
    var d = utcNoon(day);
    var name = d ? F.dayOnly.format(d) : day;
    var gap = daysBetween(live.today, day);
    if (gap === 0) return "Today \u00b7 " + name;
    if (gap === 1) return "Tomorrow \u00b7 " + name;
    return name;
  }

  function renderCalendar(payload) {
    var events = parseEvents(payload).filter(function (e) { return e.allDay || validDate(e.start); });
    var declined = events.filter(function (e) { return e.reply === "declined"; }).length;
    live.week = events;
    S.calendar.setAside(events.length ? plural(events.length, "event") + (declined ? ", " + declined + " declined" : "") : "");

    if (!events.length) {
      S.calendar.show(h("div", { class: "empty" }, "Nothing on the calendar for the next 7 days."));
      return;
    }

    var nodes = [], list = null, lastDay = "";
    events.forEach(function (e) {
      var day = eventDay(e);
      if (day !== lastDay) {
        nodes.push(h("div", { class: "dayhead" + (day === live.today ? " today" : "") }, dayHeading(day)));
        list = h("ul", { class: "rows" });
        nodes.push(list);
        lastDay = day;
      }
      var off = e.reply === "declined";
      var pill = off ? h("span", { class: "pill" }, "Declined")
        : e.reply === "needsAction" ? h("span", { class: "pill warn" }, "Not answered")
        : e.reply === "tentative" ? h("span", { class: "pill warn" }, "Maybe")
        : null;
      var joinable = !off && /^https:\/\//i.test(e.join);
      list.appendChild(row(
        link(e.url, e.title),
        eventTime(e) + (e.people > 1 ? " \u00b7 " + e.people + " people" : ""),
        [pill, joinable ? h("span", { class: "meta" }, link(e.join, "Join")) : null],
        { off: off }));
    });
    S.calendar.show(nodes);
  }

  /* ---- Drive: rosters ---- */

  function exportStatus(file) {
    if (!file) { setStatus("export", "No roster summary was found in the export folder.", "Missing", "bad"); return; }
    var age = file.day ? daysBetween(file.day, live.today) : null;
    var meta = file.title + (file.day ? ", for " + showDate(file.day, true) : "");
    if (age === null) setStatus("export", meta, null, null, file.url);
    else if (age <= 0) setStatus("export", meta, "Today", "good", file.url);
    else if (age === 1) setStatus("export", meta, "Yesterday", "warn", file.url);
    else setStatus("export", meta, age + " days old", "bad", file.url);
  }

  function rosterState(t) {
    if (t.min && t.accepted < t.min) return { text: "Short " + (t.min - t.accepted), tone: "warn", bar: "warn" };
    if (t.max && t.accepted > t.max) return { text: "Over " + (t.accepted - t.max), tone: "", bar: "alt" };
    return { text: "In range", tone: "good", bar: "good" };
  }

  function drawRosters() {
    var r = live.roster;
    drawMeetingNumbers();
    if (!r) return;
    S.rosters.setAside(r.asOf ? "As of " + showDate(r.asOf, true) : "");
    if (!r.teams.length) {
      ["teams", "accepted", "pending", "short"].forEach(function (k) { emptyTile(k, "No teams listed"); });
      S.rosters.show(h("div", { class: "empty" }, "The latest roster summary has no teams in it."));
      return;
    }

    var sum = function (key) { return r.teams.reduce(function (s, t) { return s + t[key]; }, 0); };
    var shortTeams = r.teams.filter(function (t) { return t.min && t.accepted < t.min; }).length;
    var overTeams = r.teams.filter(function (t) { return t.max && t.accepted > t.max; }).length;
    setTile("teams", count(r.teams.length), r.asOf ? "as of " + showDate(r.asOf, false) : "");
    setTile("accepted", count(sum("accepted")), "of " + count(sum("invited")) + " invited");
    setTile("pending", count(sum("pending")), count(sum("declined")) + " declined");
    setTile("short", count(shortTeams), overTeams ? overTeams + " over their maximum" : "none over their maximum", shortTeams ? "neg" : "");

    var groups = ["All"];
    r.teams.forEach(function (t) { if (groups.indexOf(t.group) === -1) groups.push(t.group); });
    if (groups.indexOf(live.group) === -1) live.group = "All";

    var chips = h("div", { class: "chips" }, groups.map(function (g) {
      var n = g === "All" ? r.teams.length : r.teams.filter(function (t) { return t.group === g; }).length;
      var b = h("button", { class: "chip", type: "button", "aria-pressed": g === live.group ? "true" : "false" }, g + " " + n);
      b.addEventListener("click", function () { live.group = g; drawRosters(); });
      return b;
    }));

    var shown = r.teams.filter(function (t) { return live.group === "All" || t.group === live.group; });
    var table = h("div", { class: "tablewrap" }, h("table", null,
      h("thead", null, h("tr", null,
        h("th", null, "Team"), h("th", null, "Accepted"), h("th", null, "Roster size"),
        h("th", null, "Pending"), h("th", null, "Declined"), h("th", null, "New"), h("th", null, "Status"))),
      h("tbody", null, shown.map(function (t) {
        var st = rosterState(t);
        return h("tr", null,
          h("td", null, t.team, live.group === "All" ? [" ", h("span", { class: "kind" }, t.group)] : null),
          h("td", null, h("span", { class: "mini track" }, track(t.max ? t.accepted / t.max : 0, st.bar)), count(t.accepted)),
          h("td", null, t.min || t.max ? t.min + "\u2013" + t.max : "\u2014"),
          h("td", null, count(t.pending)),
          h("td", null, count(t.declined)),
          h("td", null, count(t.fresh)),
          h("td", null, h("span", { class: "pill" + (st.tone ? " " + st.tone : "") }, st.text)));
      }))));

    S.rosters.show([chips, table]);
  }

  /* ---- Drive: registration payments, added up over the latest daily summaries ---- */

  function drawRegistrations() {
    var files = live.exportFiles;
    if (!files.length) {
      S.registrations.setAside("");
      S.registrations.show(h("div", { class: "empty" }, "No daily payment summaries were found in the export folder."));
      S.registrations.note("");
      return;
    }
    var read = files.filter(function (f) { return live.exportDays[f.id] && live.exportDays[f.id].state === "ok"; });
    var failed = files.filter(function (f) { return live.exportDays[f.id] && live.exportDays[f.id].state === "failed"; });
    var days = files.map(function (f) { return f.day; }).filter(Boolean).sort();
    S.registrations.setAside(days.length ? showDate(days[0], false) + " \u2013 " + showDate(days[days.length - 1], true) : "");

    if (!read.length) {
      if (failed.length === files.length) {
        S.registrations.blank("The daily payment summaries couldn't be read from Drive.");
        S.registrations.note("Not loaded", "warn", button("Try again", function () {
          S.registrations.wait();
          files.forEach(function (f) {
            if (!reads[f.id]) return;
            live.exportDays[f.id] = { state: "loading", programs: [] };
            reads[f.id].autoRetried = false;
            reads[f.id].start();
          });
        }));
      }
      return;
    }

    var byProgram = {}, order = [];
    var perDay = read.map(function (f) {
      var net = 0;
      live.exportDays[f.id].programs.forEach(function (p) {
        if (!byProgram[p.program]) { byProgram[p.program] = { program: p.program, payments: 0, collected: 0, refunds: 0, fees: 0, net: 0 }; order.push(p.program); }
        var agg = byProgram[p.program];
        agg.payments += p.payments; agg.collected += p.collected; agg.refunds += p.refunds; agg.fees += p.fees; agg.net += p.net;
        net += p.net;
      });
      return { label: f.day ? showDate(f.day, false) : f.title, value: net, day: f.day };
    }).sort(function (a, b) { return a.day < b.day ? 1 : -1; });

    var programs = order.map(function (k) { return byProgram[k]; }).sort(function (a, b) { return b.net - a.net; });
    var total = programs.reduce(function (s, p) { return s + p.net; }, 0);
    live.regNet = { net: total, days: read.length };
    drawMeetingNumbers();
    var anyRefunds = programs.some(function (p) { return p.refunds !== 0; });

    var nodes = [];
    if (programs.length) {
      nodes.push(h("div", { class: "tablewrap" }, h("table", null,
        h("thead", null, h("tr", null,
          h("th", null, "Program"), h("th", null, "Payments"), h("th", null, "Collected"),
          anyRefunds ? h("th", null, "Refunds") : null, h("th", null, "Fees"), h("th", null, "Net"))),
        h("tbody", null, programs.map(function (p) {
          return h("tr", null,
            h("td", null, p.program), h("td", null, count(p.payments)), h("td", null, money(p.collected)),
            anyRefunds ? h("td", null, money(p.refunds)) : null, h("td", null, money(p.fees)), h("td", null, money(p.net)));
        }).concat([h("tr", null,
          h("td", null, h("strong", null, "Total")), h("td", null, ""), h("td", null, ""),
          anyRefunds ? h("td", null, "") : null, h("td", null, ""), h("td", null, h("strong", null, money(total))))])))));
    } else {
      nodes.push(h("div", { class: "empty" }, "No registration payments in these " + plural(read.length, "day") + "."));
    }
    nodes.push(h("h3", { class: "sub" }, "Net by day"));
    nodes.push(h("div", { class: "pad" }, barList(perDay, "accent")));
    S.registrations.show(nodes);
    S.registrations.note("Read " + read.length + " of " + files.length + (files.length === 1 ? " daily summary" : " daily summaries") +
      (failed.length ? "; " + failed.length + " couldn't be read" : ""), failed.length ? "warn" : "");
  }

  /* ---- Cycle: the finance team's recurring work ---- */

  var LANE_NAMES = { payroll: "Payroll", ap: "Payables", cards: "Cards", close: "Close", tax: "Tax" };

  /* The cycles that have dates. `area` is the Area name in the Finance Workflows sheet, `ids` the
     dated events that belong to the cycle, `mail` the Gmail search that finds its latest threads. */
  var CYCLES = PRIVATE.cycles;

  var C = {};   // cycle key -> the Section for that card's "latest" block

  function buildCycle() {
    var host = document.getElementById("cycle-cards");
    CYCLES.forEach(function (c) {
      var evidence = h("div", { "data-evidence": true },
        h("h3", { class: "sub" }, c.mail ? "Latest in mail" : "Where it stands"),
        h("div", { class: "body flush", "data-body": true }),
        h("footer", { "data-foot": true }));
      host.appendChild(h("section", { class: "card", id: "cyc-" + c.key },
        h("header", null, h("h2", null, c.name), h("span", { class: "aside" }, c.cadence)),
        h("div", { "data-next": true }),
        h("h3", { class: "sub", "data-runhead": true }, "Steps and owners"),
        h("div", { "data-steps": true }),
        WEB ? WEB.mailLink(c.mail) : evidence));
      C[c.key] = new Section(evidence);
    });
  }

  function inDays(day) {
    var n = daysBetween(live.today, day);
    return n === 0 ? "Today" : n === 1 ? "Tomorrow" : "In " + n + " days";
  }

  function dayLabel(day) {
    var d = utcNoon(day);
    return d ? F.dayOnly.format(d) : String(day);
  }

  function weekStart(day) { return shiftDay(day, -((weekday(day) + 6) % 7)); }   // the Monday of that week

  /* The first month QuickBooks has not closed, and the date its financials were due. */
  function openMonth() {
    var next = live.closed ? dayParts(shiftDay(live.closed, 1)) : null;
    if (!next) return null;
    var after = next.y * 12 + next.m;   // index of the month after the open one
    return {
      year: next.y, month: next.m, name: MONTH_NAMES[next.m - 1],
      target: mkDay(Math.floor(after / 12), after % 12 + 1, CONFIG.rhythm.closeTarget)
    };
  }

  /* Tiles, the six-week list and each cycle's next dates. Needs no connector: the dates come from the rhythm. */
  function drawCycleDates() {
    var events = cycleEvents(live.today, CONFIG.cycleDays, CONFIG.rhythm);
    function first(test) {
      for (var i = 0; i < events.length; i++) if (test(events[i])) return events[i];
      return null;
    }

    var pay = first(function (e) { return e.id === "payday"; });
    var run = first(function (e) { return e.id === "payables"; });
    var card = first(function (e) { return e.lane === "cards"; });
    var close = first(function (e) { return e.id === "close"; });
    var open = openMonth();
    var sofar = function (key, day) {                    // how far along the run for that day is, where steps are ticked
      var c = LISTS && firstOf(CYCLES, function (x) { return x.key === key; }), st = c ? runState(c) : null;
      return st && st.total && st.run.due === day ? " \u00b7 " + st.done + " of " + st.total + " done" : "";
    };
    if (pay) setTile("c-payroll", dayLabel(pay.day), inDays(pay.day) + (pay.note ? " \u00b7 " + softFirst(pay.note) : "") + sofar("payroll", pay.day));
    if (run) setTile("c-ap", dayLabel(run.day), inDays(run.day) + sofar("ap", run.day));
    if (card) setTile("c-cards", dayLabel(card.day), card.title);
    if (open) {
      setTile("c-close", open.name, "Next to close in QuickBooks \u00b7 target " +
        (open.target < live.today ? "was " : "") + showDate(open.target, false));
    } else if (close) {
      setTile("c-close", dayLabel(close.day), close.title);
    }

    var nodes = [], list = null, lastWeek = "";
    var thisWeek = weekStart(live.today);
    events.forEach(function (e) {
      var wk = weekStart(e.day);
      if (wk !== lastWeek) {
        var gap = Math.round(daysBetween(thisWeek, wk) / 7);
        nodes.push(h("div", { class: "dayhead" + (gap === 0 ? " today" : "") },
          gap === 0 ? "This week" : gap === 1 ? "Next week" : "Week of " + showDate(wk, false)));
        list = h("ul", { class: "rows" });
        nodes.push(list);
        lastWeek = wk;
      }
      list.appendChild(h("li", { class: "tl" + (e.day === live.today ? " now" : "") },
        h("div", { class: "date" }, dayLabel(e.day)),
        h("div", { class: "main" },
          h("div", { class: "title" }, e.title),
          e.note ? h("div", { class: "meta" }, e.note) : null),
        h("div", { class: "end" }, h("span", { class: "kind" }, LANE_NAMES[e.lane] || e.lane))));
    });
    S.timeline.setAside(plural(events.length, "date"));
    S.timeline.show(nodes);
    S.timeline.note("");

    CYCLES.forEach(function (c) {
      // the next occurrence of each of the cycle's dated events, soonest first
      var rows = c.ids.map(function (id) { return first(function (e) { return e.id === id; }); })
        .filter(Boolean)
        .sort(function (a, b) { return a.day < b.day ? -1 : a.day > b.day ? 1 : 0; })
        .map(function (e) {
          return row(e.title, e.note, [dayLabel(e.day), h("span", { class: "meta" }, inDays(e.day))]);
        });
      if (c.key === "close" && open && open.target < live.today) {
        rows.unshift(row(open.name + " " + open.year + " is still open in QuickBooks",
          "Its financials were targeted for " + showDate(open.target, true), h("span", { class: "pill warn" }, "Open")));
      }
      swap(document.querySelector("#cyc-" + c.key + " [data-next]"), rows.length ? h("ul", { class: "rows" }, rows) : null);
    });
  }

  function ownerKind(owner) {
    if (CONFIG.me.test(owner)) return "me";
    if (!owner || /^(not\b|tbd|unassigned|none|\?)/i.test(owner)) return "none";
    return "other";
  }

  function ownerPill(owner) {
    var kind = ownerKind(owner);
    if (kind === "me") return h("span", { class: "pill accent" }, "You");
    if (kind === "none") return h("span", { class: "pill warn" }, owner || "No owner");
    return h("span", { class: "pill", title: owner }, owner.replace(/\s*\(.*$/, ""));
  }

  function stepRow(s, withArea) {
    var meta = (withArea ? [s.area, s.frequency] : [s.id, s.frequency, s.systems]).filter(Boolean).join(" \u00b7 ");
    return row(s.step, meta, ownerPill(s.owner));
  }

  function sameArea(a, b) { return String(a).trim().toLowerCase() === String(b).trim().toLowerCase(); }

  /* ---- Runs: one round of each cycle (this pay day, this week's payables, this statement, this month's close)
     with its steps to tick off. The ticks are kept on the web version only, in the collection "runs":
     run -> { done: { step: the day it was ticked } }. In Claude the same run is shown by its dates alone. ---- */

  var RUNS_SINCE = "2027-01-01";                       // a run that was over before this day was never ticked anywhere

  function runKind(c) {
    return c.ids.indexOf("payday") !== -1 ? "payroll" : c.ids.indexOf("payables") !== -1 ? "weekly" : c.ids.indexOf("cardclose") !== -1 ? "cards" : "close";
  }
  function runName(c, r) {
    var kind = runKind(c);
    return kind === "payroll" ? "Pay day " + dayLabel(r.due) : kind === "weekly" ? "Week of " + dayLabel(r.due) : MONTH_NAMES[r.month - 1] + (kind === "cards" ? " statement" : " close");
  }

  /* The steps that belong to every run of a cycle, and the ones that come round less often. */
  function runSteps(c) {
    var kind = runKind(c), every = kind === "payroll" ? /twice|semi|pay ?day|pay period/i : kind === "weekly" ? /week/i : /month/i, seen = {};
    var all = live.workflow.steps.filter(function (s) { return sameArea(s.area, c.area); });
    var own = all.filter(function (s) { return !s.frequency || every.test(s.frequency); });
    if (!own.length) own = all;
    return {
      steps: own.map(function (s) { var k = stepKey(s.id || s.step); while (seen[k]) k += "-x"; seen[k] = true; return { key: k, s: s }; }),
      other: all.filter(function (s) { return own.indexOf(s) === -1; })
    };
  }

  /* The run of a cycle that is on now, or the next one when none is. Null until the steps have loaded. */
  function runState(c) {
    var R = live.runs, t = live.today;
    if (live.workflow.state !== "ok") return null;
    var kind = runKind(c), list = cycleRuns(kind, t, CONFIG.rhythm), parts = runSteps(c);
    var count = function (r) { var d = R.ticks[c.key + "-" + r.key] || {}; return parts.steps.filter(function (x) { return d[x.key]; }).length; };
    var begun = list.filter(function (r) { return r.from <= t; }), cur = begun[begun.length - 1] || null;
    if (kind === "close") {
      var open = openMonth();                            // QuickBooks says which month is really still open
      if (open) cur = firstOf(list, function (r) { return r.year === open.year && r.month === open.month; })
        || { key: open.year + "-" + pad2(open.month), from: shiftDay(open.target, 1 - CONFIG.rhythm.closeTarget), due: open.target, year: open.year, month: open.month };
    } else if (cur && cur.due < t && (!LISTS || (cur.due < RUNS_SINCE && !count(cur)))) {
      cur = null;                                        // over, and nothing here can say whether it was finished
    }
    var next = firstOf(list, function (r) { return r.from > t && (!cur || r.from > cur.from); }) || null, run = cur || next;
    if (!run) return null;
    var id = c.key + "-" + run.key, done = count(run), total = parts.steps.length, ahead = run.from > t;
    return { c: c, run: run, id: id, name: runName(c, run), next: run === next ? null : next, ahead: ahead, steps: parts.steps, other: parts.other, ticks: R.ticks[id] || {},
      done: done, total: total, left: total - done, late: LISTS && !ahead && total > done && run.due < t, today: !ahead && run.due === t };
  }

  /* Runs with steps still open whose day is today or has gone by. */
  function runsDue() {
    return LISTS ? CYCLES.map(runState).filter(function (st) { return st && st.left && (st.late || st.today); }) : [];
  }

  function saveRun(id, next, say, back) {
    var R = live.runs, had = R.ticks[id] || {};
    R.ticks[id] = next;
    drawRuns();
    writeDoc("runs", id, function (ref) { return ref.set({ done: next, updatedAt: stampNow() }); }).then(function () {
      if (say) toast(say, back ? null : function () { saveRun(id, had, "Put back", true); });
    }, function (err) { R.ticks[id] = had; drawRuns(); toast(dbText(err)); });
  }
  function tickRun(st, keys, on) {
    var next = Object.assign({}, st.ticks);
    keys.forEach(function (k) { if (on) next[k] = live.today; else delete next[k]; });
    saveRun(st.id, next, on ? (keys.length > 1 ? plural(keys.length, "step") + " done" : "Done") : "Not done yet");
  }
  function subscribeRuns() {
    var R = live.runs;
    try {
      live.proj.db.collection("runs").onSnapshot(function (snap) {
        var next = {};
        snap.docs.forEach(function (d) { var v = d.exists && d.data(); if (v && v.done && typeof v.done === "object") next[d.id] = v.done; });
        R.ticks = next;
        R.canTick = true;
        drawRuns();
      }, function () { R.canTick = false; drawRuns(); });
    } catch (e) { R.canTick = false; }
  }
  function drawRuns() { drawSteps(); drawCycleDates(); drawBrief(); }

  function runPill(st) {
    if (LISTS && st.total && !st.left) return h("span", { class: "pill good" }, "Done");
    if (st.ahead) return h("span", { class: "pill" }, "Starts " + dayLabel(st.run.from));
    if (st.late) return h("span", { class: "pill bad" }, "Was due " + dayLabel(st.run.due));
    return h("span", { class: "pill" + (st.today ? " warn" : "") }, st.today ? "Due today" : "Due " + dayLabel(st.run.due));
  }

  function drawRun(card, st) {
    var R = live.runs, c = st.c, nodes = [], mine = function () { var now = runState(c); return now && now.id === st.id ? now : null; };
    swap(card.querySelector("[data-runhead]"), [h("span", null, st.name), runPill(st), LISTS ? h("span", { class: "meta" }, st.done + " of " + st.total + " done") : null]);
    if (LISTS && !st.left && !R.open[st.id]) {
      nodes.push(h("div", { class: "sortbtns" }, button("Show the " + st.total + " steps", function () { R.open[st.id] = true; drawSteps(); })));
    } else if (LISTS) {
      nodes.push(h("ul", { class: "rows" }, st.steps.map(function (x) {
        var on = !!st.ticks[x.key], box = h("input", { type: "checkbox", class: "tick", "aria-label": "Done: " + x.s.step, disabled: !R.canTick });
        box.checked = on;
        box.addEventListener("change", function () { var now = mine(); if (now) tickRun(now, [x.key], box.checked); });
        return h("li", { class: "todo" + (on ? " done" : "") }, box,
          h("div", { class: "main" }, h("div", { class: "title" }, x.s.step), h("div", { class: "meta" }, [x.s.id, x.s.systems].filter(Boolean).join(" \u00b7 "))),
          h("div", { class: "end" }, ownerPill(x.s.owner)));
      })));
      var rest = st.steps.filter(function (x) { return !st.ticks[x.key]; }).map(function (x) { return x.key; });
      if (rest.length > 1 && R.canTick) {
        nodes.push(h("div", { class: "sortbtns" }, button("Mark " + (rest.length === st.total ? "all " : "the other ") + rest.length + " done", function () { var now = mine(); if (now) tickRun(now, rest, true); })));
      }
    } else {
      nodes.push(h("ul", { class: "rows" }, st.steps.map(function (x) { return stepRow(x.s, false); })),
        h("div", { class: "sortbtns" }, link(ON_WEB + "cycle", "Tick these off on the web version")));
    }
    if (st.next) nodes.push(h("p", { class: "footnote" }, "Next: " + runName(c, st.next) + ", from " + dayLabel(st.next.from) + "."));
    if (st.other.length) {
      var more = h("details", { class: "quiet", open: !!R.open["more-" + c.key] }, h("summary", null, "Not part of every run \u00b7 " + st.other.length),
        h("ul", { class: "rows" }, st.other.map(function (s) { return stepRow(s, false); })));
      more.addEventListener("toggle", function () { R.open["more-" + c.key] = more.open; });
      nodes.push(more);
    }
    swap(card.querySelector("[data-steps]"), nodes);
  }

  /* Steps and owners, from the Finance Workflows sheet. */
  function drawSteps() {
    var w = live.workflow;
    var waiting = function () { return [h("div", { class: "skel" }), h("div", { class: "skel short" })]; };
    var host = document.getElementById("cycle-cards"), focus = document.activeElement;
    var at = host.contains(focus) && focus.className === "tick" ? Array.prototype.indexOf.call(host.querySelectorAll(".tick"), focus) : -1;

    CYCLES.forEach(function (c) {
      var card = document.getElementById("cyc-" + c.key), box = card && card.querySelector("[data-steps]");
      if (!box) return;
      var plain = function (node) { swap(card.querySelector("[data-runhead]"), "Steps and owners"); swap(box, node); };
      if (w.state === "loading") { plain(waiting()); return; }
      if (w.state === "failed") { plain(h("div", { class: "empty" }, w.text)); return; }
      var st = runState(c);
      if (st && st.total) drawRun(card, st);
      else plain(h("div", { class: "empty" }, "No steps are listed under \u201c" + c.area + "\u201d in the sheet."));
    });
    if (at !== -1) { var again = host.querySelectorAll(".tick")[at]; if (again) again.focus({ preventScroll: true }); }

    var others = document.getElementById("cycle-others"), band = document.getElementById("others-band");
    if (w.state !== "ok") {
      swap(others, null);
      band.hidden = true;
      return;
    }

    var areas = [];
    w.steps.forEach(function (s) {
      var known = CYCLES.some(function (c) { return sameArea(c.area, s.area); });
      if (!known && s.area && areas.indexOf(s.area) === -1) areas.push(s.area);
    });
    swap(others, areas.map(function (area) {
      var steps = w.steps.filter(function (s) { return s.area === area; });
      return h("section", { class: "card" },
        h("header", null, h("h2", null, area), h("span", { class: "aside" }, plural(steps.length, "step"))),
        h("ul", { class: "rows" }, steps.map(function (s) { return stepRow(s, false); })));
    }));
    band.hidden = !areas.length;

    var mine = w.steps.filter(function (s) { return ownerKind(s.owner) === "me"; });
    var unowned = w.steps.filter(function (s) { return ownerKind(s.owner) === "none"; });
    S.mine.setAside(plural(mine.length, "step"));
    S.mine.show(mine.length
      ? h("ul", { class: "rows" }, mine.map(function (s) { return stepRow(s, true); }))
      : h("div", { class: "empty" }, "No step in the sheet has you as its owner."));
    S.unowned.setAside(plural(unowned.length, "step"));
    S.unowned.show(unowned.length
      ? h("ul", { class: "rows" }, unowned.map(function (s) { return stepRow(s, true); }))
      : h("div", { class: "empty" }, "Every step in the sheet has an owner."));
  }

  function renderWorkflow(payload) {
    var w = parseWorkflow(payload);
    if (!w.found) {
      var node = sheetNode(payload);
      if (node && !F_.sheetCells) {
        // the first answer named the workbook but carried no cells: ask for the tab itself
        F_.sheet.spec.silent = true;
        F_.sheetCells = new Feed({
          server: CONFIG.docs, tool: "read",
          input: {
            ref: { object: "node", id: node },
            container: { kind: "project", id: CONFIG.workflowSheet },
            engine: "workbook",
            payload: { kind: "readCells", sheet: CONFIG.workflowTab, range: "A1:M400" }
          },
          stale: 10 * MIN, keep: DAY, core: true, sections: [S.mine, S.unowned], render: renderWorkflow,
          onGone: function (text) { live.workflow = { state: "failed", text: text, steps: [] }; drawSteps(); }
        });
        F_.sheetCells.start();
        return;
      }
      live.workflow = { state: "failed", text: "The Finance Workflows sheet didn't come back as a table of steps.", steps: [] };
      drawSteps();
      throw new Error("no table of steps in the answer");
    }
    live.workflow = { state: "ok", text: "", steps: w.steps };
    drawSteps();
  }

  function cycleMailRow(t) {
    var subject = plain(t.subject).replace(/^\[EXTERNAL\]\s*/i, "");
    return row(link(t.url, clip(subject, 110)),
      plain(t.from) + (t.count > 1 ? " \u00b7 " + t.count + " messages" : ""),
      h("span", { class: "meta" }, shortWhen(t.date)));
  }

  /* The close card: the books' closing date, and the package file for the month being closed. */
  function drawCloseEvidence() {
    var t = live.pkgTarget, file = (live.pkgFiles || [])[0];
    var rows = [row("Books in QuickBooks",
      live.closed ? "Closed through " + showDate(live.closed, true) : "No closing date read from QuickBooks", null)];
    if (file) {
      var saved = validDate(file.modified);
      rows.push(row(link(file.url, file.title), "Monthly package" + (saved ? " \u00b7 saved " + when(saved) : ""), null));
    } else if (t) {
      rows.push(row("No package file found", "Looked in Drive for \u201c" + t.name + " " + t.year + " Package\u201d", null));
    }
    C.close.show(h("ul", { class: "rows" }, rows));
  }

  /* Look in Drive for the package of the first month that is still open (or last month, if QuickBooks can't say). */
  function syncPackageFeed() {
    if (WEB || !live.started.cycle || !live.mcp || live.none || live.halted) return;
    var target = openMonth();
    if (!target) {
      if (!(F_.context.hasData || F_.context.code)) return;   // QuickBooks hasn't answered yet
      var t = dayParts(live.today), index = t.y * 12 + (t.m - 1) - 1;
      target = { year: Math.floor(index / 12), month: index % 12 + 1, name: MONTH_NAMES[index % 12] };
    }
    var key = target.year + "-" + target.month;
    if (F_.pkg && live.pkgKey === key) return;
    if (F_.pkg) F_.pkg.drop();
    live.pkgKey = key;
    live.pkgTarget = target;
    live.pkgFiles = [];
    C.close.filled = false;
    F_.pkg = new Feed({
      server: CONFIG.drive, tool: "search_files",
      input: {
        query: "title contains '" + target.name + " " + target.year + " Package'",
        excludeContentSnippets: true, orderBy: "modifiedTime desc", pageSize: 3
      },
      stale: 15 * MIN, keep: DAY, core: true, sections: [C.close],
      render: function (p) { live.pkgFiles = parseFiles(p); drawCloseEvidence(); }
    });
    F_.pkg.start();
  }

  /* ---- Meetings: one card per recurring call ---- */

  /* What the hub knows about each recurring call. `series` holds the calendar's own ids for the
     recurring events (`match` on the title covers a call that gets re-created), `notes` is the
     Drive id of its running-notes doc, and `numbers` are the figures that call needs. */
  var MEETINGS = PRIVATE.meetings;

  function firstOf(list, test) {
    for (var i = 0; i < list.length; i++) if (test(list[i])) return list[i];
    return null;
  }

  function lowerFirst(s) { s = String(s || ""); return s.charAt(0).toLowerCase() + s.slice(1); }

  function isMine(owner) { return PRIVATE.mine.test(String(owner || "")); }

  /* Recurring events grouped into calls; everything else is a one-off. */
  function meetingGroups(events) {
    var groups = [], byKey = {}, singles = [];
    events.forEach(function (e) {
      var title = e.title.trim();
      var conf = firstOf(MEETINGS, function (m) {
        return (e.series && m.series.indexOf(e.series) !== -1) || (m.match && m.match.test(title));
      });
      if (!e.series && !conf) { singles.push(e); return; }
      var key = conf ? "c:" + conf.key : "s:" + e.series;
      if (!byKey[key]) { byKey[key] = { key: key, conf: conf, events: [] }; groups.push(byKey[key]); }
      byKey[key].events.push(e);
    });
    return { groups: groups, singles: singles };
  }

  function isUpcoming(e, now) {
    if (e.allDay) return (e.end ? e.end.slice(0, 10) : e.start.slice(0, 10)) > live.today;
    var end = validDate(e.end) || validDate(e.start);
    return !!end && end.getTime() > now;
  }

  function replyPill(e) {
    if (e.reply === "declined") return h("span", { class: "pill" }, "Declined");
    if (e.reply === "needsAction") return h("span", { class: "pill warn" }, "Not answered");
    if (e.reply === "tentative") return h("span", { class: "pill warn" }, "Maybe");
    return null;
  }

  function actionPill(owner) {
    owner = String(owner || "");
    if (!owner) return null;
    if (PRIVATE.me.test(owner)) return h("span", { class: "pill accent" }, "You");
    if (isMine(owner)) return h("span", { class: "pill accent", title: owner }, clip(owner, 26));
    return h("span", { class: "pill", title: owner }, clip(owner.replace(/\s*\(.*$/, ""), 26));
  }

  function retryButton(feed, before) {
    return button("Try again", function () {
      var ask = feed.code === "approval_required" || feed.code === "consent_required";
      if (before) before();
      feed.autoRetried = false;
      if (ask) feed.ask(); else feed.start();
    });
  }

  /* One figure for a meeting card, from whatever the other views have already loaded. */
  function metric(key) {
    var teams = live.roster && live.roster.teams.length ? live.roster.teams : null;
    function nextEvent(id) {
      return firstOf(cycleEvents(live.today, CONFIG.cycleDays, CONFIG.rhythm), function (e) { return e.id === id; });
    }
    function total(field) { return teams.reduce(function (s, t) { return s + t[field]; }, 0); }
    var e, open, m, hit;
    switch (key) {
      case "cash": return { label: "Cash on hand", value: live.acct ? short(live.acct.cash) : "" };
      case "card": return { label: "Card balance", value: live.acct ? short(live.acct.cardOwed) : "" };
      case "ap": return { label: "Bills to pay", value: live.aging ? (live.aging.empty ? money(0) : short(live.aging.total)) : "" };
      case "net": return { label: "Net, year to date", value: live.pnlData ? short(live.pnlData.net) : "" };
      case "close": open = openMonth(); return { label: "Next month to close", value: open ? open.name : "" };
      case "payroll": e = nextEvent("payday"); return { label: "Next payroll", value: e ? dayLabel(e.day) : "" };
      case "payables": e = nextEvent("payables"); return { label: "Next payables run", value: e ? dayLabel(e.day) : "" };
      case "accepted": return { label: "Players accepted", value: teams ? count(total("accepted")) : "" };
      case "pending": return { label: "Invites pending", value: teams ? count(total("pending")) : "" };
      case "short": return { label: "Teams under minimum",
        value: teams ? count(teams.filter(function (t) { return t.min && t.accepted < t.min; }).length) : "" };
      case "reg": return { label: "Registrations, " + (live.regNet ? live.regNet.days : CONFIG.exportDays) + " days",
        value: live.regNet ? money(live.regNet.net) : "" };
    }
    m = /^(rev|spend):(.+)$/.exec(key);
    if (!m) return null;
    hit = live.pnlData ? firstOf(m[1] === "rev" ? live.pnlData.income : live.pnlData.spend, function (x) {
      return x.label.toLowerCase() === m[2].toLowerCase();
    }) : null;
    return { label: m[2] + (m[1] === "rev" ? " revenue" : " spending"), value: live.pnlData ? (hit ? short(hit.value) : money(0)) : "" };
  }

  function numbersStrip(keys) {
    if (WEB) keys = keys.filter(function (k) { var m = metric(k); return m && m.value; });
    if (!keys.length) return null;
    return h("div", { class: "nums" }, keys.map(function (k) {
      var m = metric(k);
      if (!m) return null;
      return h("div", null,
        h("div", { class: "k", title: m.label }, m.label),
        h("div", { class: "v" + (m.value ? "" : " wait") }, m.value || "\u2014"));
    }));
  }

  /* Links someone put in the calendar invite (an agenda sheet, a folder). Read in an inert document. */
  function descLinks(desc) {
    var out = [], seen = {};
    if (!desc || desc.indexOf("<a") === -1) return out;
    try {
      var doc = new DOMParser().parseFromString(desc, "text/html");
      Array.prototype.forEach.call(doc.querySelectorAll("a[href]"), function (a) {
        var href = a.getAttribute("href") || "";
        if (!/^https:\/\//i.test(href) || seen[href] || out.length >= 3) return;
        seen[href] = true;
        var text = (a.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || /^https?:\/\//i.test(text)) {
          text = /docs\.google\.com\/spreadsheets/.test(href) ? "Google Sheet"
            : /docs\.google\.com\/document/.test(href) ? "Google Doc"
            : /drive\.google\.com\/drive\/folders/.test(href) ? "Drive folder" : "Link";
        } else if (text === text.toUpperCase()) {
          text = text.charAt(0) + text.slice(1).toLowerCase();
        }
        out.push({ url: href, text: clip(text, 40) });
      });
    } catch (e) { /* no links, then */ }
    return out;
  }

  /* "Mondays 1:30 PM", once per recurring event in the group */
  function cadence(events) {
    var by = {}, order = [];
    events.forEach(function (e) {
      if (e.allDay || !validDate(e.start)) return;
      var k = e.series || e.title;
      if (!by[k]) { by[k] = []; order.push(k); }
      by[k].push(new Date(e.start));
    });
    return order.map(function (k) {
      var list = by[k], day = F.weekdayLong.format(list[0]);
      var same = list.every(function (d) { return F.weekdayLong.format(d) === day; });
      return list.length >= 2 && same ? day + "s " + F.time.format(list[0]) : plural(list.length, "date") + " in " + SPAN;
    }).join(" \u00b7 ");
  }

  /* What there is to say about one call, boiled down: the newest agenda, who owes what, what was decided.
     Read from its running-notes doc, or from its newest Gemini notes when it has no such doc. */
  function digest(g) {
    var M = live.meet;
    var out = {
      state: "ok", text: "", feed: null, agenda: [], agendaDay: "", yours: [], others: [], done: 0, actionsDay: "",
      decisions: [], decisionsDay: "", recap: "", recapDay: "", recapTitle: "Recap", suggested: false, links: [], stamp: ""
    };
    var sortOut = function (list) {
      list.forEach(function (a) {
        if (a.done) out.done++;
        else (isMine(a.owner) ? out.yours : out.others).push(a);
      });
    };

    if (g.conf && g.conf.notes) {
      var d = M.docs[g.conf.notes] || { state: "loading" };
      out.state = d.state;
      if (d.state === "failed") { out.text = d.text; out.feed = F_.meetDocs[g.conf.notes]; }
      if (d.state !== "ok") return out;
      var entries = d.notes.entries, latest = entries[0];
      var acts = firstOf(entries, function (e) { return e.actions.length > 0; });
      var decs = firstOf(entries, function (e) { return e.decisions.length > 0; });
      var recap = firstOf(entries, function (e) { return !!e.recap; });
      if (latest) { out.agenda = latest.agenda.map(function (a) { return a.text; }); out.agendaDay = latest.day; out.suggested = !!latest.suggested; }
      if (acts) { sortOut(acts.actions); out.actionsDay = acts.day; }
      if (decs) { out.decisions = decs.decisions; out.decisionsDay = decs.day; }
      if (recap) { out.recap = recap.recap; out.recapDay = recap.day; out.recapTitle = recap.recapTitle || "Recap"; }
      if (/^https:\/\//i.test(d.url)) out.links.push({ url: d.url, text: "Running notes" });
      if (latest && latest.last) out.links.push({ url: latest.last.url, text: "Gemini notes from last time" });
      out.stamp = d.stamp || "";
      return out;
    }

    var s = M.gem[g.events[0].title.trim()];
    if (!s || s.state === "loading" || s.state === "reading") { out.state = "loading"; return out; }
    if (s.state === "failed") { out.state = "failed"; out.text = s.text; return out; }
    if (s.state === "none") { out.state = "none"; return out; }
    sortOut(s.steps || []);
    if (s.file) {
      out.actionsDay = s.file.day;
      if (/^https:\/\//i.test(s.file.url)) out.links.push({ url: s.file.url, text: "Gemini notes" + (s.file.day ? " from " + dayLabel(s.file.day) : "") });
    }
    return out;
  }

  /* When a call next happens for you: the first date you haven't declined, and any you have before it. */
  function schedule(g, now) {
    var upcoming = g.events.filter(function (e) { return isUpcoming(e, now); });
    var mine = firstOf(upcoming, function (e) { return e.reply !== "declined"; });
    return {
      next: mine || upcoming[0] || null,
      out: !mine && upcoming.length > 0,
      skipped: mine ? upcoming.slice(0, upcoming.indexOf(mine)) : []
    };
  }

  /* A call goes by the name of the date being shown (two series can share one set of notes). */
  function callName(c) { return (c.s.next || c.g.events[0]).title.trim(); }

  function withWhom(e) {
    if (e.others.length && e.others.length <= 3) return "with " + e.others.join(", ");
    return e.people > 1 ? e.people + " people" : "";
  }

  /* An action item as a row. Gemini's items open with a short bold phrase: that is the line, the rest is detail. */
  function actionRow(a, showOwner, meta) {
    var detail = [a.lead ? a.rest : "", meta || ""].filter(Boolean).join(" \u00b7 ");
    return row(a.lead || a.text, detail, showOwner ? actionPill(a.owner) : null);
  }

  function pointList(items) {
    return h("ol", { class: "agenda" }, items.map(function (t) { return h("li", null, t); }));
  }

  /* "On the agenda" for a call still to come, "Last agenda" once its date has passed. */
  function agendaTitle(x) {
    if (x.suggested) return "Suggested topics";
    if (!x.agendaDay) return "Agenda";
    return x.agendaDay >= live.today ? "On the agenda" : "Last agenda \u00b7 " + showDate(x.agendaDay, false);
  }

  /* A part of a call that stays folded until it is wanted. Whether it is open survives a redraw. */
  function fold(key, label, body) {
    var M = live.meet;
    var node = h("details", { open: !!M.more[key] }, h("summary", { "data-k": key }, label), body);
    node.addEventListener("toggle", function () { M.more[key] = node.open; });
    return node;
  }

  function agendaAndYours(x, limit) {
    var left = h("div", null, h("h3", { class: "sub" }, "For you" + (x.yours.length ? " \u00b7 " + x.yours.length : "")),
      x.yours.length
        ? h("ul", { class: "rows" }, x.yours.slice(0, limit || x.yours.length).map(function (a) { return actionRow(a, /\band\b|,/i.test(a.owner)); }))
        : h("p", { class: "ptext muted" }, "Nothing assigned to you."),
      limit && x.yours.length > limit ? h("p", { class: "ptext muted" }, "+ " + (x.yours.length - limit) + " more") : null);
    var right = h("div", null, h("h3", { class: "sub" }, agendaTitle(x)),
      x.agenda.length ? pointList(x.agenda.slice(0, limit ? limit + 2 : x.agenda.length))
        : h("p", { class: "ptext muted" }, "No agenda written yet."),
      limit && x.agenda.length > limit + 2 ? h("p", { class: "ptext muted" }, "+ " + (x.agenda.length - limit - 2) + " more") : null);
    return h("div", { class: "split" }, x.agenda.length || x.agendaDay ? right : null, left);
  }

  /* The next call you are in, with what it is about and what you owe it. */
  function drawHero(groups, now) {
    var host = document.getElementById("meet-hero"), M = live.meet;
    var line = M.cal.events.filter(function (e) { return !e.allDay && e.reply !== "declined" && isUpcoming(e, now); });
    var e = line[0];
    if (!e) {
      swap(host, h("section", { class: "card hero" }, h("div", { class: "herohead" }, h("div", null,
        h("div", { class: "eyebrow" }, "Next call"), h("h2", null, "Nothing booked"),
        h("p", { class: "meta" }, "The next " + SPAN + " are clear.")))));
      return;
    }
    var g = firstOf(groups, function (x) { return x.events.indexOf(e) !== -1; });
    var x = g ? digest(g) : null;
    var day = eventDay(e), start = validDate(e.start);
    var soon = start && start.getTime() <= now ? "on now" : inDays(day).toLowerCase();
    var btns = [];
    if (/^https:\/\//i.test(e.join)) btns.push(h("a", { class: "button primary", href: e.join, rel: "noopener noreferrer" }, "Join"));
    if (x && x.links[0]) btns.push(h("a", { class: "button", href: x.links[0].url, rel: "noopener noreferrer" }, x.links[0].text.split(" from ")[0]));

    var after = line.slice(1, 3).map(function (n) {
      return n.title.trim() + ", " + (eventDay(n) === day ? "" : dayLabel(eventDay(n)) + " at ") + F.time.format(new Date(n.start));
    });
    swap(host, h("section", { class: "card hero" },
      h("div", { class: "herohead" },
        h("div", null,
          h("div", { class: "eyebrow" }, "Next call \u00b7 " + soon),
          h("h2", null, link(e.url, e.title.trim())),
          h("p", { class: "meta" }, [dayLabel(day) + ", " + eventTime(e), withWhom(e)].filter(Boolean).join(" \u00b7 "), " ", replyPill(e))),
        btns.length ? h("div", { class: "herobtns" }, btns) : null),
      x && x.state === "loading" ? [h("div", { class: "skel" }), h("div", { class: "skel short" })] : null,
      x && x.state === "ok" && (x.agenda.length || x.yours.length) ? agendaAndYours(x, 3) : null,
      after.length ? h("p", { class: "after" }, h("strong", null, "After that: "), after.join(" \u00b7 ")) : null));
  }

  /* One line per recurring call; a click opens it. Only one is open at a time. */
  function callRow(c) {
    var M = live.meet, g = c.g, x = c.x, e = c.s.next, open = M.open === g.key;
    var name = callName(c);
    var peek = x.state === "loading" ? "Reading the notes\u2026"
      : x.state === "failed" ? "The notes didn't load"
      : x.agenda.length ? x.agenda.slice(0, 3).join(" \u00b7 ")
      : x.yours.length || x.others.length ? plural(x.yours.length + x.others.length, "next step") + " in the latest notes"
      : "No notes yet";
    var head = h("button", { class: "callhead", type: "button", "data-k": g.key, "aria-expanded": open ? "true" : "false" },
      h("span", { class: "cal" + (c.s.out ? " off" : "") },
        h("span", { class: "dow" }, e ? F.dow.format(utcNoon(eventDay(e))) : "\u2014"),
        h("span", { class: "dom" }, e ? showDate(eventDay(e), false) : "")),
      h("span", { class: "what" },
        h("span", { class: "name" }, name),
        h("span", { class: "meta" }, [cadence(g.events), e ? withWhom(e) : ""].filter(Boolean).join(" \u00b7 ")),
        h("span", { class: "peek" }, peek)),
      h("span", { class: "flags" },
        x.yours.length ? h("span", { class: "pill accent" }, x.yours.length + " for you") : null,
        e ? replyPill(e) : null),
      h("span", { class: "chev", "aria-hidden": "true" }));
    head.addEventListener("click", function () { M.open = open ? "" : g.key; drawMeetings(); });
    return h("li", { class: "call" + (open ? " open" : "") }, head, open ? callDetail(c) : null);
  }

  function callDetail(c) {
    var g = c.g, x = c.x, e = c.s.next, kids = [];
    if (c.s.skipped.length) {
      kids.push(h("p", { class: "ptext muted" }, "You declined " + c.s.skipped.map(function (s) { return dayLabel(eventDay(s)); }).join(" and ") + "."));
    }
    if (x.state === "loading") kids.push(h("div", { class: "skel" }), h("div", { class: "skel short" }));
    if (x.state === "none") kids.push(h("p", { class: "ptext muted" }, "No running-notes doc or Gemini notes were found for this call."));
    if (x.state === "failed") {
      kids.push(h("p", { class: "ptext muted" }, x.text));
      if (x.feed && live.mcp && !live.none) {
        kids.push(retryButton(x.feed, function () { live.meet.docs[g.conf.notes] = { state: "loading" }; drawMeetings(); }));
      }
    }
    if (x.state === "ok") {
      kids.push(agendaAndYours(x, 0));
      if (x.others.length) {
        kids.push(fold(g.key + "|others", "Everyone else \u00b7 " + x.others.length,
          h("ul", { class: "rows" }, x.others.map(function (a) { return actionRow(a, true); }))));
      }
      if (x.decisions.length) {
        kids.push(fold(g.key + "|decisions", "Decisions \u00b7 " + x.decisions.length + (x.decisionsDay ? ", " + showDate(x.decisionsDay, false) : ""),
          h("ul", { class: "rows" }, x.decisions.map(function (t) { return row(t, null, null); }))));
      }
      if (x.recap) kids.push(fold(g.key + "|recap", x.recapTitle + (x.recapDay ? " \u00b7 " + showDate(x.recapDay, false) : ""), h("p", { class: "ptext" }, x.recap)));
      if (x.done) kids.push(h("p", { class: "ptext muted" }, plural(x.done, "item") + " already struck off."));
    }
    if (g.conf && g.conf.numbers) kids.push(numbersStrip(g.conf.numbers));
    var links = x.links.slice();
    if (e) {
      if (e.reply !== "declined" && /^https:\/\//i.test(e.join)) links.unshift({ url: e.join, text: "Join" });
      descLinks(e.desc).forEach(function (l) { links.push(l); });
      if (/^https:\/\//i.test(e.url)) links.push({ url: e.url, text: "Calendar" });
    }
    if (links.length) kids.push(h("div", { class: "linkrow" }, links.map(function (l) { return link(l.url, l.text); })));
    return h("div", { class: "calldetail" }, kids);
  }

  /* Everything the notes put on you, by call. Three a call until you ask for the rest. */
  function drawMeetingMine(calls) {
    var M = live.meet, total = 0, hidden = 0, pending = 0, nodes = [];
    calls.forEach(function (c) {
      if (c.x.state === "loading") pending++;
      if (!c.x.yours.length) return;
      total += c.x.yours.length;
      var shown = M.allMine ? c.x.yours : c.x.yours.slice(0, 3);
      hidden += c.x.yours.length - shown.length;
      nodes.push(h("h3", { class: "sub" }, callName(c) + (c.x.actionsDay ? " \u00b7 " + showDate(c.x.actionsDay, false) : "")));
      nodes.push(h("ul", { class: "rows" }, shown.map(function (a) { return actionRow(a, false); })));
    });
    if (!total && pending) { S.meetMine.wait(); return; }
    S.meetMine.setAside(plural(total, "item"));
    S.meetMine.show(total ? nodes : h("div", { class: "empty" }, "The latest notes assign nothing to you."));
    var more = hidden || (M.allMine && total > 3) ? button(M.allMine ? "Show fewer" : "Show all " + total, function () { M.allMine = !M.allMine; drawMeetings(); }) : null;
    if (more) more.setAttribute("data-k", "allmine");
    S.meetMine.note(pending ? "Still reading some notes\u2026" : WEB ? "These are to-dos on your Board. Tick one there and it drops off here." : "Strike an item through in the doc and it drops off here.", "", more);
  }

  function drawMeetings() {
    var host = document.getElementById("meeting-cards"), hero = document.getElementById("meet-hero"), M = live.meet;
    drawNextCalls();
    drawBrief();
    if (M.cal.state === "loading") {
      swap(hero, h("section", { class: "card hero" }, h("div", { class: "skel" }), h("div", { class: "skel short" })));
      swap(host, h("li", null, h("div", { class: "skel" })));
      return;
    }
    if (M.cal.state === "failed") {
      swap(hero, h("section", { class: "card hero" },
        h("div", { class: "empty" }, M.cal.text),
        live.mcp && !live.none ? h("footer", { class: "warn" }, h("span", null, "Not loaded"), retryButton(F_.meetCal, function () {
          M.cal = { state: "loading", text: "", events: [], stamp: "" };
          drawMeetings();
        })) : null));
      swap(host, h("li", null, h("div", { class: "empty" }, "Your calls come from the calendar, which isn't loaded.")));
      S.meetOther.blank(M.cal.text);
      S.meetOther.note("");
      S.meetMine.blank(M.cal.text);
      S.meetMine.note("");
      return;
    }

    // a redraw replaces the rows: note which control had the focus, and give it back afterwards
    var view = document.getElementById("view-meetings"), had = document.activeElement;
    var key = had && view.contains(had) ? had.getAttribute("data-k") : "";

    var now = Date.now(), parts = meetingGroups(M.cal.events);
    var calls = parts.groups.map(function (g) { return { g: g, s: schedule(g, now), x: digest(g) }; })
      .filter(function (c) { return c.s.next; })
      .sort(function (a, b) {
        if (a.s.out !== b.s.out) return a.s.out ? 1 : -1;
        return a.s.next.start < b.s.next.start ? -1 : a.s.next.start > b.s.next.start ? 1 : 0;
      });

    drawHero(parts.groups, now);
    swap(host, calls.length ? calls.map(callRow)
      : h("li", null, h("div", { class: "empty" }, "No recurring calls on your calendar in the next " + SPAN + ".")));
    document.getElementById("calls-aside").textContent = calls.length ? "Click a call to open it" : "";

    var singles = parts.singles.filter(function (e) { return isUpcoming(e, now); });
    S.meetOther.setAside(plural(singles.length, "meeting"));
    S.meetOther.show(singles.length
      ? h("ul", { class: "rows" }, singles.map(function (e) {
        return row(link(e.url, e.title), dayLabel(eventDay(e)) + (e.allDay ? "" : ", " + F.time.format(new Date(e.start))), replyPill(e));
      }))
      : h("div", { class: "empty" }, "Nothing else in the next " + SPAN + "."));
    S.meetOther.note(M.cal.stamp ? "Calendar " + lowerFirst(M.cal.stamp) : "");

    drawMeetingMine(calls);

    if (key) {
      Array.prototype.some.call(view.querySelectorAll("[data-k]"), function (n) {
        if (n.getAttribute("data-k") !== key) return false;
        n.focus({ preventScroll: true });
        return true;
      });
    }
  }

  /* The figures on the cards come from other views' lookups; redraw when one of them lands. */
  function drawMeetingNumbers() {
    if (live.started.meetings && live.meet.cal.state === "ok") drawMeetings();
  }

  function driveQuote(s) { return String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'"); }

  /* For each call without a running-notes doc, find its newest Gemini notes and read the next steps. */
  function syncMeetingFeeds() {
    var M = live.meet;
    meetingGroups(M.cal.events).groups.forEach(function (g) {
      if (g.conf && g.conf.notes) return;
      var title = g.events[0].title.trim();
      if (!title || M.gem[title] || Object.keys(M.gem).length >= 6) return;
      var state = M.gem[title] = { state: "loading", file: null, steps: [], text: "", find: null, read: null };

      state.find = new Feed({
        server: CONFIG.drive, tool: "search_files",
        input: {
          query: "title contains '" + driveQuote(title) + "' and title contains 'Notes by Gemini'",
          excludeContentSnippets: true, orderBy: "modifiedTime desc", pageSize: 4
        },
        stale: 15 * MIN, keep: DAY, core: false, sections: [],
        render: function (p) {
          var file = parseFiles(p).filter(function (f) { return /notes by gemini/i.test(f.title); })
            .sort(function (a, b) { return a.day < b.day ? 1 : a.day > b.day ? -1 : 0; })[0];
          if (!file) { state.state = "none"; drawMeetings(); return; }
          var changed = !state.file || state.file.readId !== file.readId;
          state.file = file;
          if (changed) {
            if (state.read) state.read.drop();
            state.state = "reading";
            state.steps = [];
            state.read = new Feed({
              server: CONFIG.drive, tool: "read_file_content", input: { fileId: file.readId },
              stale: 6 * HOUR, keep: 7 * DAY, core: false, sections: [],
              render: function (q) { state.steps = parseGeminiSteps(fileText(q)); state.state = "ok"; drawMeetings(); },
              // the notes can be too long to pass to a page (they carry the transcript): keep the link
              onGone: function () { state.state = "linkonly"; drawMeetings(); }
            });
            state.read.start();
          }
          drawMeetings();
        },
        onGone: function (text) { state.state = "failed"; state.text = text; drawMeetings(); }
      });
      state.find.start();
    });
  }

  /* ---- The headline, and the Today view ----
     Today answers "what needs me". It carries no money figures: those stay on the Money view. */

  var WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
  function words(n) { return n < WORDS.length ? WORDS[n] : String(n); }

  /* Where a lookup stands: "loading", "ok" or "failed". */
  function fed(f) { return f && f.hasData ? "ok" : live.none || (f && f.code) ? "failed" : "loading"; }

  /* "today at 1:30 PM", "Monday at noon", "Mon, Jan 11 at 2:00 PM" */
  function callTime(e) {
    var day = eventDay(e), n = daysBetween(live.today, day), at = new Date(e.start);
    var name = n === 0 ? "today" : n === 1 ? "tomorrow" : n < 7 ? F.weekdayLong.format(at) : dayLabel(day);
    return e.allDay ? name : name + " at " + F.time.format(at).replace(/^12:00\sPM$/, "noon");
  }

  function upcomingCalls() {
    var now = Date.now(), from = live.meet.cal.state === "ok" ? live.meet.cal.events : live.week;
    return from.filter(function (e) { return !e.allDay && e.reply !== "declined" && isUpcoming(e, now); });
  }

  function unanswered() {
    var now = Date.now();
    return live.week.filter(function (e) { return e.reply === "needsAction" && isUpcoming(e, now); });
  }

  function projectsNeeding() {
    var P = live.proj, rows = P.state === "ok" ? P.rows : [];
    return {
      decide: rows.filter(PROJECT_FILTERS.decision),
      late: rows.filter(PROJECT_FILTERS.open).filter(function (r) { return r.due && r.due < live.today; })
    };
  }

  function dueCards() {
    var B = live.cards;
    if (B.state !== "ok") return { late: [], now: [] };
    return bucketsOf(B.rows.filter(function (c) { return !c.isNew; }));
  }

  /* Everything that is late, close or waiting on an answer, worst first. */
  function needs() {
    var out = [], names = function (list) { return clip(list.map(function (r) { return r.name; }).join(", "), 90); };
    // know: worth knowing today, but nothing to do about it yet
    var add = function (tone, what, why, to, before, know) { out.push({ tone: tone, what: what, why: why, to: to, before: before, know: !!know }); };
    var pick = function (filter) { return function () { live.proj.filter = filter; drawProjects(); }; };

    var states = {}, stateOf = function (c) { if (!(c.key in states)) states[c.key] = LISTS ? runState(c) : null; return states[c.key]; };
    var open = openMonth(), closing = firstOf(CYCLES, function (c) { return runKind(c) === "close"; }), cs = closing ? stateOf(closing) : null;
    if (open && open.target < live.today) {
      add("bad", open.name + " is still open in QuickBooks", "Target was " + showDate(open.target, false) + (cs && cs.total ? ". " + cs.done + " of " + cs.total + " close steps ticked" : ""), "cycle");
    }

    var p = projectsNeeding();
    if (p.late.length) {
      add("bad", p.late.length === 1 ? p.late[0].name + " is past its date" : words(p.late.length) + " projects are past their dates",
        p.late.length === 1 ? "Was due " + showDate(p.late[0].due, false) : names(p.late), "projects", pick("open"));
    }

    var file = live.rosterFile, age = file && file.day ? daysBetween(file.day, live.today) : 0;
    if (age > 1) add("bad", (WEB ? "The roster copy is " : "The PlayMetrics export is ") + age + " days old", "The last one was for " + showDate(file.day, false), "programs", null, true);

    cycleEvents(live.today, CONFIG.rhythm.payrollLead, CONFIG.rhythm).forEach(function (e) {
      var n = daysBetween(live.today, e.day), c = firstOf(CYCLES, function (x) { return x.ids.indexOf(e.id) !== -1; }), st = c ? stateOf(c) : null;
      var mine = !!st && st.total > 0 && e.day >= st.run.from && e.day <= st.run.due;      // this date's run is being ticked off here
      if (mine && !st.left) return;                                                        // and every step is done: nothing to say
      var left = mine ? ". " + st.left + " of " + st.total + " steps left" : "";
      if (e.id === "payday") {
        add("warn", n === 0 ? "Pay day is today" : n === 1 ? "Pay day is tomorrow" : "Pay day is in " + words(n).toLowerCase() + " days",
          dayLabel(e.day) + (e.note ? ". " + e.note : "") + left, "cycle", null, n > 0);
      } else if (n <= 1) {
        add(n === 0 ? "warn" : "", e.title, (n === 0 ? "Today" : "Tomorrow") + left, "cycle", null, n > 0);
      }
    });
    CYCLES.forEach(function (c) {                           // a run whose day has gone by with steps still open
      var st = stateOf(c);
      if (st && st.late && !(c === closing && open && open.target < live.today)) {
        add("warn", st.name + ": " + plural(st.left, "step") + " not ticked off", c.name + ", was due " + showDate(st.run.due, false), "cycle");
      }
    });

    if (p.decide.length) {
      add("warn", p.decide.length === 1 ? p.decide[0].name + " needs a decision" : words(p.decide.length) + " projects need a decision",
        p.decide.length === 1 ? clip(p.decide[0].next, 90) || "No next step written" : names(p.decide), "projects", pick("decision"));
    }

    var plans = plansWaiting(), next = plansNext(), toPlans = function () { live.plan.view = "plan"; live.plan.prog = ""; };
    if (plans.length) {
      add("", (LISTS ? "Plan now: " : "Start planning today: ") + (plans.length === 1 ? plans[0].title : plans.length + " program dates"),
        plans.length === 1 ? span(plans[0].row) + ", " + away(plans[0].day) : clip(plans.map(function (x) { return x.short; }).join(", "), 90), "calendar", toPlans);
    }
    if (next.length) {
      add("", next.length === 1 ? "Start planning " + next[0].short : "Start planning " + next.length + " program dates this week",
        next.length === 1 ? dayLabel(next[0].start) + ", for " + dayLabel(next[0].day) : clip(next.map(function (x) { return x.short + " (" + showDate(x.start, false) + ")"; }).join(", "), 90), "calendar", toPlans, true);
    }

    var inv = unanswered();
    if (inv.length) {
      add("", inv.length === 1 ? clip(inv[0].title, 60) + " has no answer from you" : words(inv.length) + " invites have no answer",
        inv.length === 1 ? callTime(inv[0]).replace(/^./, function (c) { return c.toUpperCase(); }) : "The first is " + callTime(inv[0]), "meetings");
    }

    var fresh = newCards().length;
    if (fresh) add("", words(fresh) + (fresh === 1 ? " new to-do" : " new to-dos") + " to sort", "From your notes and mail", "board", function () { live.cards.view = "new"; drawCards(); });

    var rank = { bad: 0, warn: 1, "": 2 };
    return out.map(function (x, i) { x.i = i; return x; }).sort(function (a, b) { return rank[a.tone] - rank[b.tone] || a.i - b.i; });
  }

  function badge(tab, n, what) {
    var el = document.getElementById("tab-" + tab + "-count");
    if (!el) return;
    el.textContent = n ? String(n) : "";
    el.title = n ? what : "";
  }

  function drawBrief() {
    var P = live.proj, all = needs(), list = all.filter(function (x) { return !x.know; }), know = all.filter(function (x) { return x.know; });
    var host = document.getElementById("needs"), foot = document.getElementById("needs-foot");
    var sources = [["your calendar", fed(F_ && F_.calendar)], ["the master calendar", fed(F_ && F_.master)]];
    if (LISTS) sources.splice(1, 0, ["your projects", P.state === "ok" || P.state === "loading" ? P.state : "failed"]);
    if (!WEB) sources.push(["QuickBooks", fed(F_ && F_.context)], ["Google Drive", fed(F_ && F_.rosterFind)]);
    var is = function (s) { return sources.filter(function (x) { return x[1] === s; }).map(function (x) { return x[0]; }); };
    var waiting = is("loading").length > 0, gone = is("failed");
    var note = gone.length ? "Not checked: " + gone.join(", ") + "." : waiting && list.length ? "Still checking\u2026" : "";

    // redraw only when something changed, so a link that has the focus keeps it
    var key = JSON.stringify([all.map(function (x) { return [x.tone, x.what, x.why, x.know]; }), note, waiting]);
    if (live.briefKey !== key) {
      live.briefKey = key;
      var item = function (x) {
        var a = h("a", { href: "#" + x.to }, h("b", null, x.what), h("span", null, x.why));
        if (x.before) a.addEventListener("click", x.before);
        return h("li", x.tone ? { class: x.tone } : null, a);
      };
      // the web version adds the written brief under this; here it is all there is
      swap(document.getElementById("know"), know.length ? h("ul", { class: "needs" }, know.map(item)) : WEB || waiting ? null : h("div", { class: "empty" }, "Nothing else to flag today."));
      swap(host, list.length ? h("ul", { class: "needs" }, list.map(item)) : waiting ? [h("div", { class: "skel" }), h("div", { class: "skel short" })]
        : h("div", { class: "empty" }, gone.length === sources.length ? "Not available in this view." : LISTS ? "Nothing is late, close or waiting on you." : "Nothing in your calendars, books or exports needs you."));
      foot.textContent = note;
    }

    var p = projectsNeeding(), b = dueCards(), inv = unanswered().length, due = b.late.length + b.now.length;
    badge("today", list.length, plural(list.length, "thing") + " to look at");
    badge("board", due, plural(due, "to-do") + " late or due today");
    var plans = plansWaiting().length;
    badge("calendar", plans, plural(plans, "program date") + (LISTS ? " to plan now" : " to start planning today"));
    badge("meetings", inv, plural(inv, "invite") + " without an answer this week");
    badge("projects", p.decide.length + p.late.length, "Needing a decision or past their date");
    var owed = runsDue().length;
    badge("finance", owed, plural(owed, "run") + " due today or late, with steps left");
    if (live.view === "search") drawFind();              // something it looks through may have just arrived; it also counts the matches
    drawHeadline(list.length, due, waiting, gone.length === sources.length);
  }

  /* The line under the title. On Today it sums up the page; elsewhere it gives the one fact that places the view. */
  function drawHeadline(n, due, waiting, nothing) {
    var view = live.view === "finance" ? live.fin : live.view || "today", line = "", next = upcomingCalls()[0], P = live.proj;
    if (view === "today") {
      if (nothing) line = "Your live information isn't available in this view.";
      else if (waiting) line = WEB ? "Reading your calendar and projects\u2026" : "Checking your calendar and books\u2026";
      else {
        line = (n ? words(n) + (n === 1 ? " thing needs" : " things need") + " you" : "Nothing is pressing") +
          (due ? ", and " + words(due).toLowerCase() + (due === 1 ? " to-do is due" : " to-dos are due") : "") + "." +
          (next ? " Your next call is " + callTime(next) + "." : "");
      }
    } else if (view === "board" && live.cards.state === "ok") {
      var b = dueCards();
      line = due ? [b.late.length ? b.late.length + " late" : "", b.now.length ? b.now.length + " for today" : ""].filter(Boolean).join(", ") : "Nothing late or due today.";
    } else if (view === "money") {
      var y = +live.fyStart.slice(0, 4);
      line = "Fiscal year " + y + "\u2013" + String(y + 1).slice(2) + "." + (live.closed ? " Books are closed through " + showDate(live.closed, false) + "." : "");
    } else if (view === "programs" && live.rosterFile && live.rosterFile.day) {
      line = "Rosters as of " + showDate(live.rosterFile.day, false) + ".";
    } else if (view === "expenses" && live.spend.state === "ok") {
      var spent = spendTotals();
      line = money(spent.total) + " recorded across " + plural(live.spend.rows.length, "transaction") + ".";
    } else if (view === "search") {
      line = live.find.count == null ? "" : live.find.count ? plural(live.find.count, "match").replace("matchs", "matches") + "." : "Nothing matches.";
    } else if (view === "cycle") {
      var pay = firstOf(cycleEvents(live.today, CONFIG.cycleDays, CONFIG.rhythm), function (e) { return e.id === "payday"; });
      line = pay ? "Next pay day is " + dayLabel(pay.day) + "." : "";
    } else if (view === "calendar" && live.plan.state === "ok") {
      var run = allPlans().filter(function (x) { return !x.program.office; }), at = firstOf(run, function (x) { return x.state === "soon" || x.state === "later"; });
      var under = plansWaiting().length;
      line = (under ? words(under) + (under === 1 ? " program date" : " program dates") + (LISTS ? " to plan now. " : " to start planning today. ") : "") + (at ? "Next to start: " + at.short + ", " + dayLabel(at.start) + "." : "");
    } else if (view === "meetings" && next) {
      line = "Your next call is " + callTime(next) + ".";
    } else if (view === "projects" && P.state === "ok") {
      line = P.rows.filter(PROJECT_FILTERS.open).length + " open.";
    }
    document.getElementById("headline").textContent = line;
  }

  /* The next four calls you are in, each with what you owe it. */
  function drawNextCalls() {
    var host = document.getElementById("next-calls"), cal = live.meet.cal;
    if (cal.state !== "ok") {
      swap(host, cal.state === "loading" ? h("div", { class: "skel" }) : h("div", { class: "empty" }, cal.text));
      return;
    }
    var groups = meetingGroups(cal.events).groups, calls = upcomingCalls().slice(0, 4);
    swap(host, calls.length ? calls.map(function (e) {
      var g = firstOf(groups, function (x) { return x.events.indexOf(e) !== -1; }), x = g && g.conf && g.conf.notes ? digest(g) : null;
      var owe = e.reply === "needsAction" ? "Not answered" : "";
      if (x && x.state === "ok") {
        if (x.yours.length) owe = x.yours.length + " for you" + (owe ? ", not answered" : "");
        else if (!owe && x.agenda.length && x.agendaDay >= live.today) owe = x.suggested ? "Topics suggested" : "Agenda ready";
      }
      var a = h("a", { href: "#meetings" }, h("span", null, dayLabel(eventDay(e)) + ", " + F.time.format(new Date(e.start))),
        h("b", null, clip(e.title, 60)), owe ? h("span", { class: "owe" }, owe) : null);
      if (g) a.addEventListener("click", function () { live.meet.open = g.key; drawMeetings(); });
      return a;
    }) : h("div", { class: "empty" }, "No calls in the next " + SPAN + "."));
  }

  /* ---- Board: your to-dos, kept in this artifact's database (collection "cards") ----
     The fields are the ones the DUSC Action Board uses (title, status, due, owner, project, priority,
     pinned, waitingOn, waitingSince, triage, source ...), so its cards can be copied in as they are.
     Changes only ever write the fields they touch; anything else on a card is left alone. */

  var LANES = [
    { key: "todo", label: "To do" }, { key: "doing", label: "In progress" },
    { key: "waiting", label: "Waiting on" }, { key: "done", label: "Done" }
  ];

  function cardOf(id, d) {
    d = d || {};
    var status = String(d.status || "todo");
    return {
      id: id, title: String(d.title || "Untitled"), status: status, due: isDay(d.due) ? d.due : "",
      owner: String(d.owner || ""), project: String(d.project || ""), note: String(d.note || ""),
      urgent: d.priority === "urgent", pinned: !!d.pinned, waitingOn: String(d.waitingOn || ""), waitingSince: String(d.waitingSince || ""),
      cats: Array.isArray(d.cats) ? d.cats : WEB ? WEB.catsOf(d) : [],
      isNew: d.triage === "new", source: String(d.source || ""), sourceUrl: String(d.sourceUrl || ""),
      doneAt: String(d.doneAt || ""), updatedAt: String(d.updatedAt || "")
    };
  }

  function stampNow() { return new Date().toISOString(); }

  /* Categories. A card has one or two; one that has lost its category still shows, under "No category". */
  var NO_CAT = "none", CAT_CAP = 6;
  function catList() { var l = WEB && WEB.cats(); return l && l.length ? l : PRIVATE.cats || []; }
  function catBy(id) { return firstOf(catList(), function (k) { return k.id === id; }); }
  function catsOf(c) { return c.cats.filter(function (id, i) { return catBy(id) && c.cats.indexOf(id) === i; }).slice(0, 2); }
  function inCat(c, id) { var own = catsOf(c); return id === NO_CAT ? !own.length : own.indexOf(id) !== -1; }
  function catDot(k) { return h("i", { class: "catdot cat-" + (k ? k.color : "none"), "aria-hidden": "true" }); }
  /* Under a title: its categories, then whatever else there is to say. */
  function metaLine(marks, text) { return [marks, marks.length && text ? "\u00b7 " : "", text]; }
  function catMarks(c, except) {
    return catsOf(c).filter(function (id) { return id !== except; }).map(function (id) { var k = catBy(id); return h("span", { class: "catmark" }, catDot(k), k.name); });
  }

  /* "#finance call the bank" -> the text without the tag, and its category. A # that is not a category stays. */
  function readTags(raw) {
    var squash = function (t) { return String(t).toLowerCase().replace(/[^a-z0-9]/g, ""); }, found = [];
    var text = String(raw || "").replace(/(^|\s)#([\w\/&-]+)/g, function (all, gap, tag) {
      var t = squash(tag);
      var hit = t && (firstOf(catList(), function (k) { return squash(k.id) === t || squash(k.name) === t; }) ||
        firstOf(catList(), function (k) { return t.length > 2 && k.name.toLowerCase().split(/[^a-z0-9]+/).some(function (w) { return w.indexOf(t) === 0; }); }));
      if (!hit) return all;
      if (found.indexOf(hit.id) === -1) found.push(hit.id);
      return gap;
    });
    return { text: text, cats: found.slice(0, 2) };
  }
  function guessCats(title) {
    return catList().filter(function (k) {
      var own = firstOf(PRIVATE.cats || [], function (p) { return p.id === k.id; }), name = k.name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      return (own && own.words && own.words.test(title)) || (" " + title.toLowerCase().replace(/[^a-z0-9]+/g, " ") + " ").indexOf(" " + name + " ") !== -1;
    }).map(function (k) { return k.id; }).slice(0, 2);
  }
  function readQuick(raw) {
    var tags = readTags(raw), p = parseQuick(tags.text, live.today);
    if (p) p.cats = tags.cats.length ? tags.cats : guessCats(p.title);
    return p;
  }
  function catNames(ids) { return ids.map(function (id) { return catBy(id).name; }).join(" and "); }

  function byDue(a, b) {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
    if ((a.due || "9") !== (b.due || "9")) return (a.due || "9") < (b.due || "9") ? -1 : 1;
    return a.title.toLowerCase() < b.title.toLowerCase() ? -1 : 1;
  }

  /* Cards that count: archived and dismissed ones are gone, new ones wait until you have kept them. */
  function liveCards(everyCat) {
    var B = live.cards, q = B.q.toLowerCase().trim();
    return B.rows.filter(function (c) {
      if (c.isNew && c.status !== "done") return false;
      if (!everyCat && B.cat && !inCat(c, B.cat)) return false;
      if (B.owner !== "all" && (c.owner || "No one") !== B.owner) return false;
      return !q || (c.title + " " + c.note + " " + c.project + " " + c.owner + " " + c.source).toLowerCase().indexOf(q) !== -1;
    });
  }
  function newCards() { return live.cards.rows.filter(function (c) { return c.isNew && c.status !== "done"; }); }

  function bucketsOf(cards) {
    var t = live.today, wk = shiftDay(t, 7), b = { late: [], now: [], week: [], later: [], waiting: [] };
    cards.forEach(function (c) {
      if (c.status === "done") return;
      if (c.status === "waiting") b.waiting.push(c);
      else if (c.due && c.due < t) b.late.push(c);
      else if (c.due === t || c.pinned || c.urgent) b.now.push(c);
      else if (c.due && c.due <= wk) b.week.push(c);
      else b.later.push(c);
    });
    Object.keys(b).forEach(function (k) { b[k].sort(byDue); });
    b.waiting.sort(function (x, y) { return (x.waitingSince || "9") < (y.waitingSince || "9") ? -1 : 1; });
    return b;
  }

  /* One write at a time per document, whatever the collection; one quiet retry for a passing fault. */
  function writeDoc(coll, id, fn) {
    var P = live.proj, key = coll + "/" + id, ref = P.db.collection(coll).doc(id);
    var run = function () {
      return fn(ref).catch(function (err) {
        if (!err || err.code !== "unavailable") throw err;
        return new Promise(function (resolve) { setTimeout(resolve, 700 + Math.random() * 900); }).then(function () { return fn(ref); });
      });
    };
    var p = (P.saving[key] || Promise.resolve()).then(run, run);
    P.saving[key] = p.catch(function () { /* the next write still runs */ });
    return p;
  }

  function patchCard(id, patch, say, undo) {
    patch.updatedAt = stampNow();
    patch.userEdited = true;
    return writeDoc("cards", id, function (ref) { return ref.update(patch); }).then(function () {
      if (say) toast(say, undo ? function () { patchCard(id, undo, "Put back"); } : null);
    }, function (err) { toast(dbText(err)); });
  }

  function statusPatch(c, status) {
    var now = stampNow();
    return { status: status, doneAt: status === "done" ? now : null,
      waitingOn: status === "waiting" ? c.waitingOn || null : null,
      waitingSince: status === "waiting" ? c.waitingSince || live.today : null };
  }
  function moveCard(c, status) {
    if (c.status === status) return;
    patchCard(c.id, statusPatch(c, status), status === "done" ? "Done" : "Moved to " + firstOf(LANES, function (l) { return l.key === status; }).label,
      { status: c.status, doneAt: c.doneAt || null, waitingOn: c.waitingOn || null, waitingSince: c.waitingSince || null });
  }

  /* Dropping a card on another category swaps the one it was dragged out of for the new one. */
  function moveCat(c, from, to) {
    if (from === to) return;
    var had = catsOf(c), next;
    if (to === NO_CAT) next = had.filter(function (id) { return id !== from; });
    else if (had.indexOf(from) === -1) next = [to].concat(had.filter(function (id) { return id !== to; })).slice(0, 2);
    else next = had.map(function (id) { return id === from ? to : id; }).filter(function (id, i, all) { return all.indexOf(id) === i; });
    if (next.join() === had.join()) return;
    patchCard(c.id, { cats: next }, to === NO_CAT ? "Category removed" : "Moved to " + catBy(to).name, { cats: had });
  }

  function addCard(fields) {
    var now = stampNow();
    var data = {
      title: fields.title, status: "todo", due: fields.due || null, owner: PRIVATE.owner, project: null, note: null,
      priority: fields.urgent ? "urgent" : null, pinned: false, pinnedAt: null, waitingOn: null, waitingSince: null,
      raised: live.today, createdAt: now, updatedAt: now, doneAt: null, source: null, sourceUrl: null, userEdited: true
    };
    if (fields.cats && fields.cats.length) data.cats = fields.cats;      // with none, the board's own update may place it
    ["project", "note", "source", "sourceUrl", "raised"].forEach(function (k) { if (fields[k]) data[k] = fields[k]; });
    var id = "c-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
    return writeDoc("cards", id, function (ref) { return ref.set(data); });
  }

  var toastTimer = null;
  function toast(text, undo) {
    var box = document.getElementById("toast");
    clearTimeout(toastTimer);
    swap(box, [h("span", null, text), undo ? button("Undo", function () { box.className = "toast"; undo(); }) : null]);
    box.className = "toast on";
    toastTimer = setTimeout(function () { box.className = "toast"; }, 6000);
  }

  function dueWords(c) {
    if (c.status === "waiting") {
      var n = isDay(c.waitingSince.slice(0, 10)) ? daysBetween(c.waitingSince.slice(0, 10), live.today) : 0;
      return { text: "Waiting" + (c.waitingOn ? " on " + c.waitingOn : "") + (n > 0 ? ", " + plural(n, "day") : ""), tone: n >= 7 ? "warn" : "" };
    }
    if (!c.due || c.status === "done") return null;
    var d = daysBetween(live.today, c.due);
    if (d < 0) return { text: plural(-d, "day") + " late", tone: "bad" };
    if (d === 0) return { text: "Today", tone: "warn" };
    return { text: d === 1 ? "Tomorrow" : dayLabel(c.due), tone: "" };
  }

  function tick(c) {
    var box = h("input", { type: "checkbox", class: "tick", "aria-label": "Done: " + c.title });
    box.checked = c.status === "done";
    box.addEventListener("change", function () { moveCard(c, box.checked ? "done" : "todo"); });
    return box;
  }

  function cardRow(c, quick) {
    var due = dueWords(c);
    var name = h("button", { class: "cardname", type: "button", title: c.title }, h("span", null, c.title));
    name.addEventListener("click", function () { openCard(c.id); });
    var meta = [c.owner && c.owner !== PRIVATE.owner ? c.owner : "", c.project, c.source].filter(Boolean).join(" \u00b7 ");
    return h("li", { class: "todo" + (c.status === "done" ? " done" : "") }, tick(c),
      h("div", { class: "main" }, name, h("div", { class: "meta" }, metaLine(catMarks(c), meta))),
      h("div", { class: "end" },
        c.pinned ? h("span", { class: "pill" }, "Pinned") : null,
        c.urgent ? h("span", { class: "pill bad" }, "Urgent") : null,
        due ? h("span", { class: "pill" + (due.tone ? " " + due.tone : "") }, due.text) : null,
        quick && c.status !== "waiting" ? button("Tomorrow", function () {
          patchCard(c.id, { due: shiftDay(live.today, 1) }, "Moved to tomorrow", { due: c.due || null });
        }) : null));
  }

  function listCard(title, items, opts) {
    opts = opts || {};
    if (!items.length && !opts.empty) return null;
    var body = items.length ? h("ul", { class: "rows" }, items.map(function (c) { return cardRow(c, opts.quick); })) : h("div", { class: "empty" }, opts.empty);
    if (!opts.fold) return h("section", { class: "card" }, h("header", null, h("h2", null, title), h("span", { class: "aside" }, items.length || "")), body);
    var B = live.cards, d = h("details", { class: "card foldcard", open: !!B.open[opts.fold] }, h("summary", null, h("h2", null, title), h("span", { class: "aside" }, String(items.length))), body);
    d.addEventListener("toggle", function () { B.open[opts.fold] = d.open; });
    return d;
  }

  function viewList() {
    var b = bucketsOf(liveCards());
    return [
      listCard("Late", b.late, { quick: true }),
      listCard("Today", b.now, { quick: true, empty: "Nothing due today." }),
      listCard("Next 7 days", b.week),
      listCard("Waiting on others", b.waiting, { fold: "waiting" }),
      listCard("Later and undated", b.later, { fold: "later" })
    ];
  }

  /* One card in a column. `from` is the column it is in: a status or a category. */
  function laneCard(c, from, byCat) {
    var due = dueWords(c), name = h("button", { class: "cardname", type: "button" }, c.title);
    name.addEventListener("click", function () { openCard(c.id); });
    // under a category the card is listed once: its other category, if it has one, is a tag on it
    var tags = catsOf(c).filter(function (id) { return !byCat || id !== from; }).map(function (id) { var k = catBy(id); return h("span", { class: "cattag" }, catDot(k), k.name); });
    var facts = [c.owner && !(byCat && c.owner === PRIVATE.owner) ? c.owner : "", c.project].filter(Boolean).join(" \u00b7 ");
    var card = h("article", { class: "lanecard" + (byCat ? " inrow" : ""), draggable: "true" }, tick(c),
      h("div", { class: "main" }, name, facts || tags.length ? h("div", { class: "lanemeta" }, facts ? h("span", { class: "meta" }, facts) : null, tags) : null),
      h("div", { class: "laneend" }, due ? h("span", { class: "due" + (due.tone ? " " + due.tone : "") }, due.text) : null,
        c.urgent ? h("span", { class: "pill bad" }, "Urgent") : null, c.pinned ? h("span", { class: "pill" }, "Pinned") : null,
        byCat && c.status === "doing" ? h("span", { class: "pill good" }, "In progress") : null));
    card.addEventListener("dragstart", function (ev) {
      live.cards.drag = c.id;
      live.cards.dragFrom = from;
      if (ev.dataTransfer) { ev.dataTransfer.effectAllowed = "move"; ev.dataTransfer.setData("text/plain", c.id); }
    });
    return card;
  }

  function dropOn(box, take) {
    box.addEventListener("dragover", function (ev) { ev.preventDefault(); box.classList.add("over"); });
    box.addEventListener("dragleave", function () { box.classList.remove("over"); });
    box.addEventListener("drop", function (ev) {
      ev.preventDefault();
      box.classList.remove("over");
      var c = firstOf(live.cards.rows, function (x) { return x.id === live.cards.drag; });
      live.cards.drag = "";
      if (c) take(c);
    });
    return box;
  }

  function viewLanes() {
    var cards = liveCards();
    return h("div", { class: "lanes" }, LANES.map(function (lane) {
      var items = cards.filter(function (c) { return c.status === lane.key; });
      if (lane.key === "done") items.sort(function (a, b) { return a.doneAt < b.doneAt ? 1 : -1; });
      else items.sort(byDue);
      var total = items.length;
      if (lane.key === "done") items = items.slice(0, 15);
      return dropOn(h("section", { class: "lane" }, h("h2", null, lane.label, h("span", null, String(total))),
        items.length ? items.map(function (c) { return laneCard(c, lane.key, false); }) : h("p", { class: "ptext muted" }, "Nothing here."),
        total > items.length ? h("p", { class: "ptext muted" }, "+ " + (total - items.length) + " older") : null),
      function (c) { moveCard(c, lane.key); });
    }));
  }

  function catCols() { return Math.max(1, Math.min(3, Math.floor((document.querySelector("main").clientWidth - 50) / 340))); }

  /* Everything open, by category. A card is listed once, under the first of its categories, and carries a tag
     for the other. Each category goes to the shortest
     column so far, counting only what shows at first, so opening one never moves the others around. */
  function viewCats() {
    var B = live.cards, cards = liveCards(true).filter(function (c) { return c.status !== "done"; }), full = [], empty = [];
    var first = function (c) { return catsOf(c)[0] || NO_CAT; };
    catList().concat(cards.some(function (c) { return inCat(c, NO_CAT); }) ? [{ id: NO_CAT, name: "No category", color: "none" }] : []).forEach(function (k) {
      var items = cards.filter(function (c) { return first(c) === k.id; }).sort(byDue), key = "cat:" + k.id, all = !!B.open[key];
      if (!items.length) {
        empty.push(dropOn(h("span", { class: "emptycat" }, catDot(k), k.name), function (c) { moveCat(c, B.dragFrom, k.id); }));
        return;
      }
      full.push({ size: Math.min(items.length, CAT_CAP) + 0.6, box: dropOn(h("section", { class: "lane catlane cat-" + k.color, "aria-label": k.name }, h("h2", null, h("b", null, catDot(k), k.name), h("span", null, String(items.length))),
        (all ? items : items.slice(0, CAT_CAP)).map(function (c) { return laneCard(c, k.id, true); }),
        items.length > CAT_CAP ? button(all ? "Show fewer" : "Show all " + items.length, function () { B.open[key] = !all; drawCards(); }) : null),
      function (c) { moveCat(c, B.dragFrom, k.id); }) });
    });
    var cols = [];
    for (var i = 0; i < catCols(); i++) cols.push({ size: 0, boxes: [] });
    full.forEach(function (f) {
      var to = cols.reduce(function (a, b) { return b.size < a.size ? b : a; });
      to.size += f.size;
      to.boxes.push(f.box);
    });
    B.cols = cols.length;
    if (!full.length) return h("section", { class: "card" }, h("div", { class: "empty" }, B.q || B.owner !== "all" ? "No open to-dos match." : "Nothing open. Add a to-do above."));
    return [h("div", { class: "catcols" }, cols.map(function (c) { return h("div", null, c.boxes); })), empty.length ? h("div", { class: "emptycats" }, h("span", null, "Nothing open in"), empty) : null];
  }

  /* One button per category, with how many are open: a filter and the colour key in one. */
  function drawCatBar() {
    var B = live.cards, bar = document.getElementById("cat-chips"), on = B.state === "ok" && B.rows.length && /^(list|lanes|week)$/.test(B.view);
    bar.hidden = !on;
    if (!on) return;
    if (B.cat && B.cat !== NO_CAT && !catBy(B.cat)) B.cat = "";
    var cards = liveCards(true).filter(function (c) { return c.status !== "done"; });
    var chip = function (id, label, k) {
      var n = id ? cards.filter(function (c) { return inCat(c, id); }).length : cards.length;
      if (id === NO_CAT && !n && B.cat !== NO_CAT) return null;
      var b = h("button", { class: "chip", type: "button", "aria-pressed": B.cat === id ? "true" : "false" }, k ? catDot(k) : null, label + " ", h("span", null, String(n)));
      b.addEventListener("click", function () { B.cat = B.cat === id ? "" : id; drawCards(); });
      return b;
    };
    swap(bar, [chip("", "All")].concat(catList().map(function (k) { return chip(k.id, k.name, k); }), [chip(NO_CAT, "No category")]));
  }

  function viewWeek() {
    var cards = liveCards().filter(function (c) { return c.status !== "done"; }), days = [];
    for (var i = 0; i < 7; i++) days.push(shiftDay(live.today, i));
    var late = cards.filter(function (c) { return c.due && c.due < live.today && c.status !== "waiting"; }).sort(byDue);
    return [listCard("Late", late, { quick: true }), h("div", { class: "week" }, days.map(function (d) {
      var items = cards.filter(function (c) { return c.due === d; }).sort(byDue);
      return h("section", { class: "lane" }, h("h2", null, d === live.today ? "Today" : dayLabel(d), h("span", null, items.length ? String(items.length) : "")),
        items.map(function (c) {
          var name = h("button", { class: "cardname", type: "button" }, c.title);
          name.addEventListener("click", function () { openCard(c.id); });
          return h("article", { class: "lanecard" }, tick(c), h("div", { class: "main" }, name));
        }));
    }))];
  }

  /* Cards the note and mail sweeps have proposed: nothing is on your list until you say so. */
  function viewNew() {
    var items = newCards();
    if (!items.length) return h("section", { class: "card" }, h("div", { class: "empty" }, "Nothing new to sort."));
    return h("section", { class: "card" }, h("header", null, h("h2", null, "New from your notes and mail"), h("span", { class: "aside" }, String(items.length))),
      h("ul", { class: "rows" }, items.map(function (c) {
        var keep = function (label, due) {
          return button(label, function () {
            var patch = { triage: null };
            if (due !== undefined) patch.due = due;
            patchCard(c.id, patch, "Kept", { triage: "new", due: c.due || null });
          });
        };
        return h("li", { class: "sortrow" },
          h("div", { class: "main" }, h("div", { class: "title" }, c.title), h("div", { class: "meta" }, link(c.sourceUrl, [c.project, c.source].filter(Boolean).join(" \u00b7 ") || "No source"))),
          h("div", { class: "sortbtns" }, keep("Today", live.today), keep("This week", shiftDay(live.today, (5 - weekday(live.today) + 7) % 7)), keep("Keep, no date"),
            button("Dismiss", function () { patchCard(c.id, { triage: null, status: "dismissed", dismissedAt: stampNow() }, "Dismissed", { triage: "new", status: c.status, dismissedAt: null }); })));
      })));
  }

  function openCard(id) {
    var B = live.cards;
    if (B.busy) return;
    B.editing = id;
    B.draft = null;
    B.formFor = "";
    drawCards();
    if ((location.hash || "") !== "#board") location.hash = "board";
    var host = document.getElementById("card-form");
    setTimeout(function () { if (host.firstChild) host.scrollIntoView({ block: "nearest" }); }, 30);
  }

  function readCardForm(form) {
    var out = {};
    Array.prototype.forEach.call(form.querySelectorAll("[data-f]"), function (el) { out[el.getAttribute("data-f")] = el.type === "checkbox" ? el.checked : el.value; });
    return out;
  }

  /* The open card. Built once and left alone while you type, whatever else changes underneath. */
  function drawCardForm() {
    var B = live.cards, host = document.getElementById("card-form");
    if (!B.editing) { if (B.formFor) { swap(host, null); B.formFor = ""; } return; }
    if (B.formFor === B.editing) return;
    var c = firstOf(B.rows, function (x) { return x.id === B.editing; });
    if (!c) { B.editing = ""; swap(host, null); return; }
    B.formFor = B.editing;
    var v = B.draft || { title: c.title, status: c.status, due: c.due, owner: c.owner, project: c.project, waitingOn: c.waitingOn, note: c.note, urgent: c.urgent, pinned: c.pinned,
      cat: catsOf(c)[0] || "", cat2: catsOf(c)[1] || "" };
    var names = function (key, extra) {
      var seen = {};
      B.rows.forEach(function (x) { if (x[key]) seen[x[key]] = true; });
      (extra || []).forEach(function (n) { seen[n] = true; });
      return Object.keys(seen).sort().map(function (n) { return h("option", { value: n }); });
    };
    var text = function (f, label, attrs) {
      var a = { type: "text", id: "cf-" + f, "data-f": f, value: v[f] || "", autocomplete: "off", maxlength: 200 };
      Object.keys(attrs || {}).forEach(function (k) { a[k] = attrs[k]; });
      return formField(label, h("input", a));
    };
    var check = function (f, label) {
      var box = h("input", { type: "checkbox", id: "cf-" + f, "data-f": f });
      box.checked = !!v[f];
      return h("label", { class: "checkline", for: "cf-" + f }, box, label);
    };
    var category = function (f, label, none) {
      return formField(label, h("select", { id: "cf-" + f, "data-f": f }, [h("option", { value: "" }, none)].concat(catList().map(function (k) {
        return h("option", { value: k.id, selected: k.id === v[f] }, k.name);
      }))));
    };
    var status = h("select", { id: "cf-status", "data-f": "status" }, LANES.map(function (l) { return h("option", { value: l.key, selected: l.key === v.status }, l.label); }));
    var say = h("span", { class: "say", role: "status" });
    var close = function () { B.editing = ""; B.draft = null; B.busy = false; drawCards(); };
    var form = h("form", { class: "form", novalidate: true },
      text("title", "To-do", { maxlength: 300 }),
      h("div", { class: "fields" }, category("cat", "Category", "No category"), category("cat2", "Also under", "Nothing else"), formField("Status", status), text("due", "Due", { type: "date" }), text("owner", "Owner", { list: "cf-owners" }),
        text("project", "Project", { list: "cf-projects" }), text("waitingOn", "Waiting on")),
      formField("Notes", h("textarea", { id: "cf-note", "data-f": "note", rows: 3, maxlength: 6000 }, v.note || "")),
      h("div", { class: "checks" }, check("urgent", "Urgent"), check("pinned", "Pin to the top")),
      h("datalist", { id: "cf-owners" }, names("owner")),
      h("datalist", { id: "cf-projects" }, names("project", live.proj.rows.map(function (p) { return p.name; }))),
      h("div", { class: "actions" }, h("button", { class: "button primary", type: "submit" }, "Save"),
        (function () { var b = h("button", { class: "button", type: "button" }, "Cancel"); b.addEventListener("click", close); return b; })(),
        (function () {
          var b = h("button", { class: "button", type: "button" }, "Archive");
          b.addEventListener("click", function () { patchCard(c.id, { status: "archived" }, "Archived", { status: c.status }); close(); });
          return b;
        })(),
        /^https:\/\//i.test(c.sourceUrl) ? link(c.sourceUrl, c.source || "Where this came from") : null, say));
    var note = function () { B.draft = readCardForm(form); };
    form.addEventListener("input", note);
    form.addEventListener("change", note);
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (B.busy) return;
      var x = readCardForm(form);
      if (!x.title.trim()) { say.textContent = "Give the to-do a name."; return; }
      var patch = x.status === c.status ? {} : statusPatch(c, x.status);
      patch.title = x.title.trim();
      patch.due = isDay(x.due) ? x.due : null;
      patch.owner = x.owner.trim() || null;
      patch.project = x.project.trim() || null;
      patch.note = x.note.trim() || null;
      patch.priority = x.urgent ? "urgent" : null;
      var cats = [x.cat, x.cat2].filter(function (id, i, all) { return id && all.indexOf(id) === i; });
      if (cats.join() !== catsOf(c).join()) patch.cats = cats;
      if (x.pinned !== c.pinned) { patch.pinned = x.pinned; patch.pinnedAt = x.pinned ? stampNow() : null; }
      if (x.status === "waiting") patch.waitingOn = x.waitingOn.trim() || null;
      patch.updatedAt = stampNow();
      patch.userEdited = true;
      B.busy = true;
      say.textContent = "Saving\u2026";
      writeDoc("cards", c.id, function (ref) { return ref.update(patch); }).then(function () { close(); toast("Saved"); },
        function (err) { B.busy = false; say.textContent = dbText(err); });
    });
    swap(host, h("section", { class: "card" }, h("header", null, h("h2", null, "Edit to-do")), form));
  }

  /* The short list on Today: what is late, due or flagged. The rest is one click away. */
  function drawTodayList() {
    var B = live.cards, host = document.getElementById("today-list"), aside = document.getElementById("today-list-aside");
    if (B.state !== "ok") {
      aside.textContent = "";
      swap(host, B.state === "loading" ? h("div", { class: "skel" }) : h("div", { class: "empty" }, B.text || "Your board isn't available in this view."));
      return;
    }
    var b = bucketsOf(B.rows.filter(function (c) { return !c.isNew; })), items = b.late.concat(b.now), fresh = newCards().length;
    aside.textContent = [b.late.length ? b.late.length + " late" : "", fresh ? fresh + " new to sort" : ""].filter(Boolean).join(" \u00b7 ");
    // the morning update may have put today's to-dos in an order, with a time and a reason for each
    var byId = {}, planned = [], inPlan = {};
    B.rows.forEach(function (c) { byId[c.id] = c; });
    (WEB && WEB.plan ? WEB.plan() : []).forEach(function (x) { if (byId[x.cardId] && !inPlan[x.cardId]) { inPlan[x.cardId] = true; planned.push(x); } });
    var rest = items.filter(function (c) { return !inPlan[c.id]; }), room = planned.length ? Math.max(3, 8 - planned.length) : 6;
    document.getElementById("today-list-head").textContent = planned.length ? "A plan for today" : "On your list";
    swap(host, planned.length || rest.length ? h("ul", { class: "rows" }, planned.map(function (x) {
      var li = cardRow(byId[x.cardId], true);
      if (x.note) li.querySelector(".main").appendChild(h("div", { class: "meta planned" }, x.note));
      return li;
    }).concat(rest.slice(0, room).map(function (c) { return cardRow(c, true); })))
      : h("div", { class: "empty" }, "Nothing late or due today."));
    document.getElementById("today-list-more").textContent = rest.length > room ? "All " + items.length + " late or due, on the Board" : "Open the Board";
  }

  function drawCards() {
    if (!LISTS) return;
    var B = live.cards, host = document.getElementById("cards"), noticeBox = document.getElementById("cards-notice");
    drawTodayList();
    drawBrief();
    noticeBox.className = "notice" + (B.slow && B.state === "ok" ? " on" : "");
    noticeBox.textContent = B.slow && B.state === "ok" ? "Your board can't be confirmed yet, so this may be out of date." : "";
    var usable = B.state === "ok";
    drawCatBar();
    each(".quickadd input, .quickadd button, #card-owner, #card-search", function (el) { el.disabled = !usable; });
    if (!usable) {
      swap(host, h("section", { class: "card" }, B.state === "loading"
        ? [h("div", { class: "skel" }), h("div", { class: "skel short" }), B.slow ? h("div", { class: "empty" }, "Your board can't be reached yet. Still trying.") : null]
        : [h("div", { class: "empty" }, B.text || "Your board isn't available in this view. Open the hub from your artifacts in Claude."),
          live.proj.db ? h("footer", { class: "warn" }, h("span", null, "Not loaded"), button("Try again", function () { B.state = "loading"; B.slow = false; drawCards(); subscribeCards(); })) : null]));
      return;
    }
    drawCardForm();

    var owners = {}, sel = document.getElementById("card-owner");
    B.rows.forEach(function (c) { if (c.status !== "done") owners[c.owner || "No one"] = true; });
    if (B.owner !== "all") owners[B.owner] = true;
    var want = ["all"].concat(Object.keys(owners).sort()).join("\n");
    if (sel.getAttribute("data-names") !== want && document.activeElement !== sel) {
      sel.setAttribute("data-names", want);
      swap(sel, want.split("\n").map(function (n) { return h("option", { value: n, selected: n === B.owner }, n === "all" ? "Everyone" : n); }));
    }
    var fresh = newCards().length;
    each("#card-views .chip", function (el) {
      var v = el.getAttribute("data-cards");
      el.setAttribute("aria-pressed", v === B.view ? "true" : "false");
      if (v === "new") el.textContent = "Sort new" + (fresh ? " (" + fresh + ")" : "");
    });
    if (!B.rows.length) {
      swap(host, h("section", { class: "card" }, h("div", { class: "empty" }, "No to-dos here yet. Your action board's cards haven't been copied in; anything you add above is saved in the hub.")));
      return;
    }
    swap(host, B.view === "lanes" ? viewLanes() : B.view === "week" ? viewWeek() : B.view === "new" ? viewNew() : B.view === "list" ? viewList() : viewCats());
  }

  function subscribeCards() {
    var B = live.cards, db = live.proj.db;
    if (!db) return;
    if (B.timer) clearTimeout(B.timer);
    B.timer = setTimeout(function () { B.timer = null; B.slow = true; drawCards(); }, 10000);
    try {
      db.collection("cards").onSnapshot(function (snap) {
        var sure = !(snap.metadata && snap.metadata.fromCache);
        var rows = snap.docs.filter(function (d) { return d.exists; }).map(function (d) { return cardOf(d.id, d.data()); })
          .filter(function (c) { return c.status !== "archived" && c.status !== "dismissed"; });
        if (!sure && !rows.length && B.state === "loading") return;   // an unconfirmed empty view proves nothing
        B.rows = rows;
        B.state = "ok";
        if (sure) { if (B.timer) { clearTimeout(B.timer); B.timer = null; } B.slow = false; }
        drawCards();
        drawProjectsIfOpen();
        if (live.view === "calendar") drawCalendar();      // "On your Board"
      }, function (err) {
        if (B.timer) { clearTimeout(B.timer); B.timer = null; }
        B.slow = false;
        B.text = dbText(err);
        if (B.state === "loading") B.state = "failed";
        drawCards();
      });
    } catch (e) { B.state = "failed"; B.text = "Your board couldn't be opened."; drawCards(); }
  }

  function bindCards(saved) {
    if (!LISTS) return;
    var B = live.cards;
    if (/^(cats|list|lanes|week|new)$/.test(saved.cardView)) B.view = saved.cardView;
    if (saved.card && typeof saved.card.id === "string" && saved.card.v && typeof saved.card.v === "object") { B.editing = saved.card.id; B.draft = saved.card.v; }
    each(".quickadd", function (form) {
      var input = form.querySelector("input"), hint = form.querySelector(".hint"), base = hint.textContent;
      if (saved.quick && typeof saved.quick[input.id] === "string") input.value = saved.quick[input.id];
      var preview = function () {
        var p = readQuick(input.value);
        hint.textContent = p && (p.due || p.urgent || p.cats.length) ? "\u201c" + clip(p.title, 60) + "\u201d" + (p.due ? ", due " + dayLabel(p.due) : "") +
          (p.urgent ? ", urgent" : "") + (p.cats.length ? ", in " + catNames(p.cats) : "") : base;
      };
      input.addEventListener("input", preview);
      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var p = readQuick(input.value);
        if (!p || B.state !== "ok") return;
        var typed = input.value;
        input.value = "";
        preview();
        addCard(p).then(function () { toast("Added" + (p.cats.length ? " to " + catNames(p.cats) : "") + (p.due ? " for " + dayLabel(p.due) : "")); }, function (err) { if (!input.value) input.value = typed; toast(dbText(err)); });
      });
    });
    each("#card-views .chip", function (el) { el.addEventListener("click", function () { B.view = el.getAttribute("data-cards"); drawCards(); }); });
    if (window.ResizeObserver) new ResizeObserver(function () { if (B.view === "cats" && B.cols && B.cols !== catCols()) drawCards(); }).observe(document.querySelector("main"));
    document.getElementById("card-owner").addEventListener("change", function () { B.owner = this.value; drawCards(); });
    document.getElementById("card-search").addEventListener("input", function () { B.q = this.value; drawCards(); });
    drawCards();
  }

  /* ---- Projects: your own list, kept in this artifact's database (collection "projects") ---- */

  var STATUS = [
    { key: "active", label: "In progress" },
    { key: "waiting", label: "Waiting on someone" },
    { key: "decision", label: "Needs a decision" },
    { key: "parked", label: "Parked" },
    { key: "done", label: "Done" }
  ];
  var STATUS_RANK = { decision: 0, active: 1, waiting: 2, parked: 3, done: 4 };
  var PROJECT_FILTERS = {
    open: function (r) { return r.status !== "done" && r.status !== "parked"; },
    decision: function (r) { return r.status === "decision"; },
    waiting: function (r) { return r.status === "waiting"; },
    closed: function (r) { return r.status === "done" || r.status === "parked"; },
    all: function () { return true; }
  };

  /* A stored document as the page uses it. Stored values are text typed by a person: shown as text only. */
  function projectOf(id, data) {
    data = data || {};
    var status = String(data.status || "active");
    return {
      id: id,
      name: String(data.name || "Untitled project"),
      status: STATUS_RANK[status] == null ? "active" : status,
      next: String(data.next || ""),
      due: isDay(data.due) ? data.due : "",
      notes: String(data.notes || ""),
      watch: String(data.watch || ""),
      updated: String(data.updated || "")
    };
  }

  /* Watch words as typed ("audit, 990") -> clean terms that are safe inside a mail search. */
  function watchWords(text) {
    return String(text || "").split(/[,;\n]+/).map(function (w) {
      return w.replace(/["(){}\[\]:\\]/g, " ").replace(/^[\s-]+/, "").replace(/\s+/g, " ").trim().slice(0, 40);
    }).filter(function (w) { return w.length >= 2; }).slice(0, 6);
  }

  function dbText(err) {
    switch (err && err.code) {
      case "revoked": case "not_granted": case "capability_disabled": case "capability_removed":
        return "This list isn't available in this view.";
      case "resource_exhausted": return "Too many requests just now. Give it a moment.";
      case "quota_exceeded": return "The hub's storage is full, so nothing new can be saved.";
      case "invalid_argument": case "transform_error": return "That change wasn't accepted. This view may not be allowed to make changes.";
      default: return "Your saved list can't be reached right now.";
    }
  }

  function subscribeProjects() {
    var P = live.proj;
    if (!P.db) return;
    P.dead = false;
    if (P.timer) clearTimeout(P.timer);
    P.timer = setTimeout(function () {          // say so if the store stays silent; keep listening
      P.timer = null;
      P.slow = true;
      drawProjects();
    }, 10000);
    try {
      P.unsub = P.db.collection("projects").onSnapshot(function (snap) {
        var confirmed = !(snap.metadata && snap.metadata.fromCache);
        var rows = snap.docs.filter(function (d) { return d.exists; }).map(function (d) { return projectOf(d.id, d.data()); });
        if (!confirmed && !rows.length && P.state === "loading") return;   // an unconfirmed empty view proves nothing
        P.rows = rows;
        P.state = "ok";
        if (confirmed) {
          if (P.timer) { clearTimeout(P.timer); P.timer = null; }
          P.slow = false;
        }
        syncProjectSignals();
        drawProjects();
      }, function (err) {
        if (P.timer) { clearTimeout(P.timer); P.timer = null; }
        P.slow = false;
        P.dead = true;                              // this listener is finished; "Try again" opens a new one
        P.text = dbText(err);
        if (P.state === "loading") P.state = "failed";
        drawProjects();
      });
    } catch (e) {
      P.state = "failed";
      P.text = "Your project list couldn't be opened.";
      drawProjects();
    }
  }

  /* One write at a time per document; one unattended retry when the store says it was a passing fault. */
  function writeProject(id, fn) {
    var P = live.proj, ref = P.db.collection("projects").doc(id);
    var run = function () {
      return fn(ref).catch(function (err) {
        if (!err || err.code !== "unavailable") throw err;
        return new Promise(function (resolve) { setTimeout(resolve, 700 + Math.random() * 900); }).then(function () { return fn(ref); });
      });
    };
    var p = (P.saving[id] || Promise.resolve()).then(run, run);
    P.saving[id] = p.catch(function () { /* the next write still runs */ });
    return p;
  }

  function setProjectStatus(id, status) {
    var P = live.proj;
    writeProject(id, function (ref) { return ref.update({ status: status, updated: new Date().toISOString() }); }).then(function () {
      if (P.note) { P.note = ""; drawProjects(); }
    }, function (err) {
      P.note = dbText(err);
      drawProjects();
    });
  }

  function newProjectId(name) {
    var slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
    return slug + "-" + Math.random().toString(36).slice(2, 6);
  }

  function readProjectForm(form) {
    var get = function (name) { var el = form.querySelector('[data-f="' + name + '"]'); return el ? el.value : ""; };
    return { name: get("name"), next: get("next"), due: get("due"), watch: get("watch"), notes: get("notes") };
  }

  function formField(label, control) {
    return h("div", { class: "field" }, h("label", { for: control.id }, label), control);
  }

  /* The form for a new project (id "") or an existing one. Built once and left alone while it is open. */
  function projectForm(id, v) {
    var P = live.proj, key = id || "new";
    var name = h("input", { type: "text", id: "pf-name-" + key, "data-f": "name", maxlength: 120, autocomplete: "off", value: v.name || "" });
    var next = h("textarea", { id: "pf-next-" + key, "data-f": "next", rows: 2, maxlength: 600 }, v.next || "");
    var due = h("input", { type: "date", id: "pf-due-" + key, "data-f": "due", value: isDay(v.due) ? v.due : "" });
    var watch = h("input", { type: "text", id: "pf-watch-" + key, "data-f": "watch", maxlength: 160, autocomplete: "off",
      placeholder: "Words to follow in mail and agendas, separated by commas", value: v.watch || "" });
    var notes = h("textarea", { id: "pf-notes-" + key, "data-f": "notes", rows: 4, maxlength: 4000 }, v.notes || "");
    var save = h("button", { class: "button primary", type: "submit" }, "Save");
    var cancel = h("button", { class: "button", type: "button" }, "Cancel");
    var say = h("span", { class: "say", role: "status" });
    var form = h("form", { class: "form", novalidate: true },
      formField("Project", name),
      formField("Next step", next),
      h("div", { class: "pair" }, formField("Due", due), formField("Watch words", watch)),
      formField("Notes", notes),
      h("div", { class: "actions" }, save, cancel, say));

    form.addEventListener("input", function () { P.draft = readProjectForm(form); });
    cancel.addEventListener("click", function () {
      P.editing = ""; P.draft = null; P.busy = false;
      drawProjects();
    });
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (P.busy) return;
      var val = readProjectForm(form);
      if (!val.name.trim()) { say.textContent = "Give the project a name."; name.focus(); return; }
      var data = {
        name: val.name.trim().slice(0, 120), next: val.next.trim(), due: isDay(val.due) ? val.due : "",
        watch: val.watch.trim(), notes: val.notes.trim(), updated: new Date().toISOString()
      };
      P.busy = true;
      save.disabled = true;
      say.textContent = "Saving\u2026";
      var isNew = !id, docId = id || newProjectId(data.name);
      if (isNew) { data.status = "active"; data.created = data.updated; }
      writeProject(docId, function (ref) { return isNew ? ref.set(data) : ref.update(data); }).then(function () {
        P.busy = false; P.editing = ""; P.draft = null; P.note = "";
        drawProjects();
      }, function (err) {
        P.busy = false;
        save.disabled = false;
        // a brand-new document refused outright means this view may not write at all
        if (isNew && err && err.code === "invalid_argument") P.readOnly = true;
        say.textContent = dbText(err);
      });
    });
    return form;
  }

  function dueInfo(row) {
    if (!row.due) return null;
    var open = PROJECT_FILTERS.open(row), n = daysBetween(live.today, row.due);
    var text = "Due " + showDate(row.due, row.due.slice(0, 4) !== live.today.slice(0, 4));
    if (!open) return { text: text, tone: "" };
    if (n < 0) return { text: text + " \u00b7 " + (-n) + (n === -1 ? " day" : " days") + " late", tone: "bad" };
    if (n === 0) return { text: "Due today", tone: "warn" };
    return { text: text + " \u00b7 " + inDays(row.due).toLowerCase(), tone: n <= 7 ? "warn" : "" };
  }

  /* Where a project's watch words turn up in the latest agenda and action items of each running-notes doc. */
  function agendaMentions(words) {
    var out = [], seen = {}, lower = words.map(function (w) { return w.toLowerCase(); });
    var hit = function (text) { var t = String(text).toLowerCase(); return lower.some(function (w) { return t.indexOf(w) !== -1; }); };
    var add = function (x) {
      var key = x.kind + "|" + x.text + "|" + x.where + "|" + x.day;
      if (seen[key]) return;
      seen[key] = true;
      out.push(x);
    };
    Object.keys(live.meet.docs).forEach(function (id) {
      var d = live.meet.docs[id];
      if (!d || d.state !== "ok") return;
      var entries = d.notes.entries, latest = entries[0];
      if (latest) latest.agenda.forEach(function (a) {
        if (hit(a.text)) add({ kind: "Agenda", text: a.text, where: latest.title, day: latest.day });
      });
      var acts = firstOf(entries, function (e) { return e.actions.length > 0; });
      if (acts) acts.actions.forEach(function (a) {
        if (!a.done && hit(a.text)) add({ kind: "Action item", text: (a.owner ? a.owner + ": " : "") + a.text, where: acts.title, day: acts.day });
      });
    });
    return out.slice(0, 4);
  }

  function projectSignals(row) {
    var P = live.proj, words = watchWords(row.watch), out = [];
    if (!PROJECT_FILTERS.open(row)) return [h("p", { class: "ptext muted" }, "Mail and agendas are not followed for parked or finished projects.")];
    if (!words.length) return [h("p", { class: "ptext muted" }, "Add watch words to follow this project in your mail and meeting agendas.")];
    if (!live.mcp || live.none) return [h("p", { class: "ptext muted" }, "Mail and agendas aren't available in this view.")];

    var m = P.mail[row.id];
    if (WEB) out.push(WEB.mailLink("newer_than:30d (" + mailWords(words) + ")"));
    else out.push(h("h3", { class: "sub" }, "Latest in mail"));
    if (WEB) { /* mail stays in Gmail */ }
    else if (!m || m.state === "loading") out.push(h("div", { class: "skel short" }));
    else if (m.state === "failed") out.push(h("p", { class: "ptext muted" }, m.text));
    else if (!m.threads.length) out.push(h("p", { class: "ptext muted" }, "Nothing in the last 30 days."));
    else out.push(h("ul", { class: "rows" }, m.threads.map(cycleMailRow)));

    var docs = Object.keys(live.meet.docs).map(function (k) { return live.meet.docs[k]; });
    var loading = docs.some(function (d) { return d.state === "loading"; });
    var hits = agendaMentions(words);
    out.push(h("h3", { class: "sub" }, "In your meeting notes"));
    if (hits.length) {
      out.push(h("ul", { class: "rows" }, hits.map(function (x) {
        return row_(x.text, [x.kind, x.where, x.day ? showDate(x.day, false) : ""].filter(Boolean).join(" \u00b7 "));
      })));
    } else if (loading) {
      out.push(h("div", { class: "skel short" }));
    } else {
      out.push(h("p", { class: "ptext muted" }, "No mention in the latest agendas or action items."));
    }
    return out;
  }

  function projectTodos(row) {
    var items = live.cards.rows.filter(function (c) {
      return !c.isNew && c.status !== "done" && c.project.trim().toLowerCase() === row.name.trim().toLowerCase();
    }).sort(byDue);
    if (!items.length) return null;
    return [h("h3", { class: "sub" }, "To-dos \u00b7 " + items.length), h("ul", { class: "rows inset" }, items.slice(0, 5).map(function (c) { return cardRow(c, false); }))];
  }

  function row_(title, meta) { return row(title, meta, null); }

  function projectView(row) {
    var P = live.proj, due = dueInfo(row), kids = [];
    kids.push(h("header", null, h("h2", null, row.name),
      due ? h("span", { class: "aside" }, h("span", { class: "pill" + (due.tone ? " " + due.tone : "") }, due.text)) : null));

    kids.push(h("div", { class: "chips" }, STATUS.map(function (s) {
      var b = h("button", { class: "chip", type: "button", "aria-pressed": s.key === row.status ? "true" : "false" }, s.label);
      if (P.readOnly) b.disabled = true;
      else b.addEventListener("click", function () { if (s.key !== row.status) setProjectStatus(row.id, s.key); });
      return b;
    })));

    kids.push(h("div", { class: "proj-body" },
      h("div", { class: "proj-plan" },
        h("h3", { class: "sub" }, "Next step"),
        h("p", { class: "ptext" + (row.next ? "" : " muted") }, row.next || "No next step written."),
        projectTodos(row),
        row.notes ? [h("h3", { class: "sub" }, "Notes"), h("p", { class: "ptext" }, row.notes)] : null),
      h("div", { class: "proj-signals" }, projectSignals(row))));

    var saved = validDate(row.updated), foot = [h("span", null, saved ? "Updated " + when(saved) : "")];
    if (!P.readOnly) {
      if (P.confirm === row.id) {
        foot.push(h("span", null, "Delete this project for good?"),
          button("Delete", function () {
            P.confirm = "";
            writeProject(row.id, function (ref) { return ref.delete(); }).then(function () { P.note = ""; },
              function (err) { P.note = dbText(err); drawProjects(); });
          }),
          button("Keep", function () { P.confirm = ""; drawProjects(); }));
      } else {
        foot.push(button("Edit", function () {
          if (P.busy) return;
          P.editing = row.id; P.draft = null; P.confirm = "";
          drawProjects();
        }), button("Delete", function () { P.confirm = row.id; drawProjects(); }));
      }
    }
    kids.push(h("footer", null, foot));
    return kids;
  }

  function drawProjects() {
    if (!LISTS) return;
    var P = live.proj;
    var list = document.getElementById("proj-list"), newBox = document.getElementById("proj-new");
    var notice = document.getElementById("proj-notice"), addBtn = document.getElementById("proj-add");
    var wipe = function (node) { P.cards = {}; swap(list, node); swap(newBox, null); P.newEl = null; };

    notice.className = "notice" + (P.note || (P.slow && P.state === "ok") ? " on" : "");
    notice.textContent = P.note || (P.slow && P.state === "ok" ? "Your saved projects can't be confirmed yet, so this list may be out of date." : "");
    addBtn.disabled = P.state !== "ok" || P.readOnly;
    drawBrief();

    if (P.state !== "ok") {
      ["p-active", "p-decision", "p-waiting", "p-due"].forEach(function (k) { emptyTile(k, P.state === "loading" ? "" : "Not loaded"); });
    }
    if (P.state === "none") {
      wipe(h("section", { class: "card" }, h("div", { class: "empty" }, "Your project list isn't available in this view. Open the hub from your artifacts in Claude.")));
      return;
    }
    if (P.state === "loading") {
      wipe(h("section", { class: "card" }, h("div", { class: "skel" }), h("div", { class: "skel short" }),
        P.slow ? h("div", { class: "empty" }, "Your saved projects can't be reached yet. Still trying.") : null));
      return;
    }
    if (P.state === "failed") {
      wipe(h("section", { class: "card" }, h("div", { class: "empty" }, P.text),
        P.db ? h("footer", { class: "warn" }, h("span", null, "Not loaded"), button("Try again", function () {
          P.state = "loading"; P.slow = false;
          drawProjects();
          subscribeProjects();
        })) : null));
      return;
    }

    // anything left from the loading or failed state goes; project cards stay where they are
    Array.prototype.slice.call(list.children).forEach(function (node) {
      if (!node.hasAttribute("data-id") && !node.hasAttribute("data-blank")) list.removeChild(node);
    });

    // scoreboard
    var open = P.rows.filter(PROJECT_FILTERS.open);
    var count_ = function (s) { return P.rows.filter(function (r) { return r.status === s; }).length; };
    var soon = shiftDay(live.today, 14);
    var dueSoon = open.filter(function (r) { return r.due && r.due <= soon; });
    var late = dueSoon.filter(function (r) { return r.due < live.today; }).length;
    setTile("p-active", String(count_("active")), plural(open.length, "open project"));
    setTile("p-decision", String(count_("decision")), count_("decision") ? "waiting on a yes or no" : "none waiting");
    setTile("p-waiting", String(count_("waiting")), count_("waiting") ? "with someone else" : "nothing held up");
    setTile("p-due", String(dueSoon.length), late ? late + " already late" : "none late", late ? "neg" : "");

    each("#proj-chips .chip", function (b) {
      b.setAttribute("aria-pressed", b.getAttribute("data-proj") === P.filter ? "true" : "false");
    });

    // the form for a new project, built once and left alone while it is open
    if (P.editing === "new") {
      if (!P.newEl) {
        P.newEl = h("section", { class: "card proj" }, h("header", null, h("h2", null, "New project")),
          projectForm("", P.draft || {}));
        swap(newBox, P.newEl);
        var first = P.newEl.querySelector("input");
        if (first) first.focus();
      }
    } else if (P.newEl) {
      swap(newBox, null);
      P.newEl = null;
    }

    // the cards, patched in place: a card that is being edited is never rebuilt or moved
    var want = P.rows.filter(function (r) { return PROJECT_FILTERS[P.filter](r) || r.id === P.editing; }).sort(function (a, b) {
      if (STATUS_RANK[a.status] !== STATUS_RANK[b.status]) return STATUS_RANK[a.status] - STATUS_RANK[b.status];
      if ((a.due || "9") !== (b.due || "9")) return (a.due || "9") < (b.due || "9") ? -1 : 1;
      return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
    });
    var ids = {};
    want.forEach(function (r) {
      ids[r.id] = true;
      var card = P.cards[r.id];
      if (!card) {
        card = P.cards[r.id] = h("section", { class: "card proj" });
        card.setAttribute("data-id", r.id);
        list.appendChild(card);
      }
      if (P.editing === r.id) {
        if (card.getAttribute("data-mode") !== "edit") {
          card.setAttribute("data-mode", "edit");
          swap(card, [h("header", null, h("h2", null, "Edit project")), projectForm(r.id, P.draft || r)]);
          var input = card.querySelector("input");
          if (input) input.focus();
        }
      } else {
        card.setAttribute("data-mode", "view");
        swap(card, projectView(r));
      }
    });
    Object.keys(P.cards).forEach(function (id) {
      if (ids[id]) return;
      if (P.cards[id].parentNode === list) list.removeChild(P.cards[id]);
      delete P.cards[id];
    });
    var blank = list.querySelector("[data-blank]");
    if (blank) list.removeChild(blank);
    if (!want.length) {
      var none = h("section", { class: "card" }, h("div", { class: "empty" },
        P.rows.length ? "No projects under this filter." : "No projects yet. Add your first one."));
      none.setAttribute("data-blank", "");
      list.appendChild(none);
    }
    // put the cards in order, unless one of them is being edited
    var editingCard = P.editing && P.editing !== "new" && P.cards[P.editing];
    if (!editingCard) {
      var current = Array.prototype.map.call(list.querySelectorAll("section[data-id]"), function (n) { return n.getAttribute("data-id"); });
      var target = want.map(function (r) { return r.id; });
      if (current.join("\n") !== target.join("\n")) target.forEach(function (id) { list.appendChild(P.cards[id]); });
    }
  }

  /* Watch words as a mail search: phrases in quotes, any of them will do. */
  function mailWords(words) { return words.map(function (w) { return /\s/.test(w) ? "\"" + w + "\"" : w; }).join(" OR "); }

  /* One mail lookup per open project that has watch words, started a beat apart. */
  function syncProjectSignals() {
    var P = live.proj;
    if (WEB || !live.started.projects || !live.mcp || live.none || live.halted) return;
    var keep = {}, n = 0;
    P.rows.filter(PROJECT_FILTERS.open).forEach(function (r) {
      var words = watchWords(r.watch);
      if (!words.length || n >= 12) return;
      var query = "newer_than:30d (" + mailWords(words) + ")";
      keep[r.id] = true;
      var m = P.mail[r.id];
      if (m && m.query === query) return;
      if (m && m.feed) m.feed.drop();
      m = P.mail[r.id] = { query: query, state: "loading", threads: [], text: "", feed: null };
      m.feed = new Feed({
        server: CONFIG.mail, tool: "search_threads", input: { query: query, pageSize: 2, view: "THREAD_VIEW_SUMMARY" },
        stale: 10 * MIN, keep: DAY, core: false, sections: [],
        render: function (p) { m.threads = parseThreads(p); m.state = "ok"; drawProjects(); },
        onGone: function (text) { m.state = "failed"; m.text = text; drawProjects(); }
      });
      setTimeout(function () { if (P.mail[r.id] === m) m.feed.start(); }, 300 * n);
      n++;
    });
    Object.keys(P.mail).forEach(function (id) {
      if (keep[id]) return;
      if (P.mail[id].feed) P.mail[id].feed.drop();
      delete P.mail[id];
    });
  }

  function drawProjectsIfOpen() { if (live.started.projects && live.proj.state === "ok") drawProjects(); }

  /* ---- Calendar: when to start planning each program, and the club's dates ----
     The dates, the prep steps and how far ahead each one falls all come from the master calendar workbook.
     Only the ticks are saved here (collection "plan", one document per date). */

  var CAL = PRIVATE.calendar, OFFICE = "office";

  function calDot(p) { return h("i", { class: "catdot cat-" + (p.color || "none"), "aria-hidden": "true" }); }
  function inProgram(r) {
    var p = programOf(r, CAL), f = live.plan.prog;
    return !f ? !p.office || live.plan.view !== "plan" : f === OFFICE ? !!p.office : p.name === f;
  }
  function away(day) {
    var n = daysBetween(live.today, day);
    return n < 0 ? plural(-n, "day") + " ago" : n === 0 ? "today" : n === 1 ? "tomorrow" : n < 14 ? "in " + n + " days" : "in " + Math.round(n / 7) + " weeks";
  }
  function span(r) {
    if (!r.end || r.end === r.start) return dayLabel(r.start);
    return showDate(r.start, false) + "\u2013" + (r.start.slice(0, 7) === r.end.slice(0, 7) ? String(+r.end.slice(8)) : showDate(r.end, false));
  }
  function roughly(day) {
    var d = +day.slice(8);
    return (d <= 10 ? "early " : d <= 20 ? "mid-" : "late ") + MONTH_NAMES[+day.slice(5, 7) - 1];
  }

  function allPlans() { var P = live.plan; return P.state === "ok" ? planItems(P.data, P.ticks, live.today, CAL) : []; }
  /* What Today mentions: programs that should be under way and have a step past its date, and the next to start.
     In Claude only the ones that start today: a step done since then is ticked on the web, where this page can't see it. */
  function plansWaiting() {
    return allPlans().filter(function (x) { return !x.program.office && x.state === "now" && (LISTS && x.late.length || x.start === live.today); });
  }
  function plansNext() {
    var soon = shiftDay(live.today, 7);
    return allPlans().filter(function (x) { return !x.program.office && x.state === "soon" && x.start <= soon; });
  }

  /* Ticks */
  function saveTicks(id, next, say, back) {
    var P = live.plan, had = P.ticks[id] || {};
    P.ticks[id] = next;
    drawCalendar();
    writeDoc("plan", id, function (ref) { return ref.set({ done: next, updatedAt: stampNow() }); }).then(function () {
      if (say) toast(say, back ? null : function () { saveTicks(id, had, "Put back", true); });
    }, function (err) { P.ticks[id] = had; drawCalendar(); toast(dbText(err)); });
  }
  function tickSteps(steps, on) {
    var by = {};
    steps.forEach(function (s) { (by[s.id] = by[s.id] || []).push(s); });
    Object.keys(by).forEach(function (id) {
      var next = Object.assign({}, live.plan.ticks[id] || {});
      by[id].forEach(function (s) { if (on) next[s.key] = live.today; else delete next[s.key]; });
      saveTicks(id, next, on ? (by[id].length > 1 ? plural(by[id].length, "step") + " done" : "Done") : "Not done yet");
    });
  }

  function stepCard(x, s) { return x.games ? "Book the field: " + s.step + (s.when ? ", " + showDate(s.when, false) : "") : s.step + ": " + x.short + (x.day ? ", " + showDate(x.day, false) : ""); }
  function stepMeta(s) { return [s.owner || s.team, s.when ? "Match on " + dayLabel(s.when) : "", s.fixed ? "Done in the master calendar" : ""].filter(Boolean).join(" \u00b7 "); }
  function stepRow_(x, s) {
    if (!LISTS) return h("li", s.done ? { class: "off" } : null,
      h("div", { class: "main" }, h("div", { class: "title" }, s.step), h("div", { class: "meta" }, stepMeta(s))),
      h("div", { class: "end" }, s.due ? h("span", { class: "pill" }, (x.guess ? "About " : "By ") + dayLabel(s.due)) : null));
    var P = live.plan, box = h("input", { type: "checkbox", class: "tick", "aria-label": "Done: " + s.step, disabled: s.fixed || !P.canTick }), title = stepCard(x, s);
    var held = live.cards.rows.some(function (c) { return c.title === title && c.sourceUrl === CAL.url; }), late = !s.done && x.day && s.due < live.today;
    box.checked = s.done;
    box.addEventListener("change", function () { tickSteps([s], box.checked); });
    return h("li", { class: "todo" + (s.done ? " done" : "") }, box,
      h("div", { class: "main" }, h("div", { class: "title" }, s.step), h("div", { class: "meta" }, stepMeta(s))),
      h("div", { class: "end" }, s.due ? h("span", { class: "pill" + (late ? " warn" : "") }, (x.guess ? "About " : "By ") + dayLabel(s.due)) : null,
        s.done || !x.day || live.cards.state !== "ok" ? null : held ? h("span", { class: "meta" }, "On your Board") : button("Add to Board", function () {
          addCard({ title: title, due: s.due > live.today ? s.due : live.today, cats: catBy(x.program.cat) ? [x.program.cat] : [], source: "Master calendar", sourceUrl: CAL.url,
            note: x.games ? null : x.title + ", " + span(x.row) }).then(function () { toast("Added to your Board"); }, function (err) { toast(dbText(err)); });
        })));
  }

  /* The runway: from the day planning starts to the day itself, against the next six months. */
  function runwayDays() { var a = shiftDay(live.today, -14); return { from: a, days: 190 }; }
  function along(day) { var r = runwayDays(); return Math.max(0, Math.min(100, daysBetween(r.from, day) / r.days * 100)); }
  function left(el, day) { el.style.left = along(day).toFixed(2) + "%"; return el; }
  function runway(x) {
    var r = runwayDays(), end = shiftDay(r.from, r.days), bar = h("i", { class: "run" });
    var seen = function (d) { return d >= r.from && d <= end; };
    left(bar, x.start);
    bar.style.width = Math.max(0.6, along(x.day) - along(x.start)).toFixed(2) + "%";
    return h("span", { class: "runway cat-" + x.program.color, "aria-hidden": "true" }, left(h("i", { class: "nowline" }), live.today), x.start <= end ? bar : null,
      x.games ? null : x.steps.filter(function (s) { return seen(s.due); }).map(function (s) { return left(h("i", { class: "step" + (s.done ? " done" : "") }), s.due); }),
      seen(x.day) ? left(h("i", { class: "goal" }), x.day) : null);
  }
  function runwayMonths() {
    var r = runwayDays(), end = shiftDay(r.from, r.days), out = [], p = dayParts(r.from), y = p.y, m = p.m;
    for (var i = 0; i < 8; i++) {
      if (++m > 12) { m = 1; y++; }
      var d = mkDay(y, m, 1);
      if (d < end && along(d) < 96 && Math.abs(along(d) - along(live.today)) > 12) out.push(left(h("span", null, MONTHS[m - 1]), d));
    }
    out.push(left(h("span", { class: "now" }, "Today"), live.today));
    return h("span", { class: "runmonths", "aria-hidden": "true" }, out);
  }

  function planRow(x) {
    var P = live.plan, open = P.open === x.id, done = x.steps.length - x.open, n = x.start ? daysBetween(live.today, x.start) : 0;
    var lead = x.state === "now" ? [h("b", null, x.start === live.today ? "Today" : x.late.length || !LISTS ? "Now" : "Under way"), x.start === live.today ? null : h("span", null, "since " + showDate(x.start, false))]
      : x.state === "nodate" ? [h("b", null, "No date"), x.guess ? h("span", null, "start " + (x.guess.rough ? "in " + roughly(x.start) : "by " + showDate(x.start, false))) : null]
      : x.state === "ready" ? [h("b", null, "Ready"), null]
      : [h("b", null, showDate(x.start, false)), h("span", null, n === 1 ? "tomorrow" : n < 14 ? "in " + n + " days" : "in " + Math.round(n / 7) + " weeks")];
    var date = x.games ? (x.day ? "next on " + dayLabel(x.day) : "") : x.day ? (x.ends ? "closes " + dayLabel(x.day) : span(x.row)) + ", " + away(x.day)
      : x.guess ? (x.guess.rough ? x.guess.why : "if it falls on " + showDate(x.guess.day, false) + ", " + x.guess.why) : "set its date to see when to start";
    var flag = /^check\b/i.test(x.row.notes) && !x.games;
    var late = LISTS && x.late.length > 0;
    var peek = late ? plural(x.late.length, "step") + " past " + (x.late.length === 1 ? "its" : "their") + " date" : x.next && x.day ? "Next: " + softFirst(x.next.step) + ", " + dayLabel(x.next.due) : !LISTS && x.state === "now" ? "The dates of all its steps have passed" : "";
    var head = h("button", { class: "planhead", type: "button", "aria-expanded": open ? "true" : "false" },
      h("span", { class: "planwhen" }, lead),
      h("span", { class: "what" }, h("span", { class: "name" }, x.title),
        h("span", { class: "meta" }, h("span", { class: "catmark" }, calDot(x.program), x.program.plan || x.program.name), "\u00b7 " + date),
        peek && !open ? h("span", { class: "meta" + (late ? " late" : "") }, peek + (done ? ", " + done + " done" : "")) : null,
        x.row.status === "Draft" || flag ? h("span", { class: "planflags" }, x.row.status === "Draft" ? h("span", { class: "pill" }, "Draft date") : null, flag ? h("span", { class: "pill warn" }, "Date to check") : null) : null),
      x.day ? runway(x) : h("span", { class: "runway" }), h("span", { class: "chev", "aria-hidden": "true" }));
    head.addEventListener("click", function () { P.open = open ? "" : x.id; drawCalendar(); });
    return h("li", { class: "plan" + (open ? " open" : "") }, head, open ? h("div", { class: "plandetail" },
      x.row.notes && !x.games ? h("p", { class: flag ? "warntext" : "muted" }, x.row.notes) : null,
      h("ul", { class: "rows" }, x.steps.map(function (s) { return stepRow_(x, s); })),
      !LISTS && x.open ? h("div", { class: "sortbtns" }, link(ON_WEB + "calendar", "Tick these off on the web version")) : null,
      x.late.length > 1 && P.canTick ? h("div", { class: "sortbtns" }, button("Mark the " + x.late.length + " past steps done", function () { tickSteps(x.late, true); })) : null) : null);
  }

  function planCard(title, aside, items, foot, runs) {
    if (!items.length) return null;
    return h("section", { class: "card plans" }, h("header", null, h("h2", null, title), h("span", { class: "aside" }, aside)),
      runs ? h("div", { class: "runhead" }, runwayMonths()) : null, h("ul", { class: "planlist" }, items.map(planRow)), foot ? h("footer", null, foot) : null);
  }

  function drawPlans() {
    var P = live.plan, all = allPlans().filter(function (x) { return inProgram(x.row); }), of = function (s) { return all.filter(function (x) { return x.state === s; }); };
    var now = of("now"), soon = of("soon"), later = of("later"), none = of("nodate"), ready = of("ready");
    none.sort(function (a, b) { return (a.start || "9") < (b.start || "9") ? -1 : (a.start || "9") > (b.start || "9") ? 1 : 0; });
    if (!all.length) return h("section", { class: "card" }, h("div", { class: "empty" }, "Nothing here has prep steps yet."));
    var more = function (key, list, cap) {
      return list.length > cap ? button(P.all[key] ? "Show fewer" : "Show all " + list.length, function () { P.all[key] = !P.all[key]; drawCalendar(); }) : null;
    };
    var cut = function (key, list, cap) { return P.all[key] ? list : list.slice(0, cap); };
    return [
      now.length ? planCard("Plan now", "Start date has passed", now, null, true)
        : h("section", { class: "card plans" }, h("div", { class: "empty" }, "Nothing should be under way yet" + (soon.length ? ". The next one starts " + dayLabel(soon[0].start) + "." : "."))),
      planCard("Start in the next 30 days", plural(soon.length, "date"), soon, null, true),
      planCard("Start later", plural(later.length, "date"), cut("later", later, 8), more("later", later, 8), true),
      planCard("Waiting for a date", "Set these in the master calendar", cut("none", none, 8), more("none", none, 8), false),
      ready.length ? planCard("Ready", "Every step done", ready, null, false) : null
    ];
  }

  /* The month, and one day of it. Anything longer than two weeks shows on its first and last day only. */
  function datesOn(day, rows) {
    return rows.filter(function (r) {
      var end = r.end || r.start;
      return daysBetween(r.start, end) > 14 ? day === r.start || day === end : day >= r.start && day <= end;
    });
  }
  function dated() {
    return live.plan.data.rows.filter(function (r) { return r.start && r.status !== "Cancelled" && inProgram(r); }).sort(function (a, b) { return a.start < b.start ? -1 : a.start > b.start ? 1 : +a.id - +b.id; });
  }
  function turnMonth(by) {
    var p = dayParts(live.plan.month + "-01"), i = p.y * 12 + p.m - 1 + by;
    live.plan.month = Math.floor(i / 12) + "-" + pad2(i % 12 + 1);
    live.plan.day = live.plan.month === live.today.slice(0, 7) ? live.today : "";
    drawCalendar();
  }
  function statusPill(r) {
    var say = { Draft: "Draft", Review: "To confirm", Estimate: "Estimate", "To schedule": "No date" }[r.status];
    return say ? h("span", { class: "pill" }, say) : null;
  }
  function dateRow_(r, when, notes) {
    var p = programOf(r, CAL);
    return h("li", { class: "tl" }, h("div", { class: "date" }, when), h("div", { class: "main" }, h("div", { class: "title" }, dateTitle(r, CAL)),
      h("div", { class: "meta" }, h("span", { class: "catmark" }, calDot(p), p.name), [whose(r, CAL) || /^all$/i.test(r.group) ? "" : r.group, r.target].filter(Boolean).map(function (t) { return "\u00b7 " + t + " "; })),
      notes && r.notes ? h("div", { class: "meta" }, r.notes) : null), h("div", { class: "end" }, statusPill(r)));
  }
  function drawMonth() {
    var P = live.plan, rows = dated(), plans = allPlans().filter(function (x) { return x.day && x.start && !x.games && inProgram(x.row); });
    var first = P.month + "-01", at = shiftDay(first, -weekday(first)), p = dayParts(first), cells = [];
    var inMonth = function (d) { return d.slice(0, 7) === P.month; };
    if (!P.day || !inMonth(P.day)) P.day = inMonth(live.today) ? live.today : (firstOf(rows, function (r) { return inMonth(r.start); }) || { start: first }).start;
    var starts = function (d) { return plans.filter(function (x) { return x.start === d; }); };
    do {
      for (var i = 0; i < 7; i++, at = shiftDay(at, 1)) {
        (function (d) {
          var on = datesOn(d, rows), go = starts(d), marks = go.map(function (x) { return h("span", { class: "ev go cat-" + x.program.color }, "Plan: " + x.short); })
            .concat(on.map(function (r) { return h("span", { class: "ev cat-" + programOf(r, CAL).color }, dateTitle(r, CAL)); }));
          var cell = h("button", { type: "button", class: "day" + (inMonth(d) ? "" : " out") + (d === live.today ? " today" : ""), "aria-pressed": d === P.day ? "true" : "false",
            "aria-label": dayLabel(d) + ", " + (marks.length ? plural(marks.length, "item") : "nothing") }, h("span", { class: "n" }, String(+d.slice(8))), marks.slice(0, 3),
            marks.length > 3 ? h("span", { class: "evmore" }, "+" + (marks.length - 3)) : null);
          cell.addEventListener("click", function () { P.day = d; P.month = d.slice(0, 7); drawCalendar(); });
          cells.push(cell);
        })(at);
      }
    } while (inMonth(at));
    var here = datesOn(P.day, rows), go = starts(P.day);
    return h("div", { class: "grid lead calgrid" },
      h("section", { class: "card" },
        h("header", null, h("h2", null, MONTH_NAMES[p.m - 1] + " " + p.y), h("span", { class: "monthnav" },
          button("Earlier", function () { turnMonth(-1); }), P.month === live.today.slice(0, 7) ? null : button("Today", function () { P.month = live.today.slice(0, 7); P.day = live.today; drawCalendar(); }), button("Later", function () { turnMonth(1); }))),
        h("div", { class: "monthgrid" }, ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(function (d) { return h("span", { class: "dow" }, d); }), cells)),
      h("section", { class: "card" }, h("header", null, h("h2", null, dayLabel(P.day)), h("span", { class: "aside" }, P.day === live.today ? "Today" : away(P.day))),
        go.length ? [h("h3", { class: "sub" }, "Start planning"), h("ul", { class: "rows" }, go.map(function (x) {
          var b = h("button", { class: "cardname", type: "button" }, x.title);
          b.addEventListener("click", function () { P.view = "plan"; P.open = x.id; if (x.state === "later") P.all.later = true; drawCalendar(); });
          return row(b, span(x.row) + ", " + away(x.day), null);
        }))] : null,
        here.length ? h("ul", { class: "rows daylist" }, here.map(function (r) { return dateRow_(r, r.end && r.end !== r.start ? span(r) : "", true); })) : go.length ? null : h("div", { class: "empty" }, "Nothing on this day.")));
  }

  function drawDateList() {
    var P = live.plan, t = live.today, rows = dated(), ahead = rows.filter(function (r) { return (r.end || r.start) >= t; }), shown = P.all.dates ? ahead : ahead.slice(0, 30);
    var none = live.plan.data.rows.filter(function (r) { return !r.start && r.status !== "Cancelled" && inProgram(r); }), nodes = [], list = null, month = "";
    shown.forEach(function (r) {
      var m = (r.start < t ? t : r.start).slice(0, 7);
      if (m !== month) { month = m; nodes.push(h("div", { class: "dayhead" + (m === t.slice(0, 7) ? " today" : "") }, MONTH_NAMES[+m.slice(5) - 1] + " " + m.slice(0, 4))); list = h("ul", { class: "rows" }); nodes.push(list); }
      list.appendChild(dateRow_(r, span(r), false));
    });
    return [h("section", { class: "card" }, h("header", null, h("h2", null, "Dates ahead"), h("span", { class: "aside" }, plural(ahead.length, "date"))), nodes.length ? nodes : h("div", { class: "empty" }, "No dates ahead."),
        ahead.length > 30 ? h("footer", null, button(P.all.dates ? "Show fewer" : "Show all " + ahead.length, function () { P.all.dates = !P.all.dates; drawCalendar(); })) : null),
      none.length ? h("section", { class: "card" }, h("header", null, h("h2", null, "No date yet"), h("span", { class: "aside" }, String(none.length))), h("ul", { class: "rows" }, none.map(function (r) { return dateRow_(r, "", false); }))) : null];
  }

  function drawCalendar() {
    var P = live.plan, host = document.getElementById("cal-body"), chips = document.getElementById("cal-chips"), focus = document.activeElement;
    drawBrief();
    if (live.view !== "calendar") return;               // drawn when it is opened
    each("#cal-views .chip", function (b) { b.setAttribute("aria-pressed", b.getAttribute("data-cal") === P.view ? "true" : "false"); });
    swap(document.getElementById("cal-foot"), P.state === "ok" ? [P.view === "plan" ? h("p", null, "Start dates are counted back from each date with the lead times on the master calendar's Planning tab, which it calls default proposals. Change a date or a lead time there and this page follows." +
        (LISTS ? "" : " Steps are ticked off on the web version, and ticks there don't show here.")) : null,
      h("span", null, P.stamp), link(CAL.url, "Open the master calendar")] : null);
    if (P.state !== "ok") {
      swap(chips, null);
      swap(host, h("section", { class: "card" }, P.state === "loading" ? [h("div", { class: "skel" }), h("div", { class: "skel short" })]
        : [h("div", { class: "empty" }, P.text || "The calendar isn't available in this view."), h("footer", null, live.mcp && !live.none ? retryButton(F_.master, function () { P.state = "loading"; drawCalendar(); }) : null, link(CAL.url, "Open the master calendar"))]));
      return;
    }
    var pool = P.view === "plan" ? allPlans().map(function (x) { return x.row; }) : P.data.rows.filter(function (r) { return r.status !== "Cancelled" && (r.end || r.start || "9") >= live.today; });
    var count_ = function (key) { var was = P.prog; P.prog = key; var n = pool.filter(inProgram).length; P.prog = was; return n; };
    var chip = function (key, dot, name) {
      var n = count_(key), b = h("button", { class: "chip", type: "button", "aria-pressed": P.prog === key ? "true" : "false" }, dot, name, h("span", null, String(n)));
      b.addEventListener("click", function () { P.prog = P.prog === key ? "" : key; P.open = ""; drawCalendar(); });
      return n || P.prog === key ? b : null;
    };
    swap(chips, [chip("", null, P.view === "plan" ? "All programs" : "Everything")].concat(CAL.programs.filter(function (p) { return !p.office; }).map(function (p) { return chip(p.name, calDot(p), P.view === "plan" && p.plan || p.name); }),
      chip(OFFICE, null, "Finance and office")));
    var at = host.contains(focus) && focus.tagName === "BUTTON" ? Array.prototype.indexOf.call(host.querySelectorAll("button"), focus) : -1;
    swap(host, P.view === "month" ? drawMonth() : P.view === "list" ? drawDateList() : drawPlans());
    if (at !== -1) { var again = host.querySelectorAll("button")[at]; if (again) again.focus({ preventScroll: true }); }
  }

  function subscribePlan() {
    var P = live.plan;
    try {
      live.proj.db.collection("plan").onSnapshot(function (snap) {
        var next = {};
        snap.docs.forEach(function (d) { var v = d.exists && d.data(); if (v && v.done && typeof v.done === "object") next[d.id] = v.done; });
        P.ticks = next;
        P.canTick = true;
        drawCalendar();
      }, function () { P.canTick = false; drawCalendar(); });
    } catch (e) { P.canTick = false; }
  }

  /* ---- Search: one box that looks through everything the page has loaded ---- */

  function startFinding() {
    if (live.started.find || !live.mcp || live.none || live.halted) return;
    live.started.find = true;
    startSteps();
    startMeetingDocs();
    if (!live.started.library) startFor("library");
  }

  function leaveFind(to) {
    var back = to || live.find.back || "today";
    live.find.back = "";
    location.hash = back.replace(/^#/, "");
  }

  function findGroups(words) {
    var fits = function () { var text = Array.prototype.join.call(arguments, " ").toLowerCase(); return words.every(function (w) { return text.indexOf(w) !== -1; }); };
    var groups = [], add = function (name, items) { if (items.length) groups.push({ name: name, items: items }); };
    var to = function (hash, before) { return function () { if (before) before(); leaveFind(hash); }; };
    var P = live.proj, B = live.cards, M = live.meet, C = live.plan;

    var pages = [];
    each(".tabs a[data-tab]", function (a) {
      var tab = a.getAttribute("data-tab"), label = a.firstChild.textContent.trim();
      if (tab !== "search" && label && fits(label)) pages.push({ title: label, meta: "Page", run: to(tab) });
    });
    each("#fin-views .chip", function (b) { if (fits(b.textContent, "finance")) pages.push({ title: "Finance: " + b.textContent, meta: "Page", run: to(b.getAttribute("data-fin")) }); });
    add("Pages", pages);

    if (LISTS && B.state === "ok") {
      add("To-dos", B.rows.filter(function (c) { return fits(c.title, c.note, c.project, c.owner, c.waitingOn, c.source); })
        .sort(function (a, b) { return (a.status === "done") - (b.status === "done") || byDue(a, b); })
        .map(function (c) {
          var due = dueWords(c);
          return { title: c.title, meta: [c.status === "done" ? "Done" : c.isNew ? "New, not sorted yet" : due ? due.text : "", c.project, c.owner && c.owner !== PRIVATE.owner ? c.owner : ""].filter(Boolean).join(" \u00b7 "),
            off: c.status === "done", run: function () { leaveFind("board"); openCard(c.id); } };
        }));
    }
    if (LISTS && P.state === "ok") {
      add("Projects", P.rows.filter(function (r) { return fits(r.name, r.next, r.notes, r.watch); }).map(function (r) {
        return { title: r.name, meta: clip(r.next, 100) || "No next step written", run: to("projects", function () {
          P.filter = "all";
          setTimeout(function () { drawProjects(); var el = P.cards[r.id]; if (el) el.scrollIntoView({ block: "center" }); }, 60);
        }) };
      }));
    }
    if (WEB && WEB.find) {
      var extra = {};
      WEB.find(fits, leaveFind).forEach(function (x) { (extra[x.kind] = extra[x.kind] || []).push(x); });
      Object.keys(extra).forEach(function (k) { add(k, extra[k]); });
    }

    if (M.cal.state === "ok") {
      var calls = [];
      meetingGroups(M.cal.events).groups.forEach(function (g) {
        var name = g.events[0].title.trim(), open = to("meetings", function () { M.open = g.key; }), x = digest(g);
        if (fits(name)) calls.push({ title: name, meta: "Call \u00b7 next " + callTime(g.events[0]), run: open });
        if (x.state !== "ok") return;
        x.agenda.forEach(function (t) { if (fits(t)) calls.push({ title: t, meta: "Agenda \u00b7 " + name, run: open }); });
        x.yours.concat(x.others).forEach(function (a) { if (fits(a.text, a.owner)) calls.push({ title: a.text, meta: ["Action item", a.owner, name].filter(Boolean).join(" \u00b7 "), run: open }); });
        x.decisions.forEach(function (t) { if (fits(String(t))) calls.push({ title: String(t), meta: "Decision \u00b7 " + name, run: open }); });
      });
      add("Meetings", calls);
    }

    if (C.state === "ok") {
      var t = live.today, rank = function (r) { var d = r.end || r.start; return !d ? "8" : d >= t ? "0" + r.start : "9" + (99999999 - +d.replace(/-/g, "")); };
      add("Calendar", C.data.rows.filter(function (r) { return r.status !== "Cancelled" && fits(r.event, r.program, r.group, r.type, r.notes); })
        .sort(function (a, b) { return rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0; })
        .map(function (r) {
          return { title: dateTitle(r, CAL), meta: [r.start ? span(r) + ((r.end || r.start) < t ? ", past" : "") : "No date yet", programOf(r, CAL).name].join(" \u00b7 "), off: !!r.start && (r.end || r.start) < t,
            run: to("calendar", function () { if (r.start) { C.view = "month"; C.month = r.start.slice(0, 7); C.day = r.start; } else C.view = "list"; C.prog = ""; }) };
        }));
    }

    if (live.workflow.state === "ok") {
      add("Finance steps", live.workflow.steps.filter(function (s) { return fits(s.step, s.owner, s.area, s.systems, s.id); }).map(function (s) {
        return { title: s.step, meta: [s.area, s.owner, s.frequency].filter(Boolean).join(" \u00b7 "), run: to("cycle") };
      }));
    }

    var docs = [];
    LIBRARY.forEach(function (group) {
      group.items.forEach(function (it) {
        if (fits(it[0], it[1], group.shelf)) docs.push({ title: it[0], meta: it[1] + " \u00b7 " + group.shelf, url: /^https:/.test(it[2]) ? it[2] : "https://claude.ai/artifact/" + it[2] });
      });
    });
    if (live.gemAll.state === "ok") {
      live.gemAll.calls.forEach(function (c) {
        if (fits(c.name, "gemini notes")) docs.push({ title: c.name, meta: "Gemini notes \u00b7 latest " + showDate(c.notes[0].day, false), url: c.notes[0].url });
      });
    }
    add("Documents and links", docs);
    return groups;
  }

  function drawFind() {
    var F_ind = live.find, host = document.getElementById("find-results"), q = document.getElementById("find").value.trim();
    var words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) {
      F_ind.count = null;
      swap(host, h("section", { class: "card" }, h("div", { class: "empty" }, LISTS ? "Type in the search box to look through your to-dos, projects, follow-ups, meetings, dates, finance steps and documents."
        : ["Type in the search box to look through your meetings, dates, finance steps and documents. To-dos and projects are searched on ", link(ON_WEB + "search", "the web version"), "."])));
      return;
    }
    var groups = findGroups(words), total = groups.reduce(function (n, g) { return n + g.items.length; }, 0);
    var waiting = live.mcp && !live.none && (live.workflow.state === "loading" || live.meet.cal.state === "loading" || live.plan.state === "loading" || live.gemAll.state === "loading");
    F_ind.count = total;
    swap(host, [total ? null : h("section", { class: "card" }, h("div", { class: "empty" }, "Nothing matches \u201c" + clip(q, 60) + "\u201d" + (waiting ? " so far." : "."))),
      groups.map(function (g) {
        var all = F_ind.all[g.name], shown = all ? g.items : g.items.slice(0, 6);
        return h("section", { class: "card shelf" }, h("header", null, h("h2", null, g.name), h("span", { class: "aside" }, String(g.items.length))),
          h("ul", { class: "rows" }, shown.map(function (x) {
            var name = x.url ? link(x.url, x.title) : h("button", { class: "cardname", type: "button" }, x.title);
            if (!x.url) name.addEventListener("click", x.run);
            return h("li", x.off ? { class: "off" } : null, h("div", { class: "main" }, h("div", { class: "title" }, name), x.meta ? h("div", { class: "meta" }, x.meta) : null));
          })),
          g.items.length > 6 ? h("footer", null, button(all ? "Show fewer" : "Show all " + g.items.length, function () { F_ind.all[g.name] = !all; drawFind(); })) : null);
      }),
      waiting ? h("p", { class: "footnote" }, "Still loading some of what it looks through\u2026") : null,
      LISTS ? null : h("p", { class: "footnote" }, ["To-dos and projects are searched on ", link(ON_WEB + "search", "the web version"), "."])]);
  }

  function bindFind() {
    var box = document.getElementById("find");
    document.getElementById("find-form").addEventListener("submit", function (ev) { ev.preventDefault(); });
    box.addEventListener("input", function () {
      live.find.all = {};
      if (live.view !== "search") {
        if (!box.value.trim()) return;
        live.find.back = location.hash;
        location.hash = "search";                        // the results are drawn as the page turns to them
      } else drawBrief();                                // draws the results and counts them
    });
    box.addEventListener("keydown", function (ev) { if (ev.key === "Escape" && live.view === "search") { box.value = ""; box.blur(); leaveFind(); } });
    document.addEventListener("keydown", function (ev) {
      var at = document.activeElement;
      if (ev.key !== "/" || ev.ctrlKey || ev.metaKey || ev.altKey || (at && /^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName))) return;
      ev.preventDefault();
      if (live.view !== "search") { live.find.back = location.hash; location.hash = "search"; } else box.focus();
    });
  }

  /* Light or dark: the device decides until this button is used, and then this browser remembers. */
  function bindTheme() {
    var root = document.documentElement, b = document.getElementById("theme"), device = window.matchMedia("(prefers-color-scheme: dark)"), KEY = "dusc-theme";
    var dark = function () { var t = root.getAttribute("data-theme"); return t === "dark" || (t !== "light" && device.matches); };
    var name = function () { var to = dark() ? "Light mode" : "Dark mode"; b.lastElementChild.textContent = to; b.title = to; };
    try { var kept = localStorage.getItem(KEY); if (kept === "light" || kept === "dark") root.setAttribute("data-theme", kept); } catch (e) { /* no storage here: follow the device */ }
    name();
    b.addEventListener("click", function () {
      var to = dark() ? "light" : "dark";
      root.setAttribute("data-theme", to);
      try { localStorage.setItem(KEY, to); } catch (e) { /* this visit only */ }
      name();
    });
    device.addEventListener("change", name);
    new MutationObserver(name).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  }

  function bindCalendar(saved) {
    var P = live.plan;
    if (/^(plan|month|list)$/.test(saved.calView)) P.view = saved.calView;
    if (typeof saved.calProg === "string") P.prog = saved.calProg;
    each("#cal-views .chip", function (b) { b.addEventListener("click", function () { P.view = b.getAttribute("data-cal"); drawCalendar(); }); });
  }

  /* Four weeks of calls and their running notes: for "Next calls" on Today and the Meetings view. */
  function startCalls() {
    if (live.started.calls || !live.mcp || live.none || live.halted) return;
    live.started.calls = true;
    F_.meetCal.start();
    startMeetingDocs();
  }

  /* The running-notes docs feed the Today, Meetings and Projects views; start them once. */
  function startMeetingDocs() {
    if (live.started.meetDocs) return;
    live.started.meetDocs = true;
    Object.keys(F_.meetDocs).forEach(function (k) { F_.meetDocs[k].start(); });
  }

  /* ==========================================================================
     7. The feeds themselves
     ========================================================================== */

  var MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  var reads = {};   // Drive file id -> Feed reading one daily payment summary
  var F_ = {};      // named feeds

  function defineFeeds() {
    F_.context = new Feed({
      server: CONFIG.books, tool: "company_get_context", input: null, stale: 30 * MIN, keep: DAY, core: true,
      sections: [], render: renderContext,
      onGone: function () {
        setStatus("books", "Couldn't read the closing date from QuickBooks.");
        // the cycle view can still look for last month's package without the closing date
        setTimeout(syncPackageFeed, 0);
      }
    });

    F_.accounts = new Feed({
      server: CONFIG.books, tool: "accounts_search", input: { types: ["Bank", "Credit Card"], limit: 50 },
      stale: 10 * MIN, keep: DAY, core: true, sections: [S.cash], tiles: ["cash", "card"], render: renderAccounts
    });

    F_.payables = new Feed({
      server: CONFIG.books, tool: "reports_run", input: { report: "AgedPayables", period: { as_of: live.today } },
      stale: 10 * MIN, keep: DAY, core: true, sections: [S.payables], tiles: ["ap"], render: renderPayables
    });

    F_.calendar = new Feed({
      server: CONFIG.cal, tool: "list_events",
      input: { startTime: live.today + "T00:00:00", orderBy: "startTime", pageSize: 50 },
      stale: 3 * MIN, keep: DAY, poll: 10 * MIN, core: true, sections: [S.calendar], render: renderCalendar,
      onGone: function () { live.week = []; }
    });

    F_.mailAct = new Feed({
      server: CONFIG.mail, tool: "search_threads",
      input: { query: PRIVATE.mail.act, pageSize: CONFIG.mailPage, view: "THREAD_VIEW_SUMMARY" },
      stale: 3 * MIN, keep: DAY, poll: 10 * MIN, core: true, sections: [S.mailAct],
      render: function (p) { renderMail("act", p); }
    });

    F_.mailUnread = new Feed({
      server: CONFIG.mail, tool: "search_threads",
      input: { query: PRIVATE.mail.unread, pageSize: CONFIG.mailPage, view: "THREAD_VIEW_SUMMARY" },
      stale: 3 * MIN, keep: DAY, poll: 10 * MIN, core: true, sections: [S.mailUnread],
      render: function (p) { renderMail("unread", p); }
    });

    F_.rosterFind = new Feed({
      server: CONFIG.drive, tool: "search_files",
      input: {
        query: "parentId = '" + CONFIG.exportFolderId + "' and title contains 'Roster_Summary'",
        excludeContentSnippets: true, orderBy: "modifiedTime desc", pageSize: 1
      },
      stale: 15 * MIN, keep: DAY, core: true, sections: [], render: function (p) {
        var file = parseFiles(p)[0] || null;
        exportStatus(file);
        var changed = (file && file.id) !== (live.rosterFile && live.rosterFile.id);
        live.rosterFile = file;
        live.rosterProblem = "";
        if (changed || !F_.rosterRead) syncRosterRead();
      },
      onGone: function (text) {
        setStatus("export", "Couldn't look in the export folder.");
        live.rosterFile = null;
        live.rosterProblem = text || "Couldn't look in the export folder.";
        syncRosterRead();
      }
    });

    F_.reconFind = new Feed({
      server: CONFIG.drive, tool: "search_files",
      input: { query: "title contains 'PlayMetrics Reconciliation'", excludeContentSnippets: true, orderBy: "modifiedTime desc", pageSize: 1 },
      stale: 15 * MIN, keep: DAY, core: true, sections: [], render: function (p) {
        var file = parseFiles(p)[0];
        if (!file) { setStatus("recon", "No reconciliation workbook found in Drive."); return; }
        var mod = validDate(file.modified);
        setStatus("recon", file.title + (mod ? ", saved " + when(mod) : ""), null, null, file.url);
      },
      onGone: function () { setStatus("recon", "Couldn't look for the workbook in Drive."); }
    });

    F_.pnl = makePnlFeed(true);

    F_.exportFind = new Feed({
      server: CONFIG.drive, tool: "search_files",
      input: {
        query: "'" + CONFIG.exportFolderId + "' in ancestors and title contains 'Financial_Summary'",
        excludeContentSnippets: true, orderBy: "modifiedTime desc", pageSize: CONFIG.exportDays
      },
      stale: 15 * MIN, keep: DAY, core: true, silent: true, sections: [S.registrations], render: function (p) {
        live.exportFiles = parseFiles(p).slice(0, CONFIG.exportDays);
        syncExportReads();
      }
    });

    // Cycle view: the workflows sheet, and each cycle's latest mail
    F_.sheet = new Feed({
      server: CONFIG.docs, tool: "read",
      input: { ref: { object: "project", id: CONFIG.workflowSheet }, engine: "workbook" },
      stale: 10 * MIN, keep: DAY, core: true, sections: [S.mine, S.unowned], render: renderWorkflow,
      onGone: function (text) { live.workflow = { state: "failed", text: text, steps: [] }; drawSteps(); }
    });

    // Meetings view: four weeks of calendar, and each call's running-notes doc
    F_.meetCal = new Feed({
      server: CONFIG.cal, tool: "list_events",
      input: { startTime: live.today + "T00:00:00", endTime: shiftDay(live.today, 28) + "T00:00:00", orderBy: "startTime", pageSize: 100 },
      stale: 5 * MIN, keep: DAY, poll: 15 * MIN, core: true, sections: [],
      render: function (p, stamp) {
        live.meet.cal = { state: "ok", text: "", events: parseEvents(p), stamp: stamp };
        if (live.started.meetings) syncMeetingFeeds();
        drawMeetings();
      },
      onGone: function (text) {
        live.meet.cal = { state: "failed", text: text, events: [], stamp: "" };
        drawMeetings();
      }
    });

    F_.meetDocs = {};
    MEETINGS.forEach(function (m) {
      if (!m.notes) return;
      live.meet.docs[m.notes] = { state: "loading" };
      F_.meetDocs[m.notes] = new Feed({
        server: CONFIG.drive, tool: "read_file_content", input: { fileId: m.notes },
        stale: 10 * MIN, keep: DAY, core: true, sections: [],
        render: function (p, stamp) {
          var body = shaped(p, "fileContent");
          live.meet.docs[m.notes] = { state: "ok", notes: body.parsed || parseRunningNotes(fileText(p)), url: String(body.viewUrl || ""), stamp: stamp };
          drawMeetings();
          drawProjectsIfOpen();
        },
        onGone: function (text) {
          live.meet.docs[m.notes] = { state: "failed", text: text };
          drawMeetings();
          drawProjectsIfOpen();
        }
      });
    });

    // Calendar view: the master calendar workbook. On the web it arrives already read.
    F_.master = new Feed({
      server: CONFIG.drive, tool: "read_file_content", input: { fileId: CAL.file },
      stale: 30 * MIN, keep: DAY, core: true, sections: [],
      render: function (p, stamp) {
        var body = shaped(p, "fileContent"), P = live.plan;
        P.data = body.parsed || parseMaster(fileText(p));
        P.state = "ok";
        P.stamp = stamp;
        drawCalendar();
      },
      onGone: function (text) { live.plan.state = "failed"; live.plan.text = text; drawCalendar(); }
    });

    // Library: every Gemini note in Drive, newest first
    F_.gemAll = new Feed({
      server: CONFIG.drive, tool: "search_files",
      input: {
        query: "title contains 'Notes by Gemini' and mimeType = 'application/vnd.google-apps.document'",
        excludeContentSnippets: true, orderBy: "modifiedTime desc", pageSize: 50
      },
      stale: 15 * MIN, keep: DAY, core: true, sections: [],
      render: function (p) {
        live.gemAll.state = "ok";
        live.gemAll.calls = groupGemini(parseFiles(p));
        live.gemAll.more = !!shaped(p, "files").nextPageToken;
        drawLibrary();
      },
      onGone: function (text) { live.gemAll.state = "failed"; live.gemAll.text = text; live.gemAll.calls = []; drawLibrary(); }
    });

    F_.cmail = {};
    CYCLES.forEach(function (c) {
      if (!c.mail) return;
      F_.cmail[c.key] = new Feed({
        server: CONFIG.mail, tool: "search_threads",
        input: { query: c.mail, pageSize: 2, view: "THREAD_VIEW_SUMMARY" },
        stale: 5 * MIN, keep: DAY, core: true, sections: [C[c.key]],
        render: function (p) {
          var threads = parseThreads(p);
          C[c.key].show(threads.length
            ? h("ul", { class: "rows" }, threads.map(cycleMailRow))
            : h("div", { class: "empty" }, "Nothing in the last 45 days."));
        }
      });
    });
  }

  /* The month-by-month report is a few hundred rows. If that is too much to pass to a page,
     ask again for totals only. */
  function makePnlFeed(byMonth) {
    var input = { period: { start: live.fyStart, end: live.today } };
    if (byMonth) input.summarize_by = "Month";
    live.pnlByMonth = byMonth;
    return new Feed({
      server: CONFIG.books, tool: "reports_profit_and_loss", input: input,
      stale: 10 * MIN, keep: DAY, core: true, sections: [S.pnl, S.income, S.spend], tiles: ["net"], render: renderPnl,
      onGone: function () {
        if (live.pnlByMonth && F_.pnl && F_.pnl.code === "response_too_large") {
          var old = F_.pnl;
          setTimeout(function () {
            old.drop();
            F_.pnl = makePnlFeed(false);
            F_.pnl.start();
          }, 0);
        }
      }
    });
  }

  /* The roster table is only read once the Programs view has been opened. */
  function syncRosterRead() {
    if (!live.started.programs) return;
    if (F_.rosterRead) { F_.rosterRead.drop(); F_.rosterRead = null; }
    live.roster = null;
    S.rosters.filled = false;
    if (!live.rosterFile) {
      ["teams", "accepted", "pending", "short"].forEach(function (k) {
        emptyTile(k, live.rosterProblem ? "Not loaded" : "No roster summary");
      });
      S.rosters.setAside("");
      S.rosters.blank(live.rosterProblem || "No roster summary was found in the export folder.");
      S.rosters.note(live.rosterProblem ? "Not loaded" : "", live.rosterProblem ? "warn" : "",
        live.rosterProblem ? button("Try again", function () { F_.rosterFind.autoRetried = false; F_.rosterFind.start(); }) : null);
      return;
    }
    F_.rosterRead = new Feed({
      server: CONFIG.drive, tool: "read_file_content", input: { fileId: live.rosterFile.id },
      stale: 6 * HOUR, keep: 7 * DAY, core: false, sections: [S.rosters], tiles: ["teams", "accepted", "pending", "short"],
      render: function (p) { live.roster = p.parsed || parseRoster(fileText(p)); drawRosters(); }
    });
    F_.rosterRead.start();
  }

  /* One watched read per daily summary; files that dropped off the list are let go. */
  function syncExportReads() {
    var keep = {};
    live.exportFiles.forEach(function (f) { keep[f.id] = true; });
    Object.keys(reads).forEach(function (id) {
      if (!keep[id]) { reads[id].drop(); delete reads[id]; delete live.exportDays[id]; }
    });
    live.exportFiles.forEach(function (f) {
      if (reads[f.id]) return;
      live.exportDays[f.id] = { state: "loading", programs: [] };
      reads[f.id] = new Feed({
        server: CONFIG.drive, tool: "read_file_content", input: { fileId: f.id },
        stale: 6 * HOUR, keep: 7 * DAY, core: false, sections: [],
        render: function (p) { live.exportDays[f.id] = { state: "ok", programs: p.parsed || parseFinancial(fileText(p)) }; drawRegistrations(); },
        onGone: function () { live.exportDays[f.id] = { state: "failed", programs: [] }; drawRegistrations(); }
      });
      reads[f.id].start();
    });
    drawRegistrations();
  }

  /* Feeds start when their view is first opened; the Today set starts straight away
     because its figures also sit on the other boards. */
  function startAccounts() {
    if (live.started.accounts) return;
    live.started.accounts = true;
    F_.accounts.start();
  }

  function startSteps() {
    if (live.started.steps) return;
    live.started.steps = true;
    F_.sheet.start();
  }

  function startFor(view) {
    if (!live.mcp || live.none || live.halted) return;
    if (!live.started.base) {
      live.started.base = true;
      startInTurn(WEB ? [[F_.calendar, F_.master, F_.context, F_.rosterFind]] : [
        [F_.context],
        [F_.calendar],
        [F_.mailAct],
        [F_.rosterFind, F_.reconFind, F_.master]
      ], startCalls);
      if (WEB) startSteps();                             // the runs on Today need the steps, and here they are already on the device
    }
    if (view === "money" && !live.started.money) {
      live.started.money = true;
      if (!WEB) { startAccounts(); F_.payables.start(); }   // the web version draws its own copy of the balances
      F_.pnl.start();
    }
    if (view === "expenses" && !live.started.expenses) {
      live.started.expenses = true;
      if (!WEB) startAccounts();                         // the card accounts say whose card a charge was on
      startSpend();
    }
    if (view === "programs" && !live.started.programs) {
      live.started.programs = true;
      F_.exportFind.start();
      if (F_.rosterFind.hasData || F_.rosterFind.code) syncRosterRead();
      else S.rosters.wait();
    }
    if (view === "cycle" && !live.started.cycle) {
      live.started.cycle = true;
      startSteps();
      if (!WEB) Object.keys(F_.cmail).forEach(function (k) { F_.cmail[k].start(); });
      syncPackageFeed();
    }
    if (view === "meetings" && !live.started.meetings) {
      live.started.meetings = true;
      startCalls();
      if (live.meet.cal.state === "ok") syncMeetingFeeds();   // Today reads the calls without these
      drawMeetings();
      // the cards quote figures from the Money and Programs views, so load those too, a moment later
      setTimeout(function () { startFor("money"); }, 1200);
      setTimeout(function () { startFor("programs"); }, 2400);
    }
    if (view === "library" && !live.started.library) {
      live.started.library = true;
      live.gemAll.state = "loading";
      F_.gemAll.start();
      drawLibrary();
    }
    if (view === "projects" && !live.started.projects) {
      live.started.projects = true;
      startMeetingDocs();        // agendas and action items are searched for each project's watch words
      syncProjectSignals();
      drawProjectsIfOpen();
    }
    assess();
  }

  /* Start one connector's lookups, and the next connector's only once the first has answered,
     so a first visit asks for one permission at a time instead of four at once. */
  function startInTurn(groups, done) {
    var i = 0;
    function next() {
      if (i >= groups.length) { done(); return; }
      var group = groups[i++], moved = false;
      group.forEach(function (f) {
        f.onSettle = function () {
          f.onSettle = null;
          if (!moved) { moved = true; next(); }
        };
        f.start();
      });
    }
    next();
  }

  /* ==========================================================================
     8. Library: links to the club's other pages. Edit this list to add one.
     ========================================================================== */

  var LIBRARY = PRIVATE.library;

  function drawLibrary() {
    var input = document.getElementById("lib-filter");
    var words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    var fits = function (text) { text = text.toLowerCase(); return words.every(function (w) { return text.indexOf(w) !== -1; }); };
    var shown = 0, shelves = [];
    LIBRARY.forEach(function (group, i) {
      var items = group.items.filter(function (it) { return fits(it[0] + " " + it[1] + " " + group.shelf); });
      if (items.length) {
        shown += items.length;
        shelves.push(h("section", { class: "card shelf" },
          h("header", null, h("h2", null, group.shelf), h("span", { class: "aside" }, String(items.length))),
          h("ul", { class: "rows" }, items.map(function (it) {
            return row(link(/^https:/.test(it[2]) ? it[2] : "https://claude.ai/artifact/" + it[2], it[0]), null, h("span", { class: "kind" }, it[1]));
          }))));
      }
      if (i === 0) {
        var gem = geminiShelf(words, fits);
        shown += gem.shown;
        if (gem.node) shelves.push(gem.node);
      }
    });
    swap(document.getElementById("shelves"), shelves);
    document.getElementById("lib-empty").hidden = shown > 0;
  }

  /* Gemini's notes, one line per call with a link for each date. Read live, so new ones appear by themselves. */
  function geminiShelf(words, fits) {
    var G = live.gemAll, body, foot = null, n = 0;
    if (G.state === "ok") {
      var calls = G.calls.filter(function (c) {
        return fits(c.name + " gemini meeting notes " + c.notes.map(function (x) { return showDate(x.day, true); }).join(" "));
      });
      n = calls.length;
      if (!n && words.length) return { node: null, shown: 0 };
      var list = words.length || G.all ? calls : calls.slice(0, 8);
      body = n ? h("ul", { class: "rows" }, list.map(function (c) {
        return h("li", null, h("div", { class: "main" },
          h("div", { class: "title" }, link(c.notes[0].url, c.name)),
          h("div", { class: "meta dates" }, c.notes.map(function (x) { return link(x.url, showDate(x.day, false)); }))),
          h("div", { class: "end" }, c.notes.length > 1 ? h("span", { class: "meta" }, c.notes.length + " notes") : null));
      })) : h("div", { class: "empty" }, "No Gemini notes were found in your Drive.");
      foot = h("footer", null,
        !words.length && n > 8 ? button(G.all ? "Show fewer" : "Show all " + n + " calls", function () { G.all = !G.all; drawLibrary(); }) : null,
        G.more ? h("span", null, "Showing the 50 newest.") : null,
        link("https://drive.google.com/drive/search?q=%22Notes%20by%20Gemini%22", "Search them in Drive"));
    } else if (words.length) {
      return { node: null, shown: 0 };
    } else if (G.state === "failed" || live.none) {
      body = h("div", { class: "empty" }, G.text || "Not available in this view.");
      foot = live.mcp && !live.none ? h("footer", { class: "warn" }, h("span", null, "Not loaded"),
        retryButton(F_.gemAll, function () { G.state = "loading"; drawLibrary(); })) : null;
    } else {
      body = [h("div", { class: "skel" }), h("div", { class: "skel short" })];
    }
    return { shown: n, node: h("section", { class: "card shelf" },
      h("header", null, h("h2", null, "Gemini notes by call"), h("span", { class: "aside" }, n ? plural(n, "call") : "")), body, foot) };
  }

  /* ==========================================================================
     9. Routing and start-up
     ========================================================================== */

  var VIEWS = ["today", "board", "followups", "calendar", "finance", "programs", "meetings", "projects", "library", "search"]
    .filter(function (v) { return document.getElementById("view-" + v); });      // follow-ups are only on the web

  function route() {
    var name = (location.hash || "").replace(/^#/, "");
    var spendChip = document.querySelector('#fin-views [data-fin="expenses"]');
    if (name === "expenses" && (!spendChip || spendChip.hidden)) name = "cycle";         // no copy of the expenses yet
    if (name === "money" || name === "cycle" || name === "expenses") { live.fin = name; name = "finance"; }   // the parts of Finance keep their own addresses
    if (VIEWS.indexOf(name) === -1) name = "today";
    VIEWS.forEach(function (v) {
      document.getElementById("view-" + v).className = "view" + (v === name ? " on" : "");
    });
    var tabs = document.querySelector(".tabs");
    each(".tabs a", function (a) {
      if (a.getAttribute("data-tab") !== name) { a.removeAttribute("aria-current"); return; }
      a.setAttribute("aria-current", "page");
      document.getElementById("view-title").textContent = name === "today" ? F.long.format(new Date()) : name === "search" ? "Search" : a.firstChild.textContent.trim();
      if (tabs.scrollWidth > tabs.clientWidth) tabs.scrollLeft = a.offsetLeft - (tabs.clientWidth - a.offsetWidth) / 2;
    });
    live.view = name;
    var adds = name === "today" || name === "board";     // the two views where a to-do is added
    if (LISTS) document.getElementById("quick").hidden = !adds;
    document.getElementById("sky").className = "sky" + (adds && LISTS ? " tall" : "");
    if (name === "finance") pickFin();
    var box = document.getElementById("find");
    document.querySelector(".side").className = "side" + (name === "search" ? " finding" : "");   // on a narrow screen the box shows only while searching
    if (name === "search") { startFinding(); if (!box.value) setTimeout(function () { box.focus(); }, 0); }
    else box.value = "";
    if (name === "calendar") drawCalendar(); else drawBrief();
    startFor(name === "finance" ? live.fin : name);
  }

  /* Finance is one page in parts: the cycle (dates, runs and steps), the money (balances and results) and a week of expenses. */
  function pickFin() {
    var spend = document.getElementById("fin-expenses"), chip = document.querySelector('#fin-views [data-fin="expenses"]');
    if (live.fin === "expenses" && (!spend || !chip || chip.hidden)) live.fin = "cycle";
    each("#fin-views .chip", function (b) { b.setAttribute("aria-pressed", b.getAttribute("data-fin") === live.fin ? "true" : "false"); });
    document.getElementById("fin-cycle").hidden = live.fin !== "cycle";
    document.getElementById("fin-money").hidden = live.fin !== "money";
    if (spend) spend.hidden = live.fin !== "expenses";
  }

  function pickMail(which) {
    live.mailTab = which;
    each("#mail-chips .chip", function (b) { b.setAttribute("aria-pressed", b.getAttribute("data-mail") === which ? "true" : "false"); });
    document.getElementById("mail-act").hidden = which !== "act";
    document.getElementById("mail-unread").hidden = which !== "unread";
    if (which === "unread" && !live.started.unread && live.mcp && !live.none) {
      live.started.unread = true;
      F_.mailUnread.start();
    }
  }

  /* `saved` is what the page handed over just before it was last reloaded by a new version:
     the library filter and any project form that was open, so nothing typed is lost. */
  function boot(saved) {
    saved = saved && typeof saved === "object" ? saved : {};
    var P = live.proj;
    if (typeof saved.filter === "string") document.getElementById("lib-filter").value = saved.filter;
    if (PROJECT_FILTERS[saved.projFilter]) P.filter = saved.projFilter;
    if (typeof saved.meetOpen === "string") live.meet.open = saved.meetOpen;
    if (saved.fin === "money" || saved.fin === "cycle" || saved.fin === "expenses") live.fin = saved.fin;
    if (LISTS && saved.proj && typeof saved.proj.id === "string" && saved.proj.v && typeof saved.proj.v === "object") {
      P.editing = saved.proj.id;
      P.draft = {
        name: String(saved.proj.v.name || ""), next: String(saved.proj.v.next || ""), due: String(saved.proj.v.due || ""),
        watch: String(saved.proj.v.watch || ""), notes: String(saved.proj.v.notes || "")
      };
    }
    if (hot && typeof hot.snapshot === "function") {
      try {
        hot.snapshot(function () {
          return {
            filter: document.getElementById("lib-filter").value,
            projFilter: P.filter,
            meetOpen: live.meet.open,
            fin: live.fin,
            cardView: live.cards.view,
            calView: live.plan.view,
            calProg: live.plan.prog,
            card: live.cards.editing ? { id: live.cards.editing, v: live.cards.draft } : null,
            quick: LISTS ? { "quick-today": document.getElementById("quick-today").value } : null,
            proj: P.editing ? { id: P.editing, v: P.draft || {} } : null
          };
        });
      } catch (e) { /* nothing to hand over, then */ }
    }

    each("#fin-views .chip", function (b) {
      b.addEventListener("click", function () { location.hash = b.getAttribute("data-fin"); });
    });
    each("#proj-chips .chip", function (b) {
      b.addEventListener("click", function () { P.filter = b.getAttribute("data-proj"); drawProjects(); });
    });
    if (LISTS) document.getElementById("proj-add").addEventListener("click", function () {
      if (P.busy || P.state !== "ok" || P.readOnly) return;
      P.editing = "new"; P.draft = null; P.confirm = "";
      drawProjects();
    });

    if (!LISTS) { P.state = "none"; live.cards.state = "none"; }
    bindCards(saved);
    bindCalendar(saved);
    bindFind();
    bindTheme();
    buildCycle();
    defineFeeds();
    drawLibrary();
    drawProjects();
    document.getElementById("lib-filter").addEventListener("input", drawLibrary);
    each("#mail-chips .chip", function (b) {
      b.addEventListener("click", function () { pickMail(b.getAttribute("data-mail")); });
    });
    sections.forEach(function (s) { s.wait(); });
    drawCycleDates();   // the cycle dates need no connector
    drawSteps();
    drawMeetings();
    window.addEventListener("hashchange", function () { route(); window.scrollTo(0, 0); });
    route();
    if (WEB) WEB.ready({ h: h, row: row, swap: swap, link: link, button: button, clip: clip, plural: plural, live: live, openCard: openCard,
      dayLabel: dayLabel, showDate: showDate, shiftDay: shiftDay, when: when, dayKey: dayKey, time: F.time,
      money: money, short: short, barRow: barRow, toast: toast, today: drawCards, cardOf: cardOf, tick: tick, dueWords: dueWords, addCard: addCard, meetings: drawMeetingNumbers });

    refreshBtn.addEventListener("click", function () {
      if (!live.mcp || live.none || live.halted) return;
      if (dayKey(new Date()) !== live.today) { location.reload(); return; }   // a new day: the date-bound lookups need rebuilding
      refreshBtn.disabled = true;
      setTimeout(function () { refreshBtn.disabled = false; }, 4000);
      feeds.forEach(function (f) { f.autoRetried = false; });
      live.mcp.invalidate().then(function () {
        // watched lookups run again by themselves; restart the ones that had stopped on a failure
        feeds.slice().forEach(function (f) {
          if (f.code) f.start();
          else if (f.unsub) f.spec.sections.forEach(function (s) { s.note("Refreshing\u2026"); });
        });
      }, restartAll);
    });

    if (!window.claude || typeof window.claude.use !== "function") {
      noLive();
      P.state = "none";
      live.cards.state = "none";
      drawProjects();
      drawCards();
      return;
    }

    // on the web, what the page saves; in Claude it saves nothing
    if (LISTS) window.claude.use("db").then(function (db) {
      if (!db) { P.state = "none"; live.cards.state = "none"; drawProjects(); drawCards(); return; }
      P.db = db;
      subscribeProjects();
      subscribeCards();
      subscribePlan();
      subscribeRuns();
    }, function () {
      P.state = "none";
      live.cards.state = "none";
      drawProjects();
      drawCards();
    });

    var slow = setTimeout(function () {
      if (!live.mcp && !live.none) stateEl.textContent = "Still connecting to your tools\u2026";
    }, 10000);

    window.claude.use("mcp").then(function (mcp) {
      clearTimeout(slow);
      if (!mcp) { noLive(); return; }
      live.mcp = mcp;
      refreshBtn.disabled = false;
      if (!WEB) stateEl.textContent = "Loading\u2026";
      route();
      if (live.mailTab === "unread") pickMail("unread");
    }, function () {
      clearTimeout(slow);
      noLive();
    });
  }

  /* Start once. When the page comes back from a reload it asks first for what it handed over;
     if that never answers, it starts empty-handed rather than not at all. */
  var hot = window.claude && window.claude.hot;
  var booted = false;
  function bootOnce(saved) {
    if (booted) return;
    booted = true;
    boot(saved);
  }
  if (hot && typeof hot.ready === "function") {
    try { hot.ready(bootOnce); } catch (e) { bootOnce({}); }
    setTimeout(function () { bootOnce({}); }, 1500);
  } else {
    bootOnce(hot && hot.data ? hot.data : {});
  }
})();
