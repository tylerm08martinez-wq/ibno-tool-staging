(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./ibno-missorts'));
  else root.MissortTracker = factory(root.IbnoMissorts);
})(typeof globalThis === 'object' ? globalThis : this, function (missorts) {
  'use strict';

  // The Sent tracker (Part 4). Copying a Teams grid marks each row Sent; on every
  // later report drop each sent package shows its newest evidence and a state.
  // Only SENT packages are stored (ibno-localstorage-quota); everything else is
  // recomputed from the loaded report. One versioned value per sort day.
  //
  // Times: `sentAt` is a local wall-clock stamp ('YYYY-MM-DDTHH:MM:SS', see
  // IbnoMissorts.scanStamp), the same clock the report prints its scan times in,
  // so "newer" is a string comparison. ASSUMPTION: the device clock and the report
  // clock are both station time (Phoenix, no daylight saving).
  //
  // States:
  //   waiting  nothing newer than the send
  //   moved    a newer inbound or van scan that does not fix it (or whose owner is unknown)
  //   left     Post Sort drop only: the package is no longer on Post Sort. Counted as
  //            moved. Never done, never "not in this report".
  //   done     any status code on the report, a code entered on this desk, or a fixing
  //            scan; a coded row carries its code(s) in `codes` and reads 'Coded N'
  //   absent   full-report drop only: the package is not in the report. Never done.

  const KEY = 'ibno_missort_sent';
  const VERSION = 1;

  // ANY status code on the report counts as Done (Tyler, 2026-12-16: "i want to be
  // able to see any code, it might be a 33 if its a bad address or a 300 if its an
  // address correction"). The row shows which code it was, so he can judge it.
  // The report prints several codes in one cell, e.g. '86||300||65'.
  function codesOf(rows) {
    const out = [];
    for (const r of rows) {
      for (const part of get(r, 'STATUS_CODES1', 'STATUS_CODES').split('||')) {
        const code = text(part);
        if (code && !out.includes(code)) out.push(code);
      }
    }
    return out;
  }

  function text(v) { return String(v == null ? '' : v).trim(); }
  function get(row, ...keys) { for (const k of keys) { const v = text(row[k]); if (v) return v; } return ''; }

  function emptyStore(day) { return {v: VERSION, day: text(day), sent: {}}; }

  // restore(raw, day) -> store. A later day, a missing value or an older version
  // is an empty store for `day` (the sort day rolled forward). A value saved for a
  // LATER day than `day` (an older report was loaded) is also an empty store, but
  // flagged `newer`: markSent refuses it, so the current day's Sent list is never
  // overwritten. The store only rolls forward. A value that cannot be parsed
  // or comes from a NEWER version is UNREADABLE: the store is empty and flagged, and
  // markSent refuses it, so the page never overwrites what it could not read.
  function restore(raw, day) {
    const empty = emptyStore(day);
    if (raw == null || raw === '') return empty;
    let value = raw;
    if (typeof raw === 'string') {
      try { value = JSON.parse(raw); } catch (e) { return Object.assign(empty, {unreadable: true}); }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return Object.assign(empty, {unreadable: true});
    if (typeof value.v !== 'number' || value.v > VERSION) return Object.assign(empty, {unreadable: true});
    if (value.v < VERSION) return empty;
    if (text(value.day) !== text(day)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(text(value.day)) && /^\d{4}-\d{2}-\d{2}$/.test(text(day)) && text(value.day) > text(day)) {
        return Object.assign(empty, {newer: text(value.day)});
      }
      return empty;
    }
    if (!value.sent || typeof value.sent !== 'object' || Array.isArray(value.sent)) return Object.assign(empty, {unreadable: true});
    const sent = {};
    for (const [label, entry] of Object.entries(value.sent)) {
      if (entry && typeof entry === 'object' && text(entry.sentAt)) sent[label] = entry;
    }
    return {v: VERSION, day: text(day), sent};
  }

  // markSent(store, rows, sentAt) -> new store. A package already sent keeps its
  // first sentAt: copying the same row twice neither resets it nor duplicates it.
  function markSent(store, rows, sentAt) {
    if (!store || store.unreadable || store.newer) return store;
    const sent = Object.assign({}, store.sent);
    for (const row of rows || []) {
      const label = text(row && row.label);
      if (!label || sent[label]) continue;
      sent[label] = {
        sentAt: text(sentAt), kind: row.kind === 'loadingError' ? 'loadingError' : 'missort',
        where: text(row.where), area: text(row.area), vanArea: text(row.vanArea),
        zipOwner: text(row.zipOwner), areaOwner: text(row.areaOwner),
        street: text(row.street), city: text(row.city), zip: text(row.zip), problem: text(row.problem),
      };
    }
    return {v: VERSION, day: store.day, sent};
  }

  function clock(stamp) {
    const m = /T(\d{2}):(\d{2})/.exec(stamp);
    if (!m) return '';
    const h = Number(m[1]);
    return (h % 12 || 12) + ':' + m[2] + ' ' + (h < 12 ? 'AM' : 'PM');
  }

  function rowsFor(records, label) {
    const rows = (records || []).filter(r => text(r.PKG_LABEL_XREF) === label);
    return rows;
  }

  function naturalOne(label, entry, rows, opts) {
    const coded = opts.codedLabels && opts.codedLabels.has(label);
    if (coded) return {label, state: 'done', evidence: 'Coded on this desk', via: 'desk'};
    if (!rows.length) {
      return opts.reportKind === 'postSort'
        ? {label, state: 'left', evidence: 'Left Post Sort'}
        : {label, state: 'absent', evidence: 'Not in this report'};
    }
    const codes = codesOf(rows);
    const codedText = codes.length ? 'Coded ' + codes.join(' · ') : '';
    if (codes.length) return {label, state: 'done', evidence: codedText, via: 'code'};

    // A row's clock belongs to the row's own INBOUND_DATE, never to the day the
    // package was sent: sent at 12:15 AM on 12/17 for the 12/16 sort, a 11:50 PM
    // scan on 12/16 is OLDER than the send.
    let inbound = null;
    let van = null;
    for (const r of rows) {
      const day = missorts.dayOf(r) || opts.day || '';
      const ibStamp = missorts.scanStamp(get(r, 'IB_SCAN_TIME'), day);
      const area = get(r, 'IB_WORK_AREA');
      if (ibStamp && (!inbound || ibStamp > inbound.stamp)) inbound = {stamp: ibStamp, area, name: get(r, 'IB_SCAN_NAME')};
      const vanTime = get(r, 'VAN_SCAN_TIME1', 'VAN_SCAN_TIME');
      const vanStamp = missorts.scanStamp(vanTime, day);
      if (vanStamp && (!van || vanStamp > van.stamp)) van = {stamp: vanStamp, area: get(r, 'VAN_WORK_AREA'), name: get(r, 'VAN_SCAN_NAME1', 'VAN_SCAN_NAME')};
    }
    const owns = area => {
      const owner = opts.ownerOf ? opts.ownerOf(area) : null;
      return !!owner && owner === entry.zipOwner;
    };
    const newerInbound = inbound && inbound.stamp > entry.sentAt ? inbound : null;
    const newerVan = van && van.stamp > entry.sentAt ? van : null;
    // A scan into the right contractor's area fixes a missort. A loading error is
    // fixed only by a van scan into the right contractor's area.
    if (entry.kind === 'loadingError') {
      if (newerVan && owns(newerVan.area)) return {label, state: 'done', evidence: scanText(newerVan, 'loaded it on'), via: 'scan', stamp: newerVan.stamp};
    } else {
      if (newerInbound && owns(newerInbound.area)) return {label, state: 'done', evidence: scanText(newerInbound, 'scanned it to'), via: 'scan', stamp: newerInbound.stamp};
      // The report can land after the send clock: an inbound area that differs from
      // the sent one and belongs to the ZIP's contractor is a fix whatever the time.
      if (inbound && inbound.area && inbound.area !== entry.area && owns(inbound.area)) {
        return {label, state: 'done', evidence: scanText(inbound, 'scanned it to'), via: 'scan', stamp: inbound.stamp};
      }
    }
    const latest = [newerInbound && Object.assign({kind: 'scanned it to'}, newerInbound), newerVan && Object.assign({kind: 'loaded it on'}, newerVan)]
      .filter(Boolean).sort((a, b) => (a.stamp < b.stamp ? 1 : -1))[0];
    if (latest) return {label, state: 'moved', evidence: scanText(latest, latest.kind)};
    return {label, state: 'waiting', evidence: 'Nothing new since it was sent'};
  }

  // Tyler's say-so (2026-12-16): "it could be 33 to 300, it doesn't mean it's
  // officially done. But most likely is." The report decides Done by default; a
  // Sent row can carry an `override` Tyler set by hand:
  //   {state:'done', at}                         Mark done. Sticks until he reopens it.
  //   {state:'open', at, codes:[...], desk:bool} Reopen. Remembers the evidence it was
  //        reopened against (the status codes, whether it was coded on this desk).
  // A Reopen holds against the SAME evidence, so re-dropping a report with the same
  // code or scan keeps it open. Only NEWER evidence can mark it Done again: a code the
  // reopen did not know, a desk code that was not there, or a fixing scan later than
  // the reopen.
  function newerEvidence(natural, ov) {
    if ((natural.codes || []).some(c => !(ov.codes || []).includes(c))) return true;
    if (natural.desk && !ov.desk) return true;
    return natural.via === 'scan' && !!natural.stamp && natural.stamp > ov.at;
  }

  function reasonStill(natural) {
    if (natural.codes && natural.codes.length) return 'Still coded ' + natural.codes.join(' · ') + '.';
    if (natural.desk) return 'Still coded on this desk.';
    return 'Same scan as before.';
  }

  function evaluateOne(label, entry, rows, opts) {
    const natural = naturalOne(label, entry, rows, opts);
    const codes = codesOf(rows);
    if (codes.length) natural.codes = codes;
    natural.desk = !!(opts.codedLabels && opts.codedLabels.has(label));
    const ov = entry.override;
    if (!ov || (ov.state !== 'done' && ov.state !== 'open')) return natural;
    if (ov.state === 'done') {
      return Object.assign({}, natural, {state: 'done', evidence: 'Marked done ' + clock(ov.at), manual: true});
    }
    if (natural.state !== 'done' || newerEvidence(natural, ov)) return natural;
    return Object.assign({}, natural, {state: 'reopened', evidence: 'Reopened ' + clock(ov.at) + '. ' + reasonStill(natural), manual: true});
  }

  // setOverride(store, label, state, at, shown) -> new store. `shown` is the result the row
  // had on screen (its codes, via and desk say what evidence a Reopen is held against).
  // Pressing the opposite button is the undo. An unreadable or newer-day store is never written.
  function setOverride(store, label, state, at, shown) {
    if (!store || store.unreadable || store.newer) return store;
    const entry = store.sent && store.sent[label];
    if (!entry || (state !== 'open' && state !== 'done')) return store;
    const override = state === 'done'
      ? {state, at: text(at)}
      : {state, at: text(at), codes: ((shown && shown.codes) || []).slice(), desk: !!(shown && shown.desk)};
    const sent = Object.assign({}, store.sent, {[label]: Object.assign({}, entry, {override})});
    return {v: VERSION, day: store.day, sent};
  }

  function scanText(scan, verb) {
    return [scan.name || 'Someone', verb, scan.area || 'a new area', 'at ' + clock(scan.stamp)].join(' ');
  }

  // evaluate(store, records, opts) -> [{label, state, evidence}] in send order.
  // opts: ownerOf(area) -> contractor | null, codedLabels:Set, reportKind:'full'|'postSort'.
  function evaluate(store, records, options) {
    const opts = options || {};
    const entries = Object.entries((store && store.sent) || {}).sort((a, b) => (a[1].sentAt < b[1].sentAt ? -1 : a[1].sentAt > b[1].sentAt ? 1 : a[0].localeCompare(b[0])));
    const byLabel = new Map();
    for (const r of records || []) {
      const l = text(r.PKG_LABEL_XREF);
      if (!l) continue;
      if (!byLabel.has(l)) byLabel.set(l, []);
      byLabel.get(l).push(r);
    }
    const withDay = Object.assign({day: text(store && store.day)}, opts);
    return entries.map(([label, entry]) => evaluateOne(label, entry, byLabel.get(label) || [], withDay));
  }

  function counts(results) {
    const list = results || [];
    return {sent: list.length, done: list.filter(r => r.state === 'done').length};
  }

  return {KEY, VERSION, setOverride, restore, markSent, evaluate, counts, emptyStore};
});
