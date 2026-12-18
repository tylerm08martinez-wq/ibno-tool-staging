'use strict';

// Report freshness core — the guard against SILENT DICTIONARY STARVATION
// (PRD #396, issue #399; design in ADR-0016, decision 3).
//
// THE TRAP THIS EXISTS TO PREVENT (ADR-0016 Context): the Address Correction
// Dictionary ages a mapping out once its newest event date is older than
// `recencyWindowDays` (currently 30) before today, and `asOf` advances with
// the calendar. So a Standing Report that is persisted but never re-dropped
// will, after ~30 days, have all its mappings silently age out — the tool just
// gets quieter, with no error. This module computes each Standing Report's
// data recency and escalates a re-pull NUDGE before that 30-day cliff.
//
// DELIBERATE INVARIANTS (ADR-0016 Consequences — do NOT "simplify" these away;
// a hardcoded age-from-drop-date threshold would reintroduce silent starvation):
//
//   1. Thresholds DERIVE FROM `recencyWindowDays`, never hardcoded. Nudge
//      softly at ~half the window (~15d at 30) and firmly at ~three-quarters
//      (~22d at 30), so a re-pull reliably happens before the aging cliff. The
//      window is an INPUT so the coupling tracks any retuning of the dictionary.
//
//   2. Age is measured from the report's NEWEST EVENT DATE (corrections `Date`
//      = '1<YY><MMDD>', manual assignment `SCAN_DT1` = 'MM/DD/YYYY'), NOT the
//      drop timestamp — because dictionary aging keys on event dates, and
//      re-dropping a STALE export must not read as "fresh."
//
//   3. If the newest event date can't be parsed → treated as UNKNOWN age and
//      prompts a re-pull (never assumed fresh — failing open here would mask
//      exactly the starvation this guards against).
//
//   4. The nudge is ADVISORY ONLY. It NEVER blocks using the persisted data;
//      it just tells Tyler when to re-pull.
//
// Pure + dual-loadable, no DOM / no storage (mirrors lib/address-catcher-
// session.js and lib/address-catcher-persist.js):
//   - Browser: window.ReportFreshness
//   - Node: require('./lib/report-freshness')

(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ReportFreshness = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {

  const DAY_MS = 24 * 60 * 60 * 1000;

  // The dictionary's default aging window (lib/address-dictionary.js's
  // recencyWindowDays, ADR-0016). Exposed so callers that don't thread an
  // explicit window still couple to the SAME number — but the coupling is the
  // point, so callers SHOULD pass the dictionary's actual window.
  const DEFAULT_RECENCY_WINDOW_DAYS = 30;

  // Candidate date-field names per Standing Report type. Both parsed record
  // shapes (AddressCatcherSession.parseCorrectionsRows / parseAssignmentRecords)
  // expose the event date as `.date`; the type-specific raw column names are
  // listed too so dataRecency also works if handed rawer objects. Corrections
  // = the Address Corrections Report's `Date` ('1<YY><MMDD>'); assignment = the
  // Manual Assignment Detail's `SCAN_DT1` ('MM/DD/YYYY', surfaced as scanDate).
  const DATE_FIELDS_BY_TYPE = {
    corrections: ['date', 'Date'],
    assignment: ['date', 'scanDate', 'SCAN_DT1', 'SCAN DT'],
  };

  // parseEventDate(raw) -> epoch ms (UTC midnight of the calendar day), or null
  // if unparseable. Handles every date format that flows through a Standing
  // Report, mirroring lib/address-dictionary.js's parseEntryDate PLUS the
  // manual assignment 'MM/DD/YYYY' form:
  //   - '1<YY><MMDD>'  (Address Corrections Report `Date`, e.g. '1260612')
  //   - 'MM/DD/YYYY'    (Manual Assignment Detail `SCAN_DT1`, e.g. '06/12/2026')
  //   - 'YYYY-MM-DD'    (ISO-ish, used by tests / any normalized caller)
  //   - Date.parse fallback for anything else.
  // Unlike the dictionary's forgiving aging (which fails OPEN), an unparseable
  // date here returns null so freshness can fail toward "unknown → re-pull"
  // rather than silently reading as fresh.
  function parseEventDate(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return null;

    // '1<YY><MMDD>' encoded corrections date.
    const encoded = /^1(\d{2})(\d{2})(\d{2})$/.exec(s);
    if (encoded) {
      const year = 2000 + Number(encoded[1]);
      const month = Number(encoded[2]);
      const day = Number(encoded[3]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const t = Date.UTC(year, month - 1, day);
        if (!isNaN(t)) return t;
      }
      // Falls through if the digits aren't a plausible month/day.
    }

    // 'MM/DD/YYYY' manual assignment scan date.
    const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (us) {
      const month = Number(us[1]);
      const day = Number(us[2]);
      const year = Number(us[3]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const t = Date.UTC(year, month - 1, day);
        if (!isNaN(t)) return t;
      }
      return null;
    }

    // 'YYYY-MM-DD' ISO-ish.
    const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (iso) {
      const t = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
      return isNaN(t) ? null : t;
    }

    const t = Date.parse(s);
    if (isNaN(t)) return null;
    // Normalize a generic parse to its UTC calendar day so age math stays
    // day-granular regardless of any time component.
    const d = new Date(t);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }

  // newestEventDate(records, dateField) -> epoch ms of the MAX parseable event
  // date across `records`, or null if none parse. `dateField` is a field name
  // or array of candidate field names (first non-blank wins per record).
  function newestEventDate(records, dateField) {
    if (!Array.isArray(records) || records.length === 0) return null;
    const fields = Array.isArray(dateField)
      ? dateField
      : [dateField == null ? 'date' : dateField];
    let max = null;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec || typeof rec !== 'object') continue;
      let raw = '';
      for (let f = 0; f < fields.length; f++) {
        const v = rec[fields[f]];
        if (v != null && String(v).trim() !== '') { raw = v; break; }
      }
      const t = parseEventDate(raw);
      if (t != null && (max == null || t > max)) max = t;
    }
    return max;
  }

  // dataRecency(records, reportType) -> newest event date (epoch ms) or null.
  // The AC-named entry point: `reportType` selects which date fields to read
  // ('corrections' → `Date`, 'assignment' → `SCAN_DT1`), defaulting to `.date`
  // (what both parsed record shapes expose) for an unknown/omitted type.
  function dataRecency(records, reportType) {
    const fields = DATE_FIELDS_BY_TYPE[reportType] || ['date'];
    return newestEventDate(records, fields);
  }

  // ageInDays(recency, asOf) -> whole days between `recency` and `asOf`, or null
  // if recency is null (unknown). `recency` is epoch ms (UTC midnight) or a
  // date string; `asOf` defaults to now and may carry a time-of-day — it is
  // normalized to its UTC calendar day so age is measured day-to-day, matching
  // how lib/address-dictionary.js compares lastSeen against its cutoff. A
  // future event date yields a negative age (reads as fresh).
  function ageInDays(recency, asOf) {
    let recencyMs;
    if (recency == null || recency === '') return null;
    if (typeof recency === 'number') recencyMs = recency;
    else recencyMs = parseEventDate(recency);
    if (recencyMs == null || isNaN(recencyMs)) return null;

    const ref = asOf == null ? new Date() : new Date(asOf);
    if (isNaN(ref.getTime())) return null;
    const asOfDayMs = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
    return Math.round((asOfDayMs - recencyMs) / DAY_MS);
  }

  // thresholds(recencyWindowDays) -> { soft, firm } day counts, DERIVED from
  // the dictionary's aging window (never hardcoded): soft at half, firm at
  // three-quarters — so a re-pull is prompted before the full-window cliff.
  // Falls back to the default window for a non-positive / non-finite input so a
  // bad call can't disable the guard.
  function thresholds(recencyWindowDays) {
    let w = Number(recencyWindowDays);
    if (!isFinite(w) || w <= 0) w = DEFAULT_RECENCY_WINDOW_DAYS;
    return { soft: w / 2, firm: (w * 3) / 4 };
  }

  // nudgeLevel(ageDays, recencyWindowDays) -> 'fresh' | 'soft' | 'firm' |
  // 'unknown'. Thresholds derive from `recencyWindowDays`. `ageDays == null`
  // (unparseable / unknown recency) is 'unknown' — which the UI treats as a
  // re-pull prompt, NOT as fresh.
  function nudgeLevel(ageDays, recencyWindowDays) {
    if (ageDays == null || isNaN(ageDays)) return 'unknown';
    const t = thresholds(recencyWindowDays);
    if (ageDays >= t.firm) return 'firm';
    if (ageDays >= t.soft) return 'soft';
    return 'fresh';
  }

  // freshness(records, opts) -> { ageDays, level, newestEventDate } — the
  // convenience wrapper the tool wires per Standing Report.
  //   opts.recencyWindowDays  the dictionary's aging window (default 30).
  //   opts.asOf               reference "now" (default new Date()).
  //   opts.reportType         'corrections' | 'assignment' (picks date fields).
  //   opts.dateField          explicit field name/list, overrides reportType.
  // A report whose newest event date can't be parsed → { ageDays: null,
  // level: 'unknown', newestEventDate: null }: prompt a re-pull, never fresh.
  function freshness(records, opts) {
    const o = opts || {};
    const window = o.recencyWindowDays == null
      ? DEFAULT_RECENCY_WINDOW_DAYS
      : o.recencyWindowDays;
    const fields = o.dateField != null
      ? o.dateField
      : (DATE_FIELDS_BY_TYPE[o.reportType] || ['date']);
    const newest = newestEventDate(records, fields);
    if (newest == null) {
      return { ageDays: null, level: 'unknown', newestEventDate: null };
    }
    const ageDays = ageInDays(newest, o.asOf);
    return {
      ageDays: ageDays,
      level: nudgeLevel(ageDays, window),
      newestEventDate: newest,
    };
  }

  // inboundFreshness(sortDate, asOf) -> { status, ageDays, sortDate } for the
  // DAILY INBOUND (issue #400, ADR-0016 decision 4). Unlike a Standing Report
  // — which nudges on a ~biweekly cadence derived from recencyWindowDays — the
  // Daily Inbound is expected fresh EACH SORT, so its only question is "is this
  // today's?". `sortDate` is the inbound's own sort date (its INBOUND_DATE,
  // e.g. AddressCatcherSession.inboundSortDate(rows), a 'YYYY-MM-DD' string) or
  // any parseEventDate-able value; `asOf` defaults to now.
  //   - status 'today'   : sort date is today or later (a future date also
  //                        reads as today — it is NOT before today).
  //   - status 'stale'   : sort date is BEFORE today — a restored yesterday's
  //                        worklist that must be flagged as "not today's
  //                        inbound," yet stays usable until a fresh one is
  //                        dropped (advisory, never blocks — ADR-0016 dec 4).
  //   - status 'unknown' : sort date is blank/unparseable — flagged, NEVER
  //                        assumed to be today (mirrors the Standing Report
  //                        unknown → re-pull invariant; failing open here would
  //                        let an undated restore masquerade as today's).
  //
  // TIMEZONE (issue #400 review): the today-vs-before-today decision is made in
  // the report's own LOCAL calendar frame, NOT via ageInDays (which keys on the
  // UTC calendar day — correct for the Standing Reports' ±1-day-tolerant nudge,
  // but wrong here). The inbound's sort date is a NAIVE local date, and this
  // station runs a NIGHT SORT in Phoenix (UTC-7): once local evening rolls the
  // UTC clock to tomorrow, a UTC-day comparison would read a freshly-dropped
  // TODAY inbound as ageDays=1 → 'stale', a nightly false alarm on today's own
  // report. Comparing the report's naive day against asOf's LOCAL day keeps a
  // today-dated inbound reading 'today' through the whole sort.
  function inboundFreshness(sortDate, asOf) {
    const reportDayMs = parseEventDate(sortDate); // UTC-midnight of the naive date
    if (reportDayMs == null) {
      return { status: 'unknown', ageDays: null, sortDate: sortDate || null };
    }
    const ref = asOf == null ? new Date() : new Date(asOf);
    if (isNaN(ref.getTime())) {
      return { status: 'unknown', ageDays: null, sortDate: sortDate || null };
    }
    // asOf's LOCAL calendar day, pinned to UTC-midnight so it compares
    // day-to-day against the naive report day in the SAME frame.
    const todayLocalDayMs = Date.UTC(ref.getFullYear(), ref.getMonth(), ref.getDate());
    const ageDays = Math.round((todayLocalDayMs - reportDayMs) / DAY_MS);
    if (ageDays > 0) return { status: 'stale', ageDays: ageDays, sortDate: sortDate };
    return { status: 'today', ageDays: ageDays, sortDate: sortDate };
  }

  // ── The ONE mode-of-INBOUND_DATE reader (issue #464) ────────────────────
  //
  // A "sort date" for the Inbound and Van Scans report is the MOST COMMON
  // normalized INBOUND_DATE across its data rows. Two implementations of that
  // used to exist — AddressCatcherSession.inboundSortDate (skipped rows with a
  // blank PKG_LABEL_XREF) and IbnoSession.modeInboundDate (counted every dated
  // row) — and they DISAGREED on a file mixing blank-tracking rows dated one
  // day with real rows dated another. Both now delegate here: this is the only
  // place the two SESSION readers compute the mode, so
  // IbnoSession.mergeEarlySort's records-facing primary/secondary decision
  // reads the same number the notes do.
  //
  // NOT the only INBOUND_DATE reader in the repo. lib/sort-day.js keeps its
  // own (SortDay.sortDayOf) for the sort-day store, and it deliberately
  // DIVERGES — IbnoRules.toIsoDate(46246) is '' where sortDayOf reads the same
  // rows as '2026-08-12'. Pre-existing and documented in sort-day.js's own
  // header; read it before assuming these can be collapsed into one.
  //
  // RECONCILED SEMANTICS: SKIP blank-PKG_LABEL_XREF rows (the Address
  // Catcher's behaviour) — a row with no tracking id is not a package, so it
  // does not get a vote on which day the report is. Settled by MEASUREMENT,
  // not preference: across every real export in reports/source-files/ and
  // inbox/ carrying a PKG_LABEL_XREF header (8 files, 120,209 data rows) there
  // are ZERO blank-tracking rows, so the choice is unobservable on real data
  // and the safer reading wins. If that ever stops being true, this comment is
  // the thing to re-measure.
  //
  // Deliberately NOT the first data row's date: on a report pulled fresh
  // mid-sort the early-sort rows dated today can sort ahead of the bulk of
  // yesterday's rows, so "first row" would misidentify the file's sort date.
  // Ties break by FIRST OCCURRENCE.
  //
  // Takes the report's DATA rows plus a column getter, NOT a whole file — the
  // two callers slice off their SSRS preamble differently (the Address Catcher
  // via InboundScans.findHeaderIndex, the IBNO Coder via its own sliceReport,
  // which additionally requires a PKG_LABEL_XREF + INBOUND_DATE header), and
  // consolidating the mode must not quietly change either one's idea of where
  // the data starts.
  //
  //   dataRows  the rows BELOW the header row
  //   get       a lib/csv.js columnGetter bound to that header row
  //   opts.toIsoDate  the date normalizer. Optional: defaults to
  //                   IbnoRules.toIsoDate, resolved LAZILY (never at module
  //                   evaluation) so this file may be <script src>'d in any
  //                   order relative to lib/ibno-rules.js. The Address Catcher
  //                   passes its OWN normalizer, which returns '' when
  //                   IbnoRules isn't loaded — IbnoRules is optional there and
  //                   consolidating must not make it mandatory.
  //
  // Returns 'YYYY-MM-DD', or '' when no row yields a parseable date. '' is
  // "unknown", never a usable key — callers must treat it as such.
  function modeInboundDate(dataRows, get, opts) {
    if (!Array.isArray(dataRows) || dataRows.length === 0) return '';
    if (typeof get !== 'function') return '';
    const o = opts || {};
    const toIso = typeof o.toIsoDate === 'function' ? o.toIsoDate : defaultToIsoDate;

    const counts = Object.create(null);
    const order = [];
    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      if (!Array.isArray(row)) continue;
      if (!get(row, 'PKG_LABEL_XREF')) continue; // no tracking id -> not a package
      const iso = toIso(get(row, 'INBOUND_DATE'));
      if (!iso) continue;
      if (counts[iso] === undefined) { counts[iso] = 0; order.push(iso); }
      counts[iso] += 1;
    }

    let best = '';
    let bestCount = 0;
    for (let i = 0; i < order.length; i++) {
      if (counts[order[i]] > bestCount) { bestCount = counts[order[i]]; best = order[i]; }
    }
    return best;
  }

  // The default date normalizer: the IBNO Coder's own toIsoDate. Resolved on
  // every call (cheap: a global read or a warm require) so neither <script>
  // order nor a late-loaded lib/ibno-rules.js can freeze a missing dependency
  // in. Returns '' when it genuinely isn't available, which reads through as
  // "no parseable date" rather than throwing.
  function defaultToIsoDate(raw) {
    const rules = (root && root.IbnoRules) ||
      (typeof require === 'function' ? require('./ibno-rules') : null);
    if (!rules || typeof rules.toIsoDate !== 'function') return '';
    return rules.toIsoDate(raw);
  }

  // ── The newest inbound scan in a loaded report ("how current is it?") ────
  //
  // The report is pulled on request and can lag the dock by 20 minutes, so the
  // header shows the newest scan the loaded report holds. A WRONG time is worse
  // than none (it would make a stale report read as current), so every rule
  // here fails toward "show nothing":
  //   - the newest is the MAXIMUM date+time over EVERY row of the raw report,
  //     before any coding, filtering or bad-barcode exclusion, never row order;
  //   - a blank or unparseable row is skipped, never guessed;
  //   - nothing parses -> null.
  // Local wall-clock time throughout. No Date.toISOString, no UTC.
  //
  // The cells come in these shapes (all measured on the real exports):
  //   Full report CSV   INBOUND_DATE '12/16/2026' or '2026-12-16'; IB_SCAN_TIME '6:08 AM'
  //   Post Sort CSV     IB_SCAN_TIME '12/16/2026 8:57 AM' (carries its own date)
  //   Post Sort xlsx    IB_SCAN_TIME already text 'M/D/YYYY H:MM' (24 hour, no AM/PM)
  //                     via lib/post-sort-scans.js
  //   Full report xlsx  raw Excel serials: INBOUND_DATE 46246, IB_SCAN_TIME a day fraction
  // A clock with no AM/PM is read as 24 hour, the same reading lib/ibno-archive.js
  // normalizeScanTime and lib/ibno-missorts.js scanStamp already make.

  const EXCEL_EPOCH_MS_LI = Date.UTC(1899, 11, 30);

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // 'YYYY-MM-DD' for a REAL calendar day, else ''.
  function isoDay(y, m, d) {
    y = Number(y); m = Number(m); d = Number(d);
    if (!(y >= 2000 && y <= 2100) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return '';
    const t = new Date(Date.UTC(y, m - 1, d));
    if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return '';
    return y + '-' + pad2(m) + '-' + pad2(d);
  }

  function dayOfText(s) {
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(s);
    if (m) return isoDay(m[1], m[2], m[3]);
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?!\d)/.exec(s);
    if (m) return isoDay(m[3], m[1], m[2]);
    return '';
  }

  // clock text -> seconds since midnight, or -1. '6:08 AM', '06:08:09', '0:32', '12:05 AM'.
  function clockSeconds(s) {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp])?[Mm]?$/.exec(s);
    if (!m) return -1;
    let h = Number(m[1]);
    const mi = Number(m[2]);
    const sec = m[3] ? Number(m[3]) : 0;
    const mer = m[4] ? m[4].toUpperCase() : '';
    if (mi > 59 || sec > 59) return -1;
    if (mer) {
      if (h < 1 || h > 12) return -1;
      if (mer === 'P' && h < 12) h += 12;
      else if (mer === 'A' && h === 12) h = 0;
    } else if (h > 23) return -1;
    return h * 3600 + mi * 60 + sec;
  }

  // An Excel serial: whole part = day, fraction = time of day. -> {day, secs} (either may be '' / -1).
  function serialParts(s) {
    const n = parseFloat(s);
    if (!(n >= 0) || n >= 80000) return { day: '', secs: -1 };
    const whole = Math.floor(n);
    let secs = Math.round((n - whole) * 86400);
    let w = whole;
    if (secs >= 86400) { secs -= 86400; w += 1; }
    let day = '';
    if (w > 0) {
      const d = new Date(EXCEL_EPOCH_MS_LI + w * 86400000);
      day = isoDay(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
    return { day: day, secs: n - whole > 0 || w === 0 ? secs : -1 };
  }

  // stampOf(inboundDate, scanTime) -> 'YYYY-MM-DDTHH:MM:SS' (local wall clock) or ''.
  function stampOf(inboundDate, scanTime) {
    const dateCell = String(inboundDate == null ? '' : inboundDate).trim();
    const timeCell = String(scanTime == null ? '' : scanTime).trim();
    if (!timeCell) return '';
    let day = '';
    let secs = -1;
    if (/^\d+(\.\d+)?$/.test(timeCell)) {
      const sp = serialParts(timeCell);
      secs = sp.secs;
      day = sp.day;
    } else {
      // A scan time may carry its own date ('12/16/2026 8:57 AM', ISO 'T'); that date wins.
      const m = /^(\S+?)(?:\s+|T)(\d{1,2}:\d{2}.*)$/.exec(timeCell);
      if (m) {
        day = dayOfText(m[1]);
        secs = clockSeconds(m[2].trim());
        if (!day) return '';
      } else {
        secs = clockSeconds(timeCell);
      }
    }
    if (secs < 0) return '';
    if (!day) {
      if (/^\d+(\.\d+)?$/.test(dateCell)) day = serialParts(dateCell).day;
      else day = dayOfText(dateCell);
    }
    if (!day) return '';
    return day + 'T' + pad2(Math.floor(secs / 3600)) + ':' + pad2(Math.floor((secs % 3600) / 60)) + ':' + pad2(secs % 60);
  }

  // Fold one candidate into the running best. Strictly newer wins, so a tie keeps the first.
  function foldNewest(best, stamp, label) {
    if (!stamp) return best;
    if (best && stamp <= best.stamp) return best;
    return { stamp: stamp, label: String(label == null ? '' : label).trim() };
  }

  // newestInboundScan(records) -> { stamp, label } | null. `records` are keyed objects
  // (INBOUND_DATE, IB_SCAN_TIME, PKG_LABEL_XREF), as the Post Sort parser returns.
  function newestInboundScan(records) {
    if (!Array.isArray(records)) return null;
    let best = null;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (!r) continue;
      best = foldNewest(best, stampOf(r.INBOUND_DATE, r.IB_SCAN_TIME), r.PKG_LABEL_XREF);
    }
    return best;
  }

  // The same over a report as parsed rows (header row + data rows, with any SSRS preamble above).
  function newestInboundScanFromRows(rows) {
    if (!Array.isArray(rows)) return null;
    let h = -1;
    let cols = null;
    for (let i = 0; i < rows.length && i < 20; i++) {
      if (!Array.isArray(rows[i])) continue;
      const keys = rows[i].map(function (c) { return String(c == null ? '' : c).trim(); });
      if (keys.indexOf('PKG_LABEL_XREF') !== -1 && keys.indexOf('INBOUND_DATE') !== -1 && keys.indexOf('IB_SCAN_TIME') !== -1) {
        h = i;
        cols = { tr: keys.indexOf('PKG_LABEL_XREF'), d: keys.indexOf('INBOUND_DATE'), t: keys.indexOf('IB_SCAN_TIME') };
        break;
      }
    }
    if (h < 0) return null;
    let best = null;
    for (let i = h + 1; i < rows.length; i++) {
      const r = rows[i];
      if (!Array.isArray(r)) continue;
      best = foldNewest(best, stampOf(r[cols.d], r[cols.t]), r[cols.tr]);
    }
    return best;
  }

  // 'YYYY-MM-DDTHH:MM' in the device's LOCAL clock.
  function localStamp(date) {
    const d = date instanceof Date ? date : new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function clockText(stamp) {
    const h = Number(stamp.slice(11, 13));
    return (h % 12 === 0 ? 12 : h % 12) + ':' + stamp.slice(14, 16) + ' ' + (h < 12 ? 'AM' : 'PM');
  }

  // 'h:mm AM' for today's stamp, 'M/D h:mm AM' for any other day.
  function stampText(stamp, now) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(stamp))) return '';
    const todayDay = localStamp(now || new Date()).slice(0, 10);
    const day = stamp.slice(0, 10);
    const prefix = day === todayDay ? '' : Number(stamp.slice(5, 7)) + '/' + Number(stamp.slice(8, 10)) + ' ';
    return prefix + clockText(stamp);
  }

  // lastInboundDisplay(state, now) -> { text, title } | null.
  // state = { newest: stamp, label: tracking number, loadedAt: stamp or '' }.
  // Facts only: no verdict, no scanner name. A missing loadedAt is left out, never invented.
  function lastInboundDisplay(state, now) {
    if (!state || typeof state.newest !== 'string') return null;
    const newest = stampText(state.newest, now);
    if (!newest) return null;
    let text = 'Last inbound ' + newest;
    const loaded = typeof state.loadedAt === 'string' ? stampText(state.loadedAt, now) : '';
    if (loaded) text += ' \u00B7 loaded ' + loaded;
    const label = typeof state.label === 'string' ? state.label.trim() : '';
    const title = (label ? 'Newest package in this report: ' + label + '. ' : '') +
      'Scans made after this time are not in this report yet.';
    return { text: text, title: title };
  }

  return {
    DAY_MS: DAY_MS,
    newestInboundScan: newestInboundScan,
    newestInboundScanFromRows: newestInboundScanFromRows,
    inboundStamp: stampOf,
    localStamp: localStamp,
    lastInboundDisplay: lastInboundDisplay,
    modeInboundDate: modeInboundDate,
    DEFAULT_RECENCY_WINDOW_DAYS: DEFAULT_RECENCY_WINDOW_DAYS,
    DATE_FIELDS_BY_TYPE: DATE_FIELDS_BY_TYPE,
    parseEventDate: parseEventDate,
    newestEventDate: newestEventDate,
    dataRecency: dataRecency,
    ageInDays: ageInDays,
    thresholds: thresholds,
    nudgeLevel: nudgeLevel,
    freshness: freshness,
    inboundFreshness: inboundFreshness,
  };
});
