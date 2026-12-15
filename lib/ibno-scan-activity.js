(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./ibno-rules'), require('./station-store'), require('./ibno-archive'));
  else root.IbnoScanActivity = factory(root.IbnoRules, root.StationStore, root.IbnoArchive);
})(typeof globalThis === 'object' ? globalThis : this, function (rules, station, archive) {
  'use strict';

  function text(value) { return String(value == null ? '' : value).trim(); }
  function field(row, ...keys) {
    for (const key of keys) { const value = text(row[key]); if (value) return value; }
    return '';
  }

  function event(kind, name, time, day) {
    const clock = archive.normalizeScanTime(time);
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))? ([AP])M$/.exec(clock);
    const prefix = /^(\d{1,4}[/-]\d{1,2}[/-]\d{1,4})[ T]/.exec(time);
    const date = prefix ? rules.toIsoDate(prefix[1]) : day;
    const seconds = m ? ((Number(m[1]) % 12 + (m[4] === 'P' ? 12 : 0)) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0)) : 0;
    return { kind, name, time, stamp: m ? date + 'T' + String(seconds).padStart(5, '0') : '' };
  }

  // When both clocks are known, an inbound scan can follow a van scan. If
  // one clock is absent, expose the downstream milestone and its own actor.
  function latest(a, b) {
    if (!a || !a.kind) return b || event('', '', '', '');
    if (!b || !b.kind) return a;
    if (a.stamp && b.stamp && a.stamp !== b.stamp) return a.stamp > b.stamp ? a : b;
    const order = {Inbound: 1, Van: 2, Delivery: 3};
    if (a.kind !== b.kind) return order[a.kind] > order[b.kind] ? a : b;
    if (a.stamp !== b.stamp) return a.stamp ? a : b;
    if (!a.ambiguous && !b.ambiguous && (!a.name || !b.name || a.name.toLowerCase() === b.name.toLowerCase())) return a.name ? a : b;
    return Object.assign({}, a, {name: '', ambiguous: true});
  }

  function evidence(record) {
    const row = record || {};
    if (row.reportScanEvidence && row.reportScanEvidence.inbound && row.reportScanEvidence.vanEvent && row.reportScanEvidence.last) return row.reportScanEvidence;
    const day = rules.toIsoDate(field(row, 'inboundDate', 'INBOUND_DATE'));
    const inbound = event('Inbound', field(row, 'ibScanName', 'IB_SCAN_NAME'), field(row, 'ibScanTime', 'IB_SCAN_TIME'), day);
    const vanEvent = event('Van', field(row, 'vanName', 'VAN_SCAN_NAME1', 'VAN_SCAN_NAME'), field(row, 'vanTime', 'VAN_SCAN_TIME1', 'VAN_SCAN_TIME'), day);
    const van = !!(vanEvent.name || vanEvent.time || field(row, 'vanWork', 'vanArea', 'VAN_WORK_AREA', 'vanScanId', 'VAN_SCAN_ID', 'vanScanBarcode', 'VAN_SCAN_BARCODE'));
    const outcome = field(row, 'deliveryOutcome', 'DELIVERY_OUTCOME1');
    const delivery = /^delivered$/i.test(outcome) || station.isDeliveredScan(field(row, 'status', 'STATUS_CODES1', 'STATUS_CODES'));
    const deliveryEvent = event('Delivery', '', field(row, 'deliveryTime', 'DELV_STOP_TM_END'), day);
    let last = inbound.name || inbound.time ? inbound : event('', '', '', '');
    if (van) last = latest(last, vanEvent);
    if (delivery) last = latest(last, deliveryEvent);
    return { inbound, vanEvent, van, delivery, last };
  }

  function combineEvidence(a, b) {
    const inbound = latest(a.inbound.time || a.inbound.name ? a.inbound : null, b.inbound.time || b.inbound.name ? b.inbound : null);
    const vanEvent = latest(a.van ? a.vanEvent : null, b.van ? b.vanEvent : null);
    return { inbound, vanEvent, van: a.van || b.van, delivery: a.delivery || b.delivery, last: latest(a.last, b.last) };
  }

  function readyStatus(item, scan) {
    if (scan.van && scan.delivery) return {kind: 'delivery', label: 'Van scan + delivered'};
    if (scan.delivery) return {kind: 'delivery', label: 'Delivered'};
    if (scan.van) return {kind: 'van', label: 'Van / truck scan'};
    const coverage = item.scanCoverage;
    if (!coverage || !coverage.van || !coverage.delivery) {
      return {kind: 'unknown', label: 'Scan status unconfirmed'};
    }
    return {kind: 'pending', label: 'No van or delivery scan'};
  }

  // A package can appear on many overlapping pulls and in both report
  // dialects. Count it once per inbound sort day and once per named scanner
  // in each role, even when that person scanned it more than once.
  function accumulator() {
    const packages = new Map();
    function add(record, fallbackDay) {
      const tracking = field(record, 'label', 'PKG_LABEL_XREF');
      if (!tracking) return;
      const day = rules.toIsoDate(field(record, 'inboundDate', 'INBOUND_DATE')) || fallbackDay || '';
      const key = day + '|' + tracking;
      let pkg = packages.get(key);
      if (!pkg) {
        pkg = {inbound: new Map(), van: new Map(), last: event('', '', '', ''), hasInbound: false, hasVan: false, delivered: false};
        packages.set(key, pkg);
      }
      const e = evidence(record);
      if (e.inbound.name || e.inbound.time) {
        pkg.hasInbound = true;
        if (e.inbound.name) pkg.inbound.set(e.inbound.name.toLowerCase(), e.inbound.name);
      }
      if (e.vanEvent.name) pkg.van.set(e.vanEvent.name.toLowerCase(), e.vanEvent.name);
      pkg.hasVan = pkg.hasVan || e.van;
      pkg.delivered = pkg.delivered || e.delivery;
      pkg.last = latest(pkg.last, e.last);
      return pkg;
    }
    function result() {
      const totals = {packages: packages.size, inbound: 0, van: 0, delivery: 0, pending: 0, ready: 0};
      const people = new Map();
      function person(name) {
        const key = name.toLowerCase();
        if (!people.has(key)) people.set(key, {name, packages: 0, inbound: 0, van: 0, pending: 0, ready: 0});
        return people.get(key);
      }
      for (const pkg of packages.values()) {
        if (pkg.hasInbound) totals.inbound++;
        if (pkg.hasVan) totals.van++;
        if (pkg.delivered) totals.delivery++;
        const actors = new Set();
        for (const [role, present] of [['inbound',pkg.hasInbound], ['van',pkg.hasVan]]) {
          const names = pkg[role].size ? pkg[role].values() : (present ? [''] : []);
          for (const name of names) { const row = person(name); row[role]++; actors.add(row); }
        }
        actors.forEach(row => row.packages++);
        if (pkg.hasVan || pkg.delivered) continue;
        totals.pending++;
        const owner = person(pkg.last.name);
        owner.pending++;
      }
      return {totals, people: Array.from(people.values())};
    }
    return {add, result};
  }

  // The archive primary key begins with the tracking number, so consecutive
  // batches meet at exactly one boundary package. Fold completed groups into
  // simple person totals; a month of scans never requires a million Maps at
  // once. Loaded observations join their archived group before it is counted.
  function archiveSummary(activeRecords, fallbackDay) {
    const active = new Map();
    activeRecords.forEach(record => {
      const label = field(record, 'label', 'PKG_LABEL_XREF');
      if (!label) return;
      if (!active.has(label)) active.set(label, []);
      active.get(label).push(record);
    });
    let part = accumulator();
    let processed = 0;
    let previousLabel = '';
    const combined = accumulator().result();
    const people = new Map();
    function flush() {
      const result = part.result();
      for (const key of Object.keys(combined.totals)) combined.totals[key] += result.totals[key];
      for (const row of result.people) {
        const key = row.name.toLowerCase();
        const current = people.get(key);
        if (!current) people.set(key, row);
        else for (const metric of ['inbound','van','packages','pending']) current[metric] += row[metric];
      }
      part = accumulator();
      processed = 0;
    }
    function add(record, day) {
      const label = field(record, 'PKG_LABEL_XREF', 'label');
      if (label !== previousLabel) {
        if (processed >= 1200) flush();
        previousLabel = label;
      }
      const matches = active.get(label);
      if (matches) {
        matches.forEach(item => part.add(item, fallbackDay));
        active.delete(label);
      }
      part.add(record, day);
      processed++;
    }
    function result() {
      for (const items of active.values()) for (const item of items) part.add(item, fallbackDay);
      active.clear();
      flush();
      combined.people = Array.from(people.values());
      return combined;
    }
    return {add, result};
  }

  // Current Ready eligibility comes from the live queue. Older snapshots
  // may contain a different milestone for the same package; those belong
  // in historical counts and must not change today's active workload.
  function withReady(summary, eligibleItems) {
    const people = new Map(summary.people.map(row => [row.name.toLowerCase(), Object.assign({}, row, {ready: 0})]));
    const byPackage = new Map();
    for (const item of eligibleItems) {
      const key = item.label;
      if (!key) continue;
      byPackage.set(key, latest(byPackage.get(key), evidence(item).last));
    }
    for (const scan of byPackage.values()) {
      const key = scan.name.toLowerCase();
      if (!people.has(key)) people.set(key, {name: scan.name, packages: 0, inbound: 0, van: 0, pending: 0, ready: 0});
      people.get(key).ready++;
    }
    return {totals: Object.assign({}, summary.totals, {ready: byPackage.size}), people: Array.from(people.values())};
  }

  return {evidence, combineEvidence, readyStatus, accumulator, archiveSummary, withReady};
});
