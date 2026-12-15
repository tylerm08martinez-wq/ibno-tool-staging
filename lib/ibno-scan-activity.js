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

  function newPerson(name) {
    return {name, packages: 0, inbound: 0, van: 0, pending: 0, ready: 0, lastInbound: 0, onward: 0, area999: 0, area503: 0, rate: null};
  }

  function peopleWithRates(people) {
    return Array.from(people.values(), row => Object.assign({}, row, {
      rate: row.lastInbound ? 100 * row.onward / row.lastInbound : null
    }));
  }

  // A merged session row can carry scan evidence from another observation.
  // Only the raw row that supplied both the inbound scan and its work area
  // can establish the pair. At a tied time, conflicting areas stay unknown.
  function addInboundObservation(pkg, scan, record) {
    const selected = latest(pkg.lastInbound, scan);
    if (!pkg.lastInbound || pkg.lastInbound.stamp !== selected.stamp) {
      pkg.observedArea = '';
      pkg.areaNames = null;
    }
    pkg.lastInbound = selected;
    if (scan.stamp !== selected.stamp) return;
    const area = field(record, 'ibWork', 'IB_WORK_AREA');
    const name = field(record, 'ibScanName', 'IB_SCAN_NAME');
    const time = field(record, 'ibScanTime', 'IB_SCAN_TIME');
    if (!area || (!name && !time) || time !== scan.time || name.toLowerCase() !== scan.name.toLowerCase()) return;
    if (pkg.observedArea === '') pkg.observedArea = area;
    else if (pkg.observedArea !== area) pkg.observedArea = null;
    if (!pkg.areaNames) pkg.areaNames = new Set();
    pkg.areaNames.add(name.toLowerCase());
  }

  // A package can appear on many overlapping pulls and in both report
  // dialects. Count it once per inbound sort day and once per named scanner
  // in each role, even when that person scanned it more than once.
  function accumulator(options = {}) {
    const packages = new Map();
    function add(record, fallbackDay) {
      const tracking = field(record, 'label', 'PKG_LABEL_XREF');
      if (!tracking) return;
      const day = rules.toIsoDate(field(record, 'inboundDate', 'INBOUND_DATE')) || fallbackDay || '';
      const key = day + '|' + tracking;
      let pkg = packages.get(key);
      if (!pkg) {
        pkg = {inbound: new Map(), van: new Map(), lastInbound: null, lastVan: null, hasInbound: false, hasVan: false, delivered: false};
        if (options.details) pkg.detail = {label: tracking, day};
        packages.set(key, pkg);
      }
      const e = evidence(record);
      if (e.inbound.name || e.inbound.time) {
        pkg.hasInbound = true;
        addInboundObservation(pkg, e.inbound, record);
        if (e.inbound.name) pkg.inbound.set(e.inbound.name.toLowerCase(), e.inbound.name);
      }
      if (e.vanEvent.name) pkg.van.set(e.vanEvent.name.toLowerCase(), e.vanEvent.name);
      pkg.hasVan = pkg.hasVan || e.van;
      pkg.delivered = pkg.delivered || e.delivery;
      if (pkg.detail && e.van) pkg.lastVan = latest(pkg.lastVan, e.vanEvent);
      return pkg;
    }
    function result() {
      const totals = {packages: packages.size, inbound: 0, van: 0, delivery: 0, pending: 0, ready: 0};
      const people = new Map();
      const details = [];
      function person(name) {
        const key = name.toLowerCase();
        if (!people.has(key)) people.set(key, newPerson(name));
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
        const inboundName = pkg.lastInbound ? pkg.lastInbound.name : '';
        const workArea = pkg.observedArea && pkg.areaNames && (pkg.lastInbound.ambiguous || pkg.areaNames.has(inboundName.toLowerCase())) ? pkg.observedArea : '';
        const onward = pkg.hasVan || pkg.delivered;
        if (pkg.hasInbound) {
          const owner = person(inboundName);
          owner.lastInbound++;
          if (onward) owner.onward++;
          if (workArea === '999') owner.area999++;
          if (workArea === '503') owner.area503++;
        }
        if (!onward) {
          totals.pending++;
          person(inboundName).pending++;
        }
        if (pkg.detail) {
          details.push({
            label: pkg.detail.label, day: pkg.detail.day, workArea,
            hasInbound: pkg.hasInbound, inboundName, inboundTime: pkg.lastInbound ? pkg.lastInbound.time : '',
            inboundNames: Array.from(pkg.inbound.values()), vanNames: Array.from(pkg.van.values()),
            van: pkg.hasVan, vanName: pkg.lastVan ? pkg.lastVan.name : '', vanTime: pkg.lastVan ? pkg.lastVan.time : '',
            delivery: pkg.delivered
          });
        }
      }
      const summary = {totals, people: peopleWithRates(people)};
      if (options.details) summary.details = details;
      return summary;
    }
    return {add, result};
  }

  function filterScannerDetails(details, name, metric) {
    const key = text(name).toLowerCase();
    const matches = actor => actor.toLowerCase() === key;
    const inRole = (actors, present) => present && (actors.length ? actors.some(matches) : key === '');
    return details.filter(row => {
      const last = row.hasInbound && matches(row.inboundName);
      switch (metric) {
        case 'last': return last;
        case 'onward': return last && (row.van || row.delivery);
        case 'pending': return !row.van && !row.delivery && matches(row.inboundName);
        case '999':
        case '503': return last && row.workArea === metric;
        case 'inbound': return inRole(row.inboundNames, row.hasInbound);
        case 'van': return inRole(row.vanNames, row.van);
        case 'handled': return inRole(row.inboundNames, row.hasInbound) || inRole(row.vanNames, row.van);
        default: return false;
      }
    });
  }

  // The archive primary key begins with the tracking number, so consecutive
  // batches meet at exactly one boundary package. Fold completed groups into
  // simple person totals; a month of scans never requires a million Maps at
  // once. Loaded observations join their archived group before it is counted.
  function archiveSummary(activeRecords, fallbackDay, visitDetails, excludedLabels = new Set()) {
    const options = {details: Boolean(visitDetails)};
    const active = new Map();
    rules.withoutBadBarcodeRecords(activeRecords, excludedLabels).forEach(record => {
      const label = field(record, 'label', 'PKG_LABEL_XREF');
      if (!label) return;
      if (!active.has(label)) active.set(label, []);
      active.get(label).push(record);
    });
    let part = accumulator(options);
    let processed = 0;
    let previousLabel = '';
    const combined = accumulator().result();
    const people = new Map();
    function flush() {
      const result = part.result();
      if (visitDetails && result.details.length) visitDetails(result.details);
      for (const key of Object.keys(combined.totals)) combined.totals[key] += result.totals[key];
      for (const row of result.people) {
        const key = row.name.toLowerCase();
        const current = people.get(key);
        if (!current) people.set(key, row);
        else for (const metric of ['inbound','van','packages','pending','lastInbound','onward','area999','area503']) current[metric] += row[metric];
      }
      part = accumulator(options);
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
      for (const [label, items] of active) {
        if (excludedLabels.has(label)) continue;
        if (processed >= 1200) flush();
        for (const item of items) part.add(item, fallbackDay);
        processed += items.length;
      }
      active.clear();
      flush();
      combined.people = peopleWithRates(people);
      return combined;
    }
    return {add, result};
  }

  // Apply scan and coding filters only after observations of a package-day
  // have been merged. A second copy can carry the downstream scan or a
  // different current code, while the first carries the inbound actor.
  function readyInboundBreakdown(items, filters = {}) {
    const packages = new Map();
    function mergeValue(previous, next, conflict) {
      if (!previous || !next || previous === next) return previous || next;
      return conflict;
    }
    for (const item of items) {
      if (!item) continue;
      const label = field(item, 'label', 'PKG_LABEL_XREF');
      if (!label) continue;
      const day = rules.toIsoDate(field(item, 'inboundDate', 'INBOUND_DATE', 'inboundDateRaw')) || '';
      const key = day + '|' + label;
      let pkg = packages.get(key);
      if (!pkg) {
        pkg = {label, day, inbound: null, code: '', category: '', van: false, delivery: false};
        packages.set(key, pkg);
      }
      const scan = evidence(item);
      if (scan.inbound.time || scan.inbound.name || scan.inbound.ambiguous) pkg.inbound = latest(pkg.inbound, scan.inbound);
      pkg.van = pkg.van || scan.van;
      pkg.delivery = pkg.delivery || scan.delivery;
      pkg.code = mergeValue(pkg.code, text(item.code), 'Multiple codes');
      pkg.category = mergeValue(pkg.category, text(item.category), 'Multiple categories');
    }
    const codes = new Set();
    const categories = new Set();
    const people = new Map();
    const scanView = filters.scanView || 'pending';
    const selectedCode = text(filters.code);
    const selectedCategory = text(filters.category);
    for (const pkg of packages.values()) {
      const scanned = pkg.van || pkg.delivery;
      if ((scanView === 'pending' && scanned) || (scanView === 'scanned' && !scanned)) continue;
      const code = pkg.code || 'Code unreported';
      const category = pkg.category || 'Category unreported';
      codes.add(code);
      categories.add(category);
      if (selectedCode && selectedCode !== '*' && selectedCode !== code) continue;
      if (selectedCategory && selectedCategory !== '*' && selectedCategory !== category) continue;
      const name = pkg.inbound ? pkg.inbound.name : '';
      const personKey = name.toLowerCase();
      if (!people.has(personKey)) people.set(personKey, {name, total: 0, byCode: new Map(), byCategory: new Map(), entries: []});
      const row = people.get(personKey);
      row.total++;
      row.byCode.set(code, (row.byCode.get(code) || 0) + 1);
      row.byCategory.set(category, (row.byCategory.get(category) || 0) + 1);
      row.entries.push({
        label: pkg.label, day: pkg.day, time: pkg.inbound ? pkg.inbound.time : '',
        name, code, category, van: pkg.van, delivery: pkg.delivery
      });
    }
    return {
      people: Array.from(people.values()).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
      codes: Array.from(codes).sort((a, b) => a.localeCompare(b, 'en', {numeric: true})),
      categories: Array.from(categories).sort((a, b) => a.localeCompare(b))
    };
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
      if (!people.has(key)) people.set(key, newPerson(scan.name));
      people.get(key).ready++;
    }
    return Object.assign({}, summary, {totals: Object.assign({}, summary.totals, {ready: byPackage.size}), people: Array.from(people.values())});
  }

  return {evidence, combineEvidence, readyStatus, accumulator, archiveSummary, filterScannerDetails, withReady, readyInboundBreakdown};
});
