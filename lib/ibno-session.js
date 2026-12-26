'use strict';

// IBNO coding session — the DOM-free core behind ibno-coder.html.
//
// Composes the canonical coding rules (lib/ibno-rules.js) and the CSV parser
// (lib/csv.js) into one testable interface. No DOM, no localStorage, no
// network: the page passes in the current Repeat History and owns the side
// effects (persisting history, scheduling sync, rendering). This makes the
// coding pipeline — the records-critical path — reachable from unit tests and
// from a real-data verify, instead of only through the page's DOM.
//
// Dual-loadable with no build step:
// - Browser: window.IbnoSession  (parseCSV + IbnoRules already on root)
// - Node: require('./lib/ibno-session')

(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.IbnoSession = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {

  // Resolve the rules engine + CSV parser from the browser globals, falling
  // back to require() under Node. Kept lazy so neither loader order nor a
  // missing global breaks module evaluation — only a real call fails, loudly.
  function deps() {
    const parseCSV = (root && root.parseCSV) ||
      (typeof require === 'function' ? require('./csv').parseCSV : null);
    const columnGetter = (root && root.columnGetter) ||
      (typeof require === 'function' ? require('./csv').columnGetter : null);
    const IbnoRules = (root && root.IbnoRules) ||
      (typeof require === 'function' ? require('./ibno-rules') : null);
    if (typeof parseCSV !== 'function' || typeof columnGetter !== 'function' || !IbnoRules) {
      throw new Error('IbnoSession dependencies unavailable (need parseCSV + columnGetter + IbnoRules)');
    }
    return { parseCSV: parseCSV, columnGetter: columnGetter, IbnoRules: IbnoRules };
  }

  // applyFile(csvText, { history, today }) -> snapshot
  //   { rows, auto, manual, dayType, recurring, updatedHistory }
  //
  // Parses the CSV once and runs BOTH the coding rules (processRows) and the
  // recurring-IBNO detection (detectRecurring) off the same rows — mirroring
  // what the page does on file load. `rows` is returned so the caller can
  // re-run rules without re-reading the file; `updatedHistory` is the map the
  // caller should persist. Pure: no side effects, safe to call in tests.
  function applyFile(csvText, opts) {
    const d = deps();
    return applyRows(d.parseCSV(csvText == null ? '' : csvText), opts);
  }

  // A second observation on the same inbound day can carry a van or delivery
  // scan and therefore drop out of the coding rules. Keep its report evidence
  // with the corresponding package so review and entry actions see it after refresh.
  function classifyWithScanEvidence(rows, d) {
    const station = root.StationStore || (typeof require === 'function' && require('./station-store'));
    const activity = root.IbnoScanActivity || (typeof require === 'function' && require('./ibno-scan-activity'));
    const key = (label, day) => JSON.stringify([String(label || '').trim(), day]);
    const skipped = new Map();
    const result = d.IbnoRules.processRows(rows, (fields, dayType) => {
      const item = d.IbnoRules.scannedReadyRow(fields, dayType, station.isDeliveredScan);
      if (item) skipped.set(key(item.label, item.inboundDate), item);
    });
    // Two report rows for one package on one closed truck are one package to key.
    const trucked = new Set();
    result.auto = result.auto.filter(item => {
      if (!item.closureRoute || !String(item.vanWork || '').trim()) return true;
      const id = key(item.label, item.inboundDate);
      return !trucked.has(id) && !!trucked.add(id);
    });
    for (const list of [result.auto, result.manual]) {
      for (const item of list) skipped.delete(key(item.label, item.inboundDate));
    }
    result.scannedAuto = [...skipped.values()];
    if (!result.auto.length && !result.scannedAuto.length && !result.manual.length) return result;
    const start = d.IbnoRules.findHeaderIndex(rows);
    const get = d.columnGetter(rows[start]);
    const headers = new Set(rows[start].map(h => String(h).trim().toUpperCase()));
    const coverage = {
      van: ['VAN_WORK_AREA', 'VAN_SCAN_ID', 'VAN_SCAN_BARCODE', 'VAN_SCAN_TIME1', 'VAN_SCAN_NAME1'].some(h => headers.has(h)),
      delivery: headers.has('DELIVERY_OUTCOME1') || headers.has('STATUS_CODES1'),
    };
    const candidates = new Map();
    for (const item of result.auto.concat(result.scannedAuto, result.manual)) {
      if (item.code) item.scanCoverage = coverage;
      const id = key(item.label, item.inboundDate);
      if (!candidates.has(id)) candidates.set(id, {items: [], evidence: null, count: 0});
      candidates.get(id).items.push(item);
    }
    for (let index = start + 1; index < rows.length; index++) {
      const row = rows[index];
      const label = get(row, 'PKG_LABEL_XREF');
      if (!label) continue;
      const rawDay = get(row, 'INBOUND_DATE');
      const match = candidates.get(key(label, d.IbnoRules.toIsoDate(rawDay) || rawDay));
      if (!match) continue;
      const evidence = activity.evidence(d.IbnoRules.readFields(row, get));
      match.evidence = match.count ? activity.combineEvidence(match.evidence, evidence) : evidence;
      match.count++;
    }
    for (const match of candidates.values()) {
      if (match.count > 1 || match.evidence?.van || match.evidence?.delivery) {
        for (const item of match.items) item.reportScanEvidence = match.evidence;
      }
    }
    return result;
  }

  // applyRows(rows, opts) — the parse-free core of applyFile. Accepts rows
  // already in parseCSV shape, so a caller that read an .xlsx/.xls through
  // SpreadsheetLib.readSpreadsheet can feed them straight in (#321) without
  // round-tripping through CSV text. applyFile is just parseCSV + this.
  function applyRows(rows, opts) {
    opts = opts || {};
    const d = deps();
    rows = d.IbnoRules.withoutBadBarcodeRows(Array.isArray(rows) ? rows : [], opts.excludedLabels);
    const results = classifyWithScanEvidence(rows, d);
    const today = opts.today || new Date();
    const rec = d.IbnoRules.detectRecurring(rows, opts.history || {}, today);
    return {
      rows: rows,
      auto: results.auto,
      scannedAuto: results.scannedAuto,
      manual: results.manual,
      dayType: results.dayType,
      recurring: rec.recurringMap,
      updatedHistory: rec.updatedHistory,
    };
  }

  // rerun(rows) -> { auto, manual, dayType }
  //
  // Re-run the coding rules on already-parsed rows (the "Re-run Rules" action).
  // Deliberately does NOT re-run recurring detection or touch history: those
  // were settled on file load, and a re-run only re-applies the (possibly
  // edited) flagged-work-area settings to the same rows.
  function rerun(rows) {
    const d = deps();
    return classifyWithScanEvidence(d.IbnoRules.withoutBadBarcodeRows(Array.isArray(rows) ? rows : []), d);
  }

  // ── Session model: the in-progress coding session, persisted by the page ────
  // The page holds five models (auto / manual / resolved / dayType / recurring)
  // and mirrors them to storage on each mutation, so a reload mid-shift restores
  // the work (#157). These helpers own the persisted SHAPE and the resolve/undo
  // transitions so they are testable off-DOM; the page keeps the rendering and
  // the storage I/O. No DOM, no storage, no network here.

  // snapshot(state) -> the plain serializable session object to persist.
  function snapshot(state) {
    state = state || {};
    return {
      auto: Array.isArray(state.auto) ? state.auto : [],
      ...(state.misloadEvidence?.length ? {misloadEvidence:state.misloadEvidence} : {}),
      ...(state.partialScans ? {partialScans: true} : {}),
      ...(state.scannedAuto?.length ? {scannedAuto: state.scannedAuto} : {}),
      manual: Array.isArray(state.manual) ? state.manual : [],
      resolved: Array.isArray(state.resolved) ? state.resolved : [],
      dayType: state.dayType || 'weekday',
      recurring: state.recurring || {},
    };
  }

  // restore(stored) -> a usable session object, or null when the stored value
  // is the wrong shape or carries nothing worth restoring (all three lists
  // empty). The page treats null as "no session to restore".
  function restore(stored, excluded = new Set()) {
    if (!stored || typeof stored !== 'object') return null;
    if (!Array.isArray(stored.auto) || !Array.isArray(stored.manual) || !Array.isArray(stored.resolved)) return null;
    const {IbnoRules} = deps();
    const rows = key => Array.isArray(stored[key]) ? stored[key] : [];
    const recurring = stored.recurring || {};
    const recurringRows = Object.entries(recurring).map(([label, item]) => Object.assign({}, item, {label}));
    const all = ['auto','scannedAuto','manual','resolved','misloadEvidence'].flatMap(rows).concat(recurringRows);
    // A saved code or glitch hold may carry only a label while a sibling
    // observation has the destination address. Exclude both on restore.
    const allowed = new Set(IbnoRules.withoutBadBarcodeRecords(all, excluded));
    const keep = key => rows(key).filter(row => row && allowed.has(row));
    const auto = keep('auto');
    const manual = keep('manual');
    const resolved = keep('resolved');
    const scannedAuto = keep('scannedAuto');
    const misloadEvidence = keep('misloadEvidence');
    if (!auto.length && !manual.length && !resolved.length && !scannedAuto.length && !misloadEvidence.length) return null;
    return {
      auto, manual, resolved,
      ...(misloadEvidence.length ? {misloadEvidence} : {}),
      ...(stored.partialScans ? {partialScans:true} : {}),
      ...(scannedAuto.length ? {scannedAuto} : {}),
      dayType: stored.dayType || 'weekday',
      recurring: Object.fromEntries(Object.entries(recurring).filter(([label]) => !excluded.has(label))),
    };
  }

  // resolve(manual, resolved, item) -> { manual, resolved }
  // Drop the manual-review row matching item.label and add `item` to resolved.
  // The caller passes the RESOLVED item (a copy of the manual row carrying the
  // chosen QA code / skipped flag), so that — not the bare manual row — is what
  // lands in resolved. Pure: returns fresh arrays, inputs untouched.
  //
  // A MISLOAD-MARKED RECORD (#1079, `misload: true`) IS A CODE ON A REPORT ROW, NOT
  // A MOVE OUT OF THE WORKING LIST. The Misloads tab is derived from the report
  // rows (manual rows and Post Sort rows) and draws its done state from the
  // record, so the manual row has to stay where the report put it. Removing it
  // here made a coded main-report misload vanish from the tab, lost the package
  // on Undo, and left it nowhere after a refresh (#1043: the tab is rebuilt purely
  // from the report). Undo of such a record only removes the record.
  function resolve(manual, resolved, item) {
    const label = item && item.label;
    const m = Array.isArray(manual) ? manual.slice() : [];
    const r = Array.isArray(resolved) ? resolved.slice() : [];
    const idx = m.findIndex(function (it) { return it && it.label === label; });
    if (idx !== -1 && !(item && item.misload === true)) m.splice(idx, 1);
    r.push(item);
    return { manual: m, resolved: r };
  }

  // undo(manual, resolved, label) -> { manual, resolved }
  // Move the resolved item with this label back into the manual list. Pure.
  function undo(manual, resolved, label) {
    const m = Array.isArray(manual) ? manual.slice() : [];
    const r = Array.isArray(resolved) ? resolved.slice() : [];
    const idx = r.findIndex(function (it) { return it && it.label === label; });
    if (idx !== -1) m.push(r.splice(idx, 1)[0]);
    return { manual: m, resolved: r };
  }

  // ── Codes from an earlier sort day (PR 1188 review round 1) ─────────────
  // A desk code carries the sort day it was applied on (_codedDay, stamped by the page's
  // resolveItem). A record from an EARLIER day than the report on screen is a straggler the
  // fresh report never confirmed: the page tags it "from M/D" and offers to clear it.
  //
  // codedBeforeDay(resolved, day) -> the records whose _codedDay is a real ISO day before `day`.
  // A record with no stamp (older sessions) is never earlier. No `day` -> [].
  function codedBeforeDay(resolved, day) {
    const d = typeof day === 'string' ? day : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return [];
    return (Array.isArray(resolved) ? resolved : []).filter(function (r) {
      return !!r && typeof r._codedDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r._codedDay) && r._codedDay < d;
    });
  }

  // restoreCleared(resolved, cleared, positions) -> resolved plus the cleared records put back,
  // skipping any whose package has a record again (coded since the clear): one package never
  // carries two desk records. `positions` (optional, parallel to `cleared`, the index each record
  // had before the clear, ascending) puts each back at that index, so Copy Coded, the TSV and the
  // saved session read byte for byte as they did before the clear (PR 1188 review round 2);
  // without it they go on the end, in order.
  function restoreCleared(resolved, cleared, positions) {
    const out = Array.isArray(resolved) ? resolved.slice() : [];
    const have = new Set(out.map(function (r) { return r && r.label; }));
    (Array.isArray(cleared) ? cleared : []).forEach(function (r, i) {
      if (!r || !r.label || have.has(r.label)) return;
      const at = Array.isArray(positions) && Number.isInteger(positions[i]) ? Math.min(Math.max(positions[i], 0), out.length) : out.length;
      out.splice(at, 0, r);
      have.add(r.label);
    });
    return out;
  }

  // ── Early-sort merge (#459) ──────────────────────────────────────────────
  // When the sort starts early (e.g. Monday 1:30 AM), packages scanned in that
  // window land on YESTERDAY'S "Inbound and Van Scans" report (its Sort Date
  // preamble is the prior day), but those rows carry TODAY'S date in the
  // per-row INBOUND_DATE column. The coder loads one file per session (a
  // re-drop replaces), so those rows are silently missed. mergeEarlySort is an
  // additive, opt-in merge: pull just the today-dated rows out of yesterday's
  // freshly-loaded report and append them to the already-loaded (primary)
  // report's rows.

  // sliceReport(rows, IbnoRules) -> { header, data } with any SSRS preamble
  // stripped (IbnoRules.findHeaderIndex), or null when the file has no
  // recognizable Inbound and Van Scans header (PKG_LABEL_XREF + INBOUND_DATE)
  // or no data rows below it — the 'unreadable' case.
  function sliceReport(rows, IbnoRules) {
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const start = IbnoRules.findHeaderIndex(rows);
    const sliced = rows.slice(start);
    if (sliced.length < 2) return null;
    const header = sliced[0];
    if (!Array.isArray(header)) return null;
    const cells = header.map(function (c) { return String(c == null ? '' : c).trim().toUpperCase(); });
    if (cells.indexOf('PKG_LABEL_XREF') === -1 || cells.indexOf('INBOUND_DATE') === -1) return null;
    return { header: header, data: sliced.slice(1) };
  }

  // modeInboundDate(data, get, IbnoRules) -> the MOST COMMON normalized
  // INBOUND_DATE across a report's data rows (ties broken by first
  // occurrence).
  //
  // DELEGATES to ReportFreshness.modeInboundDate (issue #464) — the one reader
  // both tools' SESSION layers use. (lib/sort-day.js keeps a separate, and
  // deliberately different, INBOUND_DATE reader; see its header.)
  // The Address Catcher's AddressCatcherSession.inboundSortDate
  // computed the same mode with different blank-tracking semantics and the two
  // could disagree on the same file; there is now a single implementation, and
  // it SKIPS rows with a blank PKG_LABEL_XREF (a row with no tracking id is not
  // a package). See lib/report-freshness.js for the measurement that settled
  // that. This thin wrapper stays because mergeEarlySort calls it twice with
  // its own already-sliced data and header getters.
  function modeInboundDate(data, get, IbnoRules) {
    return reportFreshness().modeInboundDate(data, get, {
      toIsoDate: function (raw) { return IbnoRules.toIsoDate(raw); },
    });
  }

  // Resolved LAZILY per call, like deps() above: no <script src> order in
  // ibno-coder.html can leave a load-time capture undefined, and a genuinely
  // missing lib/report-freshness.js fails loudly and by name.
  function reportFreshness() {
    const RF = (root && root.ReportFreshness) ||
      (typeof require === 'function' ? require('./report-freshness') : null);
    if (!RF || typeof RF.modeInboundDate !== 'function') {
      throw new Error('IbnoSession dependency unavailable (need ReportFreshness for the report sort date — is lib/report-freshness.js loaded?)');
    }
    return RF;
  }

  // mergeEarlySort(primaryRows, secondaryRows) -> {
  //   status: 'merged' | 'no-early-rows' | 'all-duplicates' | 'same-report' | 'no-dates' | 'unreadable',
  //   rows, added, duplicates, sortDate, secondarySortDate, header
  // }
  // Pure — never mutates either input; `rows`/`header` are present only on 'merged'.
  function mergeEarlySort(primaryRows, secondaryRows, excludedLabels = new Set()) {
    const d = deps();
    // Read both inputs before filtering the primary: the secondary may hold
    // the destination for a primary scan with a blank address.
    secondaryRows = d.IbnoRules.withoutBadBarcodeRows(secondaryRows, excludedLabels);
    primaryRows = d.IbnoRules.withoutBadBarcodeRows(primaryRows, excludedLabels);
    if (excludedLabels.size) secondaryRows = d.IbnoRules.withoutBadBarcodeRows(secondaryRows, excludedLabels);
    const primary = sliceReport(primaryRows, d.IbnoRules);
    const secondary = sliceReport(secondaryRows, d.IbnoRules);
    if (!primary || !secondary) return { status: 'unreadable' };

    const getPrimary = d.columnGetter(primary.header);
    const getSecondary = d.columnGetter(secondary.header);

    const sortDate = modeInboundDate(primary.data, getPrimary, d.IbnoRules);
    const secondarySortDate = modeInboundDate(secondary.data, getSecondary, d.IbnoRules);
    // Both files have a real header + data rows (sliceReport already confirmed
    // that), so a '' mode here means no row's INBOUND_DATE parsed at all — a
    // true binary .xlsx export carries it as an Excel serial number, which
    // toIsoDate can't normalize. Distinct from 'unreadable' (no report shape
    // at all): the file IS a report, we just can't read its dates (#459
    // review F4).
    if (!sortDate || !secondarySortDate) return { status: 'no-dates' };

    // Same-report test (#459 review F3): comparing the two files' MODE dates
    // is wrong on a fresh pull of yesterday's report — on a low-volume day
    // (Sunday/holiday) the today-dated early-sort rows can tie or outnumber
    // yesterday's own bulk rows, making secondarySortDate === sortDate even
    // though this is exactly the file the merge exists for. Instead: the
    // secondary IS the same report only when EVERY dated row in it matches
    // the primary's sortDate (no other date appears anywhere in it).
    // Otherwise proceed to dedup below — the PKG_LABEL_XREF+IB_SCAN_TIME
    // dedup key already makes any duplicated rows harmless.
    const candidates = secondary.data.filter(function (row) {
      return d.IbnoRules.toIsoDate(getSecondary(row, 'INBOUND_DATE')) === sortDate;
    });
    if (candidates.length === 0) {
      return { status: 'no-early-rows', sortDate: sortDate, secondarySortDate: secondarySortDate };
    }
    let otherDated = 0;
    secondary.data.forEach(function (row) {
      const iso = d.IbnoRules.toIsoDate(getSecondary(row, 'INBOUND_DATE'));
      if (iso && iso !== sortDate) otherDated++;
    });
    if (otherDated === 0) {
      return { status: 'same-report', sortDate: sortDate, secondarySortDate: secondarySortDate };
    }

    // Dedup against the primary's already-loaded rows so re-ingesting the same
    // early-sort package twice cannot double-count it.
    const seen = new Set();
    primary.data.forEach(function (row) {
      seen.add(getPrimary(row, 'PKG_LABEL_XREF') + '|' + getPrimary(row, 'IB_SCAN_TIME'));
    });
    const survivors = candidates.filter(function (row) {
      return !seen.has(getSecondary(row, 'PKG_LABEL_XREF') + '|' + getSecondary(row, 'IB_SCAN_TIME'));
    });
    const duplicates = candidates.length - survivors.length;

    if (survivors.length === 0) {
      return {
        status: 'all-duplicates',
        sortDate: sortDate,
        secondarySortDate: secondarySortDate,
        duplicates: duplicates,
        added: 0,
      };
    }

    // Remap survivors onto the PRIMARY header's column order by NAME — two
    // SSRS pulls of the same report type can drift in column order, so a
    // position-based concat would misalign cells.
    const remapped = survivors.map(function (row) {
      return primary.header.map(function (name) { return getSecondary(row, name); });
    });

    return {
      status: 'merged',
      rows: primaryRows.concat(remapped),
      header: primary.header,
      added: remapped.length,
      duplicates: duplicates,
      sortDate: sortDate,
      secondarySortDate: secondarySortDate,
    };
  }

  // reportSortDate(rows) -> a single report's sort date (the MODE of
  // normalized INBOUND_DATE across its data rows), or '' when unreadable.
  // Shared with mergeEarlySort so the page's "loaded a report dated
  // yesterday" soft note (#459) uses the SAME mode-based read mergeEarlySort
  // relies on, not a naive first-row read — first-row is exactly what's
  // unreliable on the report this note exists to flag.
  function reportSortDate(rows) {
    const d = deps();
    const sliced = sliceReport(rows, d.IbnoRules);
    if (!sliced) return '';
    return modeInboundDate(sliced.data, d.columnGetter(sliced.header), d.IbnoRules);
  }

  function destinationExclusions(storage, today = new Date(), onChange) {
    const key = 'ibno_bad_barcode_address_labels';
    const day = today.toISOString().slice(0, 10);
    const cutoff = new Date(today.getTime() - 30 * 86400000).toISOString().slice(0, 10);
    const saved = storage.get(key, {});
    const dates = Object.fromEntries(Object.entries(saved || {}).filter(([, value]) =>
      typeof value === 'string' && value >= cutoff && value <= day));
    let queued = false;
    class KnownLabels extends Set {
      add(label) {
        super.add(label);
        if (dates[label] === day) return this;
        dates[label] = day;
        if (!queued) {
          queued = true;
          queueMicrotask(() => {
            queued = false;
            storage.set(key, dates);
            if (onChange) onChange();
          });
        }
        return this;
      }
    }
    const labels = new KnownLabels();
    for (const label of Object.keys(dates)) Set.prototype.add.call(labels, label);
    return labels;
  }

  return {
    destinationExclusions,
    applyFile: applyFile,
    applyRows: applyRows,
    rerun: rerun,
    snapshot: snapshot,
    restore: restore,
    resolve: resolve,
    undo: undo,
    codedBeforeDay: codedBeforeDay,
    restoreCleared: restoreCleared,
    mergeEarlySort: mergeEarlySort,
    reportSortDate: reportSortDate,
  };
});
