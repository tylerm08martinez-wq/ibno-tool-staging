(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./zip-isp-belt'), require('./ibno-rules'), require('./ibno-archive'), require('./van-line-owners'));
  else root.IbnoMissorts = factory(root.ZipIspBeltLib, root.IbnoRules, root.IbnoArchive, root.VanLineOwners);
})(typeof globalThis === 'object' ? globalThis : this, function (routes, rules, archive, owners) {
  'use strict';

  // Missorts (Part 4): packages whose ZIP belongs to one contractor while the
  // inbound work area belongs to another. No second contractor logic lives here:
  // detection is ZipIspBeltLib.buildRoutingContext + routingIssues, the same
  // check the Misloads tab runs. This module only (1) merges the Post Sort and
  // full-report records into one latest row per label, (2) keeps the issues
  // that are real, precision first, and (3) shapes a row for the tab.
  //
  // Precision rules, each one a real false positive avoided:
  //  - flagged areas, `, KY` placeholders, the 42085 glitch and off-sheet ZIPs
  //    never reach a row (routingIssues owns the glitch ZIP, off-sheet ZIPs and
  //    flagged areas; withoutBadBarcodeRecords owns the placeholders);
  //  - a ZIP with 2 or more packages in the same other-contractor area on the
  //    same day is a split ZIP (85382 across ZE 551 and Monarch 459), counted,
  //    not listed: with confirmed owners the lone-stray protection is gone.
  //    The ZIP is judged per ZIP, not only per area: a lone package is held back
  //    too when its ZIP has a split bucket in ANY area that day (85024 has 2 each in
  //    168, 576 and 579, so a lone 85024 in 176 is the same split, 2026-12-16).
  //    The held-back packages are returned as `splitRows` so the page can show
  //    them behind a toggle; they never reach `missorts`;
  //  - a package that already carries a status code, or is delivered, is not
  //    work to hand out. It is counted in `handled`; the coded ones are also
  //    returned as `codedRows` (the "Already coded" list), delivered ones are not.

  function text(v) { return String(v == null ? '' : v).trim(); }
  function get(row, ...keys) { for (const k of keys) { const v = text(row[k]); if (v) return v; } return ''; }

  // scanStamp(time, dayIso) -> 'YYYY-MM-DDTHH:MM:SS' in the report's own clock,
  // or ''. The report prints '12/16/2026 3:31 AM' (or ISO, or a bare clock, in
  // which case `dayIso` supplies the date). Strings of this shape compare in
  // time order, so "newer" is a plain string comparison everywhere.
  function scanStamp(time, dayIso) {
    const raw = text(time);
    if (!raw) return '';
    let date = dayIso || '';
    const prefix = /^(\d{1,4}[/-]\d{1,2}[/-]\d{1,4})[\sT]+/.exec(raw);
    if (prefix) date = rules.toIsoDate(prefix[1]) || date;
    const clock = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp])?[Mm]?\s*$/.exec(raw);
    if (!clock || !date) return '';
    let h = Number(clock[1]);
    const mer = (clock[4] || '').toUpperCase();
    if (mer === 'P' && h < 12) h += 12;
    else if (mer === 'A' && h === 12) h = 0;
    if (h > 23) return '';
    const pad = n => String(n).padStart(2, '0');
    return date + 'T' + pad(h) + ':' + clock[2] + ':' + pad(clock[3] || 0);
  }

  function shortName(contractor) { return owners.shortName(contractor); }

  function zipOf(row) {
    const raw = get(row, 'POSTAL_CODE', 'postal');
    return /^\d{5}/.test(raw) ? raw.slice(0, 5) : '';
  }

  // The sort day a row belongs to, as 'YYYY-MM-DD' ('' when it has none).
  function dayOf(row) { return rules.toIsoDate(text(row && row.INBOUND_DATE)); }

  function vanFields(row) {
    return {
      time: get(row, 'VAN_SCAN_TIME1', 'VAN_SCAN_TIME'),
      name: get(row, 'VAN_SCAN_NAME1', 'VAN_SCAN_NAME'),
      area: get(row, 'VAN_WORK_AREA'),
    };
  }
  function hasVan(row) { const v = vanFields(row); return !!(v.time || v.name || v.area); }

  function compareWhere(a, b) {
    return a.where.localeCompare(b.where, undefined, {numeric: true}) || a.label.localeCompare(b.label);
  }

  function collect(input, options) {
    const opts = options || {};
    const full = Array.isArray(input) ? input : ((input && input.full) || []);
    const post = Array.isArray(input) ? [] : ((input && input.postSort) || []);
    const sourceOf = new Map();
    full.forEach(r => sourceOf.set(r, 'full'));
    post.forEach(r => sourceOf.set(r, 'postSort'));
    const excluded = new Set(opts.excludedLabels || []);
    const all = rules.withoutBadBarcodeRecords(full.concat(post), excluded);
    const context = routes.buildRoutingContext(all, {areaOwners: opts.areaOwners, isFlaggedArea: opts.isFlaggedArea});

    // Latest day per label, every row of that day kept (one per report).
    const groups = new Map();
    for (const row of all) {
      const label = text(row.PKG_LABEL_XREF);
      if (!label) continue;
      const day = rules.toIsoDate(text(row.INBOUND_DATE));
      const g = groups.get(label);
      if (!g || day > g.day) groups.set(label, {day, rows: [row]});
      else if (day === g.day) g.rows.push(row);
    }

    const candidates = [];
    const coded = [];
    const handled = {coded: 0, delivered: 0};
    for (const [label, g] of groups) {
      let inbound = null;
      let van = null;
      for (const row of g.rows) {
        for (const issue of routes.routingIssues(row, context)) {
          if (issue.kind !== 'contractor') continue;
          if (issue.stage === 'Inbound' && !inbound) inbound = issue;
          if (issue.stage === 'Van' && !van) van = issue;
        }
      }
      // A missort is an inbound-stage finding. A van-stage finding with a clean
      // inbound stage is a loading error. Both stages wrong is one missort.
      const issue = inbound || van;
      if (!issue) continue;
      const kind = inbound ? 'missort' : 'loadingError';

      // Best row: latest inbound scan, a full-report row beating Post Sort on a tie.
      const stamped = g.rows.map(row => ({row, stamp: scanStamp(get(row, 'IB_SCAN_TIME'), g.day), full: sourceOf.get(row) === 'full'}));
      stamped.sort((a, b) => (b.stamp > a.stamp ? 1 : b.stamp < a.stamp ? -1 : 0) || (b.full ? 1 : 0) - (a.full ? 1 : 0));
      const best = stamped[0].row;
      const vanRows = g.rows.filter(hasVan);
      const vanRow = vanRows.length ? vanRows.slice().sort((a, b) =>
        scanStamp(vanFields(b).time, g.day) < scanStamp(vanFields(a).time, g.day) ? -1 : 1)[0] : null;
      const status = [...new Set(g.rows.map(r => get(r, 'STATUS_CODES1', 'STATUS_CODES')).filter(Boolean))].join(' · ');
      const delivered = g.rows.some(r => /^delivered$/i.test(get(r, 'DELIVERY_OUTCOME1')));
      if (!status && delivered) { handled.delivered++; continue; }

      const area = text(issue.stage === 'Inbound' ? issue.area : get(best, 'IB_WORK_AREA'));
      const ibArea = get(best, 'IB_WORK_AREA') || area;
      const sid = get(best, 'FULL_SID') || get(g.rows.find(r => get(r, 'FULL_SID')) || {}, 'FULL_SID');
      const sortSid = get(best, 'SORT_SID') || get(g.rows.find(r => get(r, 'SORT_SID')) || {}, 'SORT_SID');
      const where = sid || (ibArea && sortSid ? ibArea + '-' + sortSid : ibArea);
      const v = vanRow ? vanFields(vanRow) : {time: '', name: '', area: ''};
      const zipOwner = issue.expected;
      const areaOwner = issue.actual;
      const row = {
        label, kind, day: g.day,
        source: g.rows.some(r => sourceOf.get(r) === 'full') ? 'full' : 'postSort',
        inBuilding: !vanRow,
        where, area: ibArea, sortSid,
        street: [get(best, 'LABEL_ADDRESS1'), get(best, 'LABEL_ADDRESS2')].filter(Boolean).join(' '),
        city: get(best, 'LABEL_CITY'), state: get(best, 'LABEL_STATE'), zip: zipOf(best),
        zipOwner, areaOwner, vanArea: v.area,
        ibScanTime: get(best, 'IB_SCAN_TIME'), ibScanName: get(best, 'IB_SCAN_NAME'),
        vanTime: v.time, vanScanName: v.name,
        scanBarcode: get(best, 'SCAN_BARCODE'),
        status, basis: issue.basis,
        problem: kind === 'missort'
          ? shortName(zipOwner) + ' ZIP on ' + owners.withArticle(areaOwner) + ' route'
          : 'Loaded on ' + (issue.area || v.area) + ', sorted to ' + ibArea,
      };
      if (kind === 'loadingError') row.vanArea = issue.area || v.area;
      // A package that already carries a status code is not work to hand out, but it
      // is listed on its own ("Already coded") so the code can be read. Never a
      // candidate: it takes no part in split-ZIP buckets or the missort list.
      if (status) {
        handled.coded++;
        coded.push(Object.assign(row, {coded: true, codes: status.split(/\s*(?:\u00b7|\|\|?)\s*/).filter(Boolean)}));
        continue;
      }
      candidates.push(row);
    }

    // Split ZIPs. A bucket is 2 or more packages of one ZIP in one other-contractor
    // area on one day. A ZIP with ANY bucket that day is split everywhere: its lone
    // packages in other areas are held back with it. `knownSplitZips` (zip -> areas,
    // saved from the last full report) lets a Post Sort drop, which cannot see the
    // buckets, hold back the same ZIPs. Held back is counted and shown behind a
    // toggle, never listed.
    const bucket = new Map();
    for (const row of candidates) {
      const key = [row.kind, row.day, row.zip, row.kind === 'missort' ? row.area : row.vanArea].join('|');
      if (!bucket.has(key)) bucket.set(key, []);
      bucket.get(key).push(row);
    }
    const bucketAreas = new Map(); // kind|day|zip -> Set of areas that hold a bucket
    for (const list of bucket.values()) {
      if (list.length < 2) continue;
      const k = [list[0].kind, list[0].day, list[0].zip].join('|');
      if (!bucketAreas.has(k)) bucketAreas.set(k, new Set());
      bucketAreas.get(k).add(list[0].kind === 'missort' ? list[0].area : list[0].vanArea);
    }
    const known = opts.knownSplitZips && typeof opts.knownSplitZips === 'object' ? opts.knownSplitZips : {};
    const sortAreas = list => [...list].sort((a, b) => String(a).localeCompare(String(b), undefined, {numeric: true}));
    const splitZips = [];
    const splitRows = [];
    const missorts = [];
    const loadingErrors = [];
    for (const list of bucket.values()) {
      const first = list[0];
      const ownArea = first.kind === 'missort' ? first.area : first.vanArea;
      const seen = bucketAreas.get([first.kind, first.day, first.zip].join('|'));
      const memory = first.kind === 'missort' && Array.isArray(known[first.zip]) ? known[first.zip].map(String) : null;
      if (list.length >= 2) {
        splitZips.push({zip: first.zip, area: ownArea, count: list.length, kind: first.kind});
      }
      const held = list.length >= 2 || !!seen || !!memory;
      if (!held) { (first.kind === 'missort' ? missorts : loadingErrors).push(first); continue; }
      const also = new Set([...(seen || []), ...(memory || [])]);
      also.delete(String(ownArea));
      for (const row of list) {
        splitRows.push(Object.assign({}, row, {split: true, splitBucket: list.length >= 2, splitAlsoIn: sortAreas(also), splitFrom: !seen && memory ? 'memory' : 'report'}));
      }
    }
    const order = (a, b) => (a.inBuilding === b.inBuilding ? 0 : a.inBuilding ? -1 : 1) || compareWhere(a, b);
    missorts.sort(order);
    loadingErrors.sort(order);
    splitRows.sort(order);
    splitZips.sort((a, b) => a.zip.localeCompare(b.zip) || a.area.localeCompare(b.area, undefined, {numeric: true}));
    coded.sort(order);
    return {missorts, loadingErrors, splitZips, splitRows, codedRows: coded, handled, loadingErrorsAvailable: full.length > 0};
  }

  // ── Split-ZIP memory (Part 4, review round 1) ─────────────────────────────
  // A Post Sort drop has no van scans and not enough of the day to see a split
  // ZIP by itself, so the last FULL report leaves a small note behind: zip ->
  // areas, with its sort day. Only the last full report is kept.
  const SPLIT_KEY = 'ibno_missort_split_zips';
  const SPLIT_VERSION = 1;

  // splitMemory(result, day) -> {v, day, zips:{zip:[area,...]}} from a collect() result.
  function splitMemory(result, day) {
    const zips = {};
    for (const s of (result && result.splitZips) || []) {
      if (s.kind !== 'missort' || !s.zip) continue;
      if (!zips[s.zip]) zips[s.zip] = [];
      if (!zips[s.zip].includes(s.area)) zips[s.zip].push(s.area);
    }
    return {v: SPLIT_VERSION, day: text(day), zips};
  }

  // restoreSplitMemory(raw) -> {state:'none'|'ok'|'unreadable', day, zips}.
  // Unreadable is not none: a bad or newer value is never written over.
  function restoreSplitMemory(raw) {
    const none = {state: 'none', day: '', zips: {}};
    if (raw == null || raw === '') return none;
    let value = raw;
    if (typeof raw === 'string') {
      try { value = JSON.parse(raw); } catch (e) { return Object.assign({}, none, {state: 'unreadable'}); }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return Object.assign({}, none, {state: 'unreadable'});
    if (typeof value.v !== 'number' || value.v > SPLIT_VERSION) return Object.assign({}, none, {state: 'unreadable'});
    if (value.v < SPLIT_VERSION) return none;
    if (!value.zips || typeof value.zips !== 'object' || Array.isArray(value.zips)) return Object.assign({}, none, {state: 'unreadable'});
    const zips = {};
    for (const [zip, areas] of Object.entries(value.zips)) {
      if (/^\d{5}$/.test(zip) && Array.isArray(areas)) zips[zip] = areas.map(String);
    }
    return {state: 'ok', day: text(value.day), zips};
  }

  // shouldSaveSplitMemory(saved, day): the note only rolls forward. An older
  // day's full report never replaces a newer day's note, and an unreadable value
  // is never written over.
  function shouldSaveSplitMemory(saved, day) {
    if (!text(day)) return false;
    if (!saved || saved.state === 'none') return true;
    if (saved.state === 'unreadable') return false;
    return !saved.day || text(day) >= saved.day;
  }

  return {collect, shortName, scanStamp, zipOf, dayOf, SPLIT_KEY, SPLIT_VERSION, splitMemory, restoreSplitMemory, shouldSaveSplitMemory};
});
