(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./masterlist'), require('./ibno-rules'), require('./actual-area'), require('./post-sort-scans'), require('./ibno-archive'));
  else root.IbnoAssignmentStats = factory(root.MasterlistLib, root.IbnoRules, root.ActualArea, root.PostSortScans, root.IbnoArchive);
})(typeof globalThis === 'object' ? globalThis : this, function (masterlist, rules, areas, postSort, archive) {
  'use strict';

  const clean = value => String(value || '').trim().replace(/\s+/g, ' ');
  const personKey = name => clean(name).toLowerCase();
  const keyOf = row => JSON.stringify([row.day, row.label, personKey(row.by), row.from, row.to, row.time]);

  function scanTime(value) {
    let raw = clean(value);
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      // A spreadsheet may store either the full timestamp or the clock fraction.
      // SCAN_DT supplies the day. Keep seconds to distinguish rescans.
      const seconds = Math.round((Number(raw) % 1) * 86400) % 86400;
      raw = Math.floor(seconds / 3600) + ':' + String(Math.floor(seconds / 60) % 60).padStart(2,'0') +
        ':' + String(seconds % 60).padStart(2,'0');
    }
    return archive.normalizeScanTime(raw).replace(/^(\d+:\d{2}):00 ([AP]M)$/, '$1 $2');
  }

  function reportRows(rows, excludedLabels) {
    const header = new Set((rows[masterlist.findHeaderIndex(rows)] || []).map(masterlist.headerKey));
    if (!['SCAN DT', 'TRACKING ID', 'WORK AREA', 'USER NAME', 'ORIGINAL SCAN'].every(key => header.has(key))) {
      throw new Error('Choose a Manual Assignment Detail at IB Scan report with the scan date, tracking ID, user, original scan and work area columns.');
    }
    const output = [];
    let skipped = 0;
    for (const item of rules.withoutBadBarcodeRecords(masterlist.parseAssignmentRows(rows), excludedLabels)) {
      const day = rules.toIsoDate(postSort.excelSerialToText(item.scanDate));
      const to = areas.normalizeArea(item.workArea);
      if (!to || !day) { skipped++; continue; }
      output.push({label:item.trackingId, by:clean(item.userName), day, from:areas.normalizeArea(item.originalCode), to, time:scanTime(item.scanTime)});
    }
    return {rows: output, skipped};
  }

  const packageKey = (day, label) => JSON.stringify([day, label]);

  // Join historical desk decisions only to the same tracking number and sort day.
  // Conflicting scans leave the inbound area unknown.
  function collectOrigin(index, rec, fallbackDay) {
    const label = clean(rec.PKG_LABEL_XREF || rec.label);
    const date = rec.INBOUND_DATE || rec.inboundDate;
    const day = date ? rules.toIsoDate(postSort.excelSerialToText(date)) : fallbackDay;
    const area = areas.normalizeArea(rec.IB_WORK_AREA || rec.ibWork);
    if (!label || !day || !area) return;
    const key = packageKey(day, label);
    index.set(key, index.has(key) && index.get(key) !== area ? '' : area);
  }

  function withImportedOrigins(store, labels, records, sortDay) {
    const missing = labels.filter(label => !store[label].fromArea && !store[label].auto);
    if (!missing.length) return store;
    const index = new Map();
    for (const record of records) collectOrigin(index, record, sortDay);
    const next = {...store};
    for (const label of missing) {
      const area = index.get(packageKey(store[label].date,label));
      if (area) next[label] = {...store[label], fromArea:area};
    }
    return next;
  }

  function currentAndCompleted(completed, current) {
    const merged = new Map(completed);
    for (const row of current) merged.set(packageKey(row.day,row.label), row);
    return merged.values();
  }

  function deskRows(store, origins) {
    const output = [];
    for (const [label, entry] of Object.entries(store || {})) {
      if (!entry || entry.auto || !(entry.typed || entry.remote || entry.early)) continue;
      const to = areas.get(store, label);
      if (to) output.push({label, by:areas.byOf(store, label), from:entry.fromArea || origins?.get(packageKey(entry.date,label)) || '', to, day:entry.date || '', time:'', synced:!!entry.remote});
    }
    return output;
  }

  function summary(rows, filter) {
    const groups = new Map(), names = new Map();
    const workloadAreas = new Map();
    function inWorkload(area) {
      if (!workloadAreas.has(area)) workloadAreas.set(area, area === '503' || rules.isWorkAreaFlagged(area));
      return workloadAreas.get(area);
    }
    const days = new Set(), origins = new Set(), destinations = new Set();
    const add = (set, value) => { if (value) set.add(value); };
    for (const row of rows) {
      const key = personKey(row.by);
      if (!names.has(key)) names.set(key, {key, name:row.by});
      const originIsWorkload = inWorkload(row.from);
      const destinationIsWorkload = inWorkload(row.to);
      if (filter.workload === 'flagged' && !originIsWorkload && !destinationIsWorkload) continue;
      add(days, row.day);
      if (filter.day && filter.day !== row.day) continue;
      add(origins, row.from);
      add(destinations, row.to);
      if ((filter.from && filter.from !== row.from) || (filter.to && filter.to !== row.to)) continue;
      if (!groups.has(key)) groups.set(key, {key, name:row.by, records:[], packages:new Set(), routedOut:new Set(), synced:new Set(), from999:new Set(), from503:new Set(), to999:new Set(), to503:new Set()});
      const g = groups.get(key);
      const pkg = JSON.stringify([row.day,row.label]);
      // Only a numbered destination can establish a route out. A blank or
      // free-text placeholder cannot establish a move to an ordinary area.
      const routedOut = originIsWorkload && !destinationIsWorkload && /^\d+$/.test(row.to);
      g.records.push({...row, routedOut});
      if (routedOut) g.routedOut.add(pkg);
      g.packages.add(pkg);
      if (row.synced) g.synced.add(pkg);
      if (row.from === '999') g.from999.add(pkg);
      if (row.from === '503') g.from503.add(pkg);
      if (row.to === '999') g.to999.add(pkg);
      if (row.to === '503') g.to503.add(pkg);
    }
    return {names:[...names.values()], days:[...days].sort().reverse(), origins:[...origins].sort(compareAreas), destinations:[...destinations].sort(compareAreas), people:[...groups.values()]};
  }

  function compareAreas(a,b) { return a.localeCompare(b, undefined, {numeric:true}); }

  // One transaction per import. The key includes user, areas, scan instant and tracking
  // number so overlapping exports and repeated file drops merge without losing a handoff.
  function database(factory) {
    let opening;
    function open() {
      if (!opening) opening = new Promise((resolve, reject) => {
        const req = factory.open('ibno-assignment-stats', 2);
        req.onupgradeneeded = () => {
          for (const name of ['observations', 'coderAssignments']) {
            if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
          }
        };
        req.onerror = () => { opening = null; reject(req.error); };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); opening = null; };
          resolve(db);
        };
      });
      return opening;
    }
    async function operate(mode, run, name = 'observations') {
      const db = await open();
      return new Promise((resolve,reject) => {
        const tx = db.transaction(name, mode);
        const result = run(tx.objectStore(name));
        tx.oncomplete = () => resolve(result && result.result);
        tx.onabort = () => reject(tx.error || new Error('Assignment history unavailable'));
      });
    }
    return {
      read: () => operate('readonly', store => store.getAll()),
      save: rows => operate('readwrite', store => { for (const row of rows) store.put(row, keyOf(row)); }),
      readCoder: () => operate('readonly', store => store.getAll(), 'coderAssignments'),
      saveCoder: rows => operate('readwrite', store => {
        for (const row of rows) store.put(row, packageKey(row.day,row.label));
      }, 'coderAssignments'),
      clear: () => operate('readwrite', store => store.clear()),
    };
  }

  return {reportRows, packageKey, collectOrigin, withImportedOrigins, currentAndCompleted, deskRows, summary, keyOf, database};
});
