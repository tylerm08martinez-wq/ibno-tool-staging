'use strict';
// CodeLedger (#1193, ADR 0027): the life of a hand-applied code in the IBNO Coder.
//
//   pending  -> copied  -> entered -> gone
//   (applied)  (Copy Coded) (Tyler keyed it in OPS2)
//
// A record is one item of resolvedItems that carries a code. This module owns every
// transition and every judgment ("is it confirmed?", "does it end?"), and the ONE stored
// shape; the page only wires clicks and report loads to it. Pure: no DOM, no storage, no clock
// (callers pass `now`).
//
// Stored shape (version 1), one value for both report paths:
//   { v: 1, records: [ <item>, ... ] }
// where a record is the item the Manually Resolved table already shows, plus one small field
//   _life: { state?: 'copied'|'entered', codedAt?: ms, copiedAt?: ms, enteredAt?: ms, enteredDay?: iso,
//            base?: { n, at: [stamp] } }
// A record with no _life, or an empty one, is pending (a session saved before this loads so).
//
// THE TRAP (issue 1193): a package can already carry the same code from earlier (`79||14`),
// so seeing "33" on the report is not proof THIS 33 arrived. Every status on the full report is
// dated in STATUS_DESC1 ("... @ 12/16 03:49"). `base` is what the package already showed for
// that code when the code was applied. A record is confirmed only by an occurrence that was not
// there then. Where the two cannot be told apart, the record is KEPT.
//
// A `base` can be trusted only when it was read off the FULL report and every occurrence in it
// was dated. Anything else (coded after a refresh, on Post Sort, over an undated occurrence) is
// "no usable baseline", and then only an occurrence stamped between the minute he applied the code
// and the moment the report was loaded counts. Some real stamps are 12 hours late, so a stamp in the
// future of the load proves nothing.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CodeLedger = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const VERSION = 1;
  const str = v => (v === null || v === undefined) ? '' : String(v).trim();
  const iso = /^\d{4}-\d{2}-\d{2}$/;

  // 033 and 33 are the same code.
  function normCode(code) { return str(code).replace(/^0+(?=\d)/, ''); }

  // ─── Reading a report's status history ───────────────────────────────────────
  // The status column is STATUS_CODES1 on the full report and STATUS_CODES on Post Sort; the
  // description column is STATUS_DESC1 / STATUS_DESC. Codes join with '||', descriptions with a
  // line break, each description ending " @ 12/16 03:49". Counts match on every row of the real
  // 12-16 export; when they do not, no stamp is trusted.
  function stampOf(desc) {
    const m = /@\s*(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\s+(\d{1,2}):(\d{2})/.exec(str(desc));
    if (!m) return '';
    return Number(m[1]) + '/' + Number(m[2]) + ' ' + String(m[3]).padStart(2, '0') + ':' + m[4];
  }
  function rowEntries(row) {
    const get = (a, b) => str(row && row[a]) || str(row && row[b]);
    const codes = get('STATUS_CODES1', 'STATUS_CODES').split('||').map(normCode).filter(Boolean);
    if (!codes.length) return [];
    const rawDesc = row && (row.STATUS_DESC1 != null && str(row.STATUS_DESC1) ? row.STATUS_DESC1 : row.STATUS_DESC);
    const descs = String(rawDesc == null ? '' : rawDesc).split(/\r?\n/).map(str).filter(Boolean);
    const paired = descs.length === codes.length;
    return codes.map((code, i) => ({ code, stamp: paired ? stampOf(descs[i]) : '' }));
  }
  // parseOccurrences(rawRows) -> Map label -> [{code, stamp}]. Several rows can carry one
  // package. The same history repeated on each is counted once: per code, every distinct stamp at its
  // highest count on one row, and undated ones only beyond what those dated ones already explain (a row
  // whose descriptions do not line up repeats the same occurrence without its date).
  function parseOccurrences(rows) {
    const per = new Map();
    (Array.isArray(rows) ? rows : []).forEach(function (row) {
      const label = str(row && row.PKG_LABEL_XREF);
      if (!label) return;
      if (!per.has(label)) per.set(label, new Map());
      const codes = per.get(label);
      const here = new Map();
      rowEntries(row).forEach(function (e) {
        if (!here.has(e.code)) here.set(e.code, { total: 0, stamps: new Map() });
        const h = here.get(e.code);
        h.total++;
        if (e.stamp) h.stamps.set(e.stamp, (h.stamps.get(e.stamp) || 0) + 1);
      });
      here.forEach(function (h, code) {
        if (!codes.has(code)) codes.set(code, { total: 0, stamps: new Map() });
        const into = codes.get(code);
        into.total = Math.max(into.total, h.total);
        h.stamps.forEach(function (n, st) { into.stamps.set(st, Math.max(n, into.stamps.get(st) || 0)); });
      });
    });
    const out = new Map();
    per.forEach(function (codes, label) {
      const list = [];
      codes.forEach(function (c, code) {
        let dated = 0;
        c.stamps.forEach(function (n, stamp) { for (let j = 0; j < n; j++) { list.push({ code, stamp }); dated++; } });
        for (let j = dated; j < c.total; j++) list.push({ code, stamp: '' });
      });
      out.set(label, list);
    });
    return out;
  }
  function entriesFor(occ, label) {
    if (!(occ instanceof Map)) return null;
    return occ.get(str(label)) || [];
  }

  // The ISO date of a "M/D HH:MM" stamp, taking the year nearest the reference day.
  function stampDay(stamp, refDay) {
    const m = /^(\d{1,2})\/(\d{1,2})\s/.exec(stamp || '');
    if (!m || !iso.test(refDay || '')) return '';
    const ry = Number(refDay.slice(0, 4));
    let best = '';
    let bestGap = Infinity;
    [ry - 1, ry, ry + 1].forEach(function (y) {
      const d = y + '-' + String(m[1]).padStart(2, '0') + '-' + String(m[2]).padStart(2, '0');
      const gap = Math.abs(Date.parse(d + 'T00:00:00Z') - Date.parse(refDay + 'T00:00:00Z'));
      if (gap < bestGap) { bestGap = gap; best = d; }
    });
    return best;
  }
  // The moment a stamp names, in the device's local time (the report prints local time, no year).
  function stampTime(stamp, refDay) {
    const d = stampDay(stamp, refDay);
    const m = /\s(\d{1,2}):(\d{2})$/.exec(stamp || '');
    if (!d || !m) return NaN;
    return new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)), Number(m[1]), Number(m[2])).getTime();
  }

  // baseline(code, entries) -> what the package showed for this code NOW: how many occurrences
  // and their stamps. `entries` null (no report on screen) gives no baseline at all.
  function baseline(code, entries) {
    if (!Array.isArray(entries)) return null;
    const c = normCode(code);
    const mine = entries.filter(e => e.code === c);
    return { n: mine.length, at: mine.map(e => e.stamp).filter(Boolean) };
  }

  // ─── The trap check ──────────────────────────────────────────────────────────
  function usableBase(base) {
    return !!base && typeof base.n === 'number' && Array.isArray(base.at) && base.at.length === base.n;
  }
  // isConfirmed(rec, entries, opts) -> does the report show THIS code arriving?
  //   With a usable baseline: a dated occurrence whose stamp was not in it (and is on the coded
  //   sort day or later), or more occurrences of the code than it had.
  //   Without one: only an occurrence stamped at or after the minute he applied the code and not
  //   later than the moment the report was loaded. An undated baseline also needs the count to rise,
  //   so the same occurrence turning up with its date is not read as a new one.
  //   opts.reportDay  ISO day of the report: it gives the stamps their year
  //   opts.loadedAt   ms, the moment the report was loaded
  //   opts.desk65     the Misloads 65 rule already takes this record off today: with no baseline an
  //                   undated 65 still confirms it, and so does any 65 on a record from before
  //                   `codedAt` was kept. A dated 65 is judged by the window like any other code.
  // A different code never confirms.
  function isConfirmed(rec, entries, opts) {
    const o = opts || {};
    if (!rec || !Array.isArray(entries)) return false;
    const code = normCode(rec.code);
    if (!code) return false;
    const mine = entries.filter(e => e.code === code);
    if (!mine.length) return false;
    const day = str(rec._codedDay);
    const l = life(rec);
    const base = l.base;
    const reportDay = iso.test(str(o.reportDay)) ? str(o.reportDay) : '';
    if (usableBase(base)) {
      const known = base.at;
      const onOrAfter = e => { const d = stampDay(e.stamp, reportDay || day); return !!d && iso.test(day) && d >= day; };
      if (mine.some(e => e.stamp && known.indexOf(e.stamp) === -1 && (!iso.test(day) || onOrAfter(e)))) return true;
      // Same stamps, more of them (two 33s in one minute): a higher count, counted only over the
      // occurrences that are on the coded sort day or later, on both sides of the comparison.
      if (mine.length <= base.n) return false;
      const eligibleBase = known.filter(st => !iso.test(day) || onOrAfter({ stamp: st })).length;
      const eligibleNow = mine.filter(e => !e.stamp || !iso.test(day) || onOrAfter(e)).length;
      return eligibleNow > eligibleBase;
    }
    const known = base && Array.isArray(base.at) ? base.at : [];
    const risen = !base || mine.length > base.n;
    if (risen && l.codedAt && o.loadedAt && reportDay) {
      const from = Math.floor(l.codedAt / 60000) * 60000;
      if (mine.some(function (e) {
        if (!e.stamp || known.indexOf(e.stamp) !== -1) return false;
        const at = stampTime(e.stamp, reportDay);
        return at >= from && at <= o.loadedAt;
      })) return true;
    }
    return !!o.desk65 && !base && (!l.codedAt || mine.some(e => !e.stamp));
  }

  // ─── State ───────────────────────────────────────────────────────────────────
  function hasCode(rec) { return !!rec && typeof rec === 'object' && !rec.skipped && !!str(rec.code); }
  function life(rec) { return (rec && rec._life && typeof rec._life === 'object') ? rec._life : {}; }
  function stateOf(rec) {
    if (!hasCode(rec)) return 'done';
    const s = life(rec).state;
    return s === 'entered' ? 'entered' : s === 'copied' ? 'copied' : 'pending';
  }
  function isEntered(rec) { return stateOf(rec) === 'entered'; }
  function copiedAtOf(rec) { return life(rec).copiedAt || 0; }
  function enteredAtOf(rec) { return life(rec).enteredAt || 0; }
  function enteredDayOf(rec) { return life(rec).enteredDay || str(rec && rec._codedDay); }

  // begin(rec, entries, now) -> the record, applied at `now`, with the baseline of what its package
  // already showed. `entries` null: nothing trustworthy to read (no full report in memory, or the
  // package is not on it), so no baseline.
  function begin(rec, entries, now) {
    if (!rec || typeof rec !== 'object') return rec;
    const base = hasCode(rec) ? baseline(rec.code, entries) : null;
    rec._life = {};
    if (base) rec._life.base = base;
    if (now && hasCode(rec)) rec._life.codedAt = now;
    return rec;
  }

  // On the list Tyler works from: everything but the entered ones.
  function listed(records) { return (Array.isArray(records) ? records : []).filter(r => !isEntered(r)); }
  function entered(records) { return (Array.isArray(records) ? records : []).filter(isEntered); }

  // copyable(records, { mode, skip }) -> the records a copy takes. mode 'new' (the default)
  // only pending ones; 'all' every listed one with a code. `skip(rec)` is the page's 503 rule
  // and an excluded row is never taken, never stamped.
  function copyable(records, opts) {
    const o = opts || {};
    const skip = typeof o.skip === 'function' ? o.skip : () => false;
    return listed(records).filter(r => hasCode(r) && !skip(r) && (o.mode === 'all' || stateOf(r) === 'pending'));
  }
  // stampCopied(records, now) -> the records, now copied at `now`. Call it only AFTER the
  // clipboard write succeeded.
  function stampCopied(records, now) {
    (Array.isArray(records) ? records : []).forEach(function (r) {
      if (!hasCode(r) || isEntered(r)) return;
      r._life = Object.assign({}, life(r), { state: 'copied', copiedAt: now });
    });
    return records;
  }
  function copiedOnList(records) { return listed(records).filter(r => stateOf(r) === 'copied'); }

  // markEntered(records, now, day) -> the records now entered. Only coded, not-yet-entered ones.
  // `day` is the sort day he entered them on; a code from an earlier day is judged from here.
  function markEntered(records, now, day) {
    const moved = [];
    (Array.isArray(records) ? records : []).forEach(function (r) {
      if (!hasCode(r) || isEntered(r)) return;
      r._life = Object.assign({}, life(r), { state: 'entered', enteredAt: now });
      const since = [str(day), str(r._codedDay)].filter(d => iso.test(d)).sort().pop();
      if (since) r._life.enteredDay = since;
      moved.push(r);
    });
    return moved;
  }
  // undoEntered(records) -> back to copied (it was copied) or pending, stamps untouched.
  function undoEntered(records) {
    const back = [];
    (Array.isArray(records) ? records : []).forEach(function (r) {
      if (!isEntered(r)) return;
      const l = Object.assign({}, life(r));
      delete l.enteredAt;
      delete l.enteredDay;
      if (l.copiedAt) l.state = 'copied'; else delete l.state;
      r._life = l;
      back.push(r);
    });
    return back;
  }

  // ─── Coming off by itself ────────────────────────────────────────────────────
  // reconcile(records, ctx) -> { kept, ended: [{ record, reason }] }.
  //   ctx.occ       Map from parseOccurrences of the loaded report, or null (nothing loaded:
  //                 nothing is judged)
  //   ctx.delivered Set of labels the report shows delivered (the #1192 rule)
  //   ctx.labels    Set of every label on the report
  //   ctx.reportDay ISO day of the report; '' unknown
  //   ctx.loadedAt  ms, when the report was loaded
  //   ctx.desk65For(rec) -> bool: the Misloads 65 carve-out (see isConfirmed)
  // Reasons: 'delivered', 'confirmed', 'not-entered' (an entered code the later day's report
  // shows the package without: it did not go through, the package is open work again),
  // 'gone' (an entered code, later day, package not on the report: ends quietly).
  // The day is the one it was ENTERED on, not the one it was coded on: a code carried over and
  // keyed today is not ended by today's report. Re-dropping an older report ends nothing by day. A code-less (Done) record is never judged.
  function reconcile(records, ctx) {
    const c = ctx || {};
    const kept = [];
    const ended = [];
    (Array.isArray(records) ? records : []).forEach(function (r) {
      if (!hasCode(r) || !(c.occ instanceof Map)) { kept.push(r); return; }
      const label = str(r.label);
      const onReport = c.labels instanceof Set ? c.labels.has(label) : c.occ.has(label);
      let reason = '';
      if (c.delivered instanceof Set && c.delivered.has(label)) reason = 'delivered';
      else if (isConfirmed(r, entriesFor(c.occ, label), {
        reportDay: c.reportDay, loadedAt: c.loadedAt, desk65: typeof c.desk65For === 'function' && c.desk65For(r) })) reason = 'confirmed';
      else if (isEntered(r) && iso.test(str(c.reportDay)) && iso.test(enteredDayOf(r)) && c.reportDay > enteredDayOf(r)) {
        reason = onReport ? 'not-entered' : 'gone';
      }
      if (reason) ended.push({ record: r, reason }); else kept.push(r);
    });
    return { kept, ended };
  }

  // ─── Storage ─────────────────────────────────────────────────────────────────
  function serialize(records) {
    return { v: VERSION, records: (Array.isArray(records) ? records : []).filter(r => r && typeof r === 'object' && str(r.label)) };
  }
  // read(text) -> { kind, records } of the stored text itself, so a truncated value is told apart
  // from no value: 'absent', 'ok', 'newer' (a later version of this page wrote it: never written
  // over) or 'broken' (not this shape at all: the page sets it aside before writing anything new).
  function read(text) {
    const none = kind => ({ kind, records: [] });
    if (text === null || text === undefined) return none('absent');
    let stored;
    try { stored = JSON.parse(text); } catch (e) { return none('broken'); }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored) || typeof stored.v !== 'number') return none('broken');
    if (stored.v > VERSION) return none('newer');
    if (!Array.isArray(stored.records)) return none('broken');
    return { kind: 'ok', records: serialize(stored.records).records };
  }

  // fromLegacy(lists) -> the records of a device that has no store yet, gathered from every list an
  // older page kept them in (the session, the Post Sort payload). One list can repeat another's
  // record, so the same package with the same code is taken once. They load as pending.
  function fromLegacy(lists) {
    const seen = new Set();
    const out = [];
    (Array.isArray(lists) ? lists : []).forEach(function (list) {
      serialize(list).records.forEach(function (r) {
        const k = str(r.label) + '|' + normCode(r.code);
        if (seen.has(k)) return;
        seen.add(k);
        out.push(r);
      });
    });
    return out;
  }

  // ─── Two tabs ────────────────────────────────────────────────────────────────
  // Each tab holds its own list and writes the whole of it, so a tab merges by package first.
  // signatures(records) -> Map label -> what matters about its record(s).
  function signatures(records) {
    const out = new Map();
    serialize(records).records.forEach(function (r) {
      const l = life(r);
      const sig = [normCode(r.code), r.skipped ? 1 : 0, str(r._codedDay), l.state || '', l.copiedAt || '', l.enteredAt || ''].join('|');
      out.set(r.label, out.has(r.label) ? out.get(r.label) + '&' + sig : sig);
    });
    return out;
  }
  // merge(base, mine, theirs) -> { records, changed }. `base` is signatures() of what this tab last
  // read or wrote. A package only one side touched takes that side (added, changed or taken off);
  // touched on both, the further state wins (entered, copied, pending), else mine.
  function merge(base, mine, theirs) {
    const m = signatures(mine);
    const t = signatures(theirs);
    const rank = recs => Math.max.apply(null, recs.map(r => ({ entered: 3, copied: 2, pending: 1 }[stateOf(r)] || 0)));
    const of = (list, label) => list.filter(r => r && r.label === label);
    const taken = new Set();
    const out = [];
    let changed = false;
    mine.forEach(function (r) {
      const l = r && r.label;
      const was = base.get(l);
      let theirsWins = false;
      if (m.get(l) !== t.get(l)) {
        if (m.get(l) === was) theirsWins = true;
        else if (t.has(l) && t.get(l) !== was) theirsWins = rank(of(theirs, l)) > rank(of(mine, l));
      }
      if (!theirsWins) { out.push(r); return; }
      changed = true;
      if (!taken.has(l)) { taken.add(l); of(theirs, l).forEach(x => out.push(x)); }
    });
    theirs.forEach(function (r) {
      if (!r || m.has(r.label) || base.get(r.label) === t.get(r.label)) return;
      changed = true;
      out.push(r);
    });
    return { records: out, changed };
  }

  return {
    VERSION, normCode, stampOf, parseOccurrences, entriesFor, stampDay, stampTime, baseline, isConfirmed,
    hasCode, stateOf, isEntered, copiedAtOf, enteredAtOf, begin, listed, entered, copyable,
    stampCopied, copiedOnList, markEntered, undoEntered, reconcile, serialize, read, fromLegacy, signatures, merge,
  };
});
