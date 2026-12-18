(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./zip-isp-belt'), require('./ibno-rules'), require('./ibno-scan-activity'));
  else root.IbnoMisloadReview = factory(root.ZipIspBeltLib, root.IbnoRules, root.IbnoScanActivity);
})(typeof globalThis === 'object' ? globalThis : this, function (routes, rules, activity) {
  'use strict';

  function text(v) { return String(v == null ? '' : v).trim(); }
  function vanWork(rows) {
    for (const row of rows) { const v = text(row && row.VAN_WORK_AREA); if (v) return v; }
    return '';
  }

  function reportStatus(records) {
    let seen = false;
    const codes = new Set();
    const rawValues = new Set();
    for (const row of records) {
      for (const key of ['STATUS_CODES1', 'STATUS_CODES']) {
        if (!Object.hasOwn(row, key)) continue;
        seen = true;
        const value = text(row[key]);
        if (!value) continue;
        rawValues.add(value);
        const tokens = value.split(/[|,;/]+/).map(text).filter(Boolean);
        for (const token of tokens.length ? tokens : [value]) codes.add(token);
      }
    }
    const kind = [...codes].some(code => /^0*65$/.test(code)) ? '65' : codes.size ? 'other' : seen ? 'none' : 'unknown';
    const label = codes.size ? 'Reported ' + [...rawValues].join(' · ') : seen ? 'No status code' : 'Status not reported';
    return {kind, label};
  }

  // A second row for the same tracking number can supply its status or a van
  // observation. Combine the evidence from its latest reported inbound day.
  function collect(records, options) {
    records = rules.withoutBadBarcodeRecords(records, options?.excludedLabels);
    const context = routes.buildRoutingContext(records, options);
    const groups = new Map();
    for (const row of records) {
      const label = text(row.PKG_LABEL_XREF);
      if (!label) continue;
      const day = rules.toIsoDate(row.INBOUND_DATE);
      const group = groups.get(label);
      if (!group || day > group.day) groups.set(label, {day, rows:[row]});
      else if (day === group.day) group.rows.push(row);
    }
    const result = new Map();
    for (const [label, group] of groups) {
      const issues = new Map();
      let representative;
      for (const row of group.rows) {
        const findings = routes.routingIssues(row, context);
        if (findings.length && !representative) representative = row;
        for (const issue of findings) issues.set(issue.detail, issue);
      }
      if (!representative) continue;
      const fields = rules.readFields(representative, (row, key) => text(row[key]));
      const onward = group.rows.map(activity.evidence);
      result.set(label, {
        label, inboundDate:group.day, address:fields.address, firm:fields.firm,
        postal:fields.postal, city:text(representative.LABEL_CITY), state:text(representative.LABEL_STATE),
        ibWork:fields.ibWork, sortSid:fields.sortSid, fullSid:fields.fullSid, express:fields.express, scanBarcode:fields.scanBarcode,
        ibScanName:fields.ibScanName, ibScanTime:fields.ibScanTime,
        category:'Routing review', reason:[...issues.keys()].join(' '),
        routingIssues:[...issues.values()], reportStatus:reportStatus(group.rows),
        onward: onward.some(s => s.delivery) ? 'Delivered' : onward.some(s => s.van) ? 'Van scanned' : '',
        // The van work area it was scanned to, for the tab's "On van N" (blank when none).
        ...(vanWork(group.rows) ? {vanWork: vanWork(group.rows)} : {}),
      });
    }
    return result;
  }

  // A normal work row already persists its address/barcode in the session.
  // Only routing-only rows need their own copy of those display fields.
  function snapshot(evidence, workRows) {
    const workLabels = new Set(workRows.map(row => row.label));
    return [...evidence.values()].map(row => {
      if (!workLabels.has(row.label)) return row;
      return {label:row.label, inboundDate:row.inboundDate, routingIssues:row.routingIssues,
        reportStatus:row.reportStatus, ...(row.onward ? {onward:row.onward} : {}), ...(row.vanWork ? {vanWork:row.vanWork} : {})};
    });
  }

  function restore(stored, excluded) {
    const rows = rules.withoutBadBarcodeRecords(stored, excluded);
    return new Map(rows.filter(row => row && row.label && Array.isArray(row.routingIssues) &&
      row.routingIssues.every(issue => issue && typeof issue.detail === 'string') && row.reportStatus?.kind)
      .map(row => [row.label,row]));
  }

  function action(item, assigned) {
    const status = item.reportStatus || {kind:'unknown', label:'Status not reported'};
    if (status.kind === '65') return 'reported';
    if (assigned || item.onward === 'Delivered') return 'handled';
    const offSheet = (item.routingIssues || []).some(issue => issue.kind === 'zip');
    return offSheet && status.kind === 'none' && !item.reviewOnly && !item.onward ? 'apply' : 'review';
  }
  function rowView(row, evidence, eligible, assignment) {
    const item = Object.assign({}, evidence, row);
    item.routingIssues = evidence ? evidence.routingIssues : [{kind:'zip', detail:'ZIP outside the CSP sheet.'}];
    // Older sessions predate saved routing evidence. Early files require a
    // status column; other restored rows only establish a status when nonblank.
    const hasOldStatus = text(item.status) || (item.provenance === 'early' && Object.hasOwn(item,'status'));
    item.reportStatus = evidence?.reportStatus || reportStatus(hasOldStatus ? [{STATUS_CODES:item.status}] : []);
    item.reviewOnly = !eligible;
    const existingCode = assignment?.code || (item.mainDisposition === 'auto' ? item.mainCode : '');
    const alreadyAssigned = !!(assignment || existingCode);
    item.existingDecision = alreadyAssigned ? (existingCode ? 'Coder ' + existingCode : 'Already reviewed') : '';
    item.misloadAction = action(item, alreadyAssigned);
    return item;
  }

  function filtered(rows, status, reason) {
    return rows.filter(row =>
      (!status || row.reportStatus.kind === status) &&
      (!reason || row.routingIssues.some(issue => issue.kind === reason)));
  }

  // isDelivered(row) -> the package was delivered: collect() read DELIVERY_OUTCOME1 Delivered or
  // a delivered status code (IbnoScanActivity.evidence) on its latest inbound day. The Misloads
  // tab leaves these out of its work list (Tyler, 2026-12-17): nothing is left to move or code.
  function isDelivered(row) { return !!row && row.onward === 'Delivered'; }

  // problemLine(row) -> one short plain-English line for the Problem column and the Teams grid,
  // from the row's routing issues in the order they matter: the off-sheet ZIP, then a contractor
  // mismatch, then a city or state the sheet does not list. Never the long routing sentence.
  function problemLine(row) {
    const r = row || {};
    const issues = Array.isArray(r.routingIssues) ? r.routingIssues : [];
    const zip = text(r.postal || r.zip);
    if (r.fedexIssue) return 'FedEx flags it ' + text(r.fedexIssue);
    if (issues.some(i => i && i.kind === 'zip')) return 'ZIP ' + (zip || '?') + ' is not on our sheet';
    const contractor = issues.filter(i => i && i.kind === 'contractor');
    const van = contractor.find(i => i.stage === 'Van');
    const ibArea = text(r.ibWork);
    if (van && text(van.area) && text(van.area) !== ibArea) {
      return ibArea ? 'Loaded on ' + ibArea + ', scanned to van ' + text(van.area)
        : 'Scanned to van ' + text(van.area) + ', ZIP ' + zip + ' is ' + text(van.expected);
    }
    if (contractor.length) {
      const c = contractor[0];
      return (text(c.area) ? 'Area ' + text(c.area) : 'Scan') + ' is ' + text(c.actual) + ', ZIP ' + zip + ' is ' + text(c.expected);
    }
    const city = issues.find(i => i && i.kind === 'city');
    if (city) {
      const st = /^Destination state (\S+)/.exec(text(city.detail));
      if (st) return 'State ' + st[1] + ', not Arizona';
      const c = /^City (.+?) is unlisted/.exec(text(city.detail));
      return c ? 'City ' + c[1] + ' is not on our sheet' : text(city.detail);
    }
    return text(r.reason);
  }

  function groupLatest(records) {
    const groups = new Map();
    for (const row of records) {
      const label = text(row && row.PKG_LABEL_XREF);
      if (!label) continue;
      const day = rules.toIsoDate(row.INBOUND_DATE);
      const group = groups.get(label);
      if (!group || day > group.day) groups.set(label, {day, rows:[row]});
      else if (day === group.day) group.rows.push(row);
    }
    return groups;
  }

  // reported65Labels(records) -> Set of the tracking numbers the report itself shows status 65
  // on (any row of the label's latest inbound day). A misload coded on this desk is done once
  // the report carries the 65: the desk record can go (Tyler, 2026-12-17).
  function reported65Labels(records) {
    const out = new Set();
    for (const [label, group] of groupLatest(Array.isArray(records) ? records : [])) {
      if (reportStatus(group.rows).kind === '65') out.add(label);
    }
    return out;
  }

  // groupDelivered(group) -> the report shows this package delivered: any row on its latest
  // inbound day reads delivered (DELIVERY_OUTCOME1 Delivered, or a delivered status code). The ONE
  // definition: the desk 65 rule (stillMisloadLabels) and the hand-coded rule (deliveredLabels) both read it.
  function groupDelivered(group) { return group.rows.some(row => activity.evidence(row).delivery); }

  // deliveredLabels(records) -> the tracking numbers the report shows DELIVERED (Tyler, 2026-12-17/18:
  // "if its delivered it should drop off because it doesnt need an additional code"). A coded package
  // in this set needs no code any more. A package the report does not carry is not in it.
  function deliveredLabels(records) {
    const out = new Set();
    for (const [label, group] of groupLatest(Array.isArray(records) ? records : [])) {
      if (groupDelivered(group)) out.add(label);
    }
    return out;
  }

  // stillMisloadLabels(records, opts) -> the tracking numbers in `records` that are still a
  // misload (PR 1188 review round 2): NOT in a flagged work area (opts.isFlaggedArea, read on the
  // label's own report rows), NOT delivered, and a ZIP that is off the sheet. Decided from the report's
  // own rows for every package, whatever lane it sits in and whether or not it has routing evidence:
  // a different status code (33) or a van scan never changes it. (A report showing 65 is handled by
  // reported65Labels.)
  // Two cases keep the package a misload so a desk 65 is never dropped on a guess: a row with no
  // readable ZIP (nothing to judge by), and a package that still carries a routing issue in
  // opts.evidence (Map label -> {routingIssues}), the contractor/city rows the tab also lists.
  function stillMisloadLabels(records, opts) {
    const o = opts || {};
    const flagged = typeof o.isFlaggedArea === 'function' ? o.isFlaggedArea : () => false;
    const evidence = o.evidence instanceof Map ? o.evidence : new Map();
    const out = new Set();
    for (const [label, group] of groupLatest(Array.isArray(records) ? records : [])) {
      let area = '';
      let zip = '';
      for (const row of group.rows) {
        if (!area) area = text(row.IB_WORK_AREA);
        if (!zip) { const digits = text(row.POSTAL_CODE).replace(/\D/g, ''); if (digits.length >= 5) zip = digits.slice(0, 5); }
      }
      if (flagged(area)) continue;
      // A delivered package needs no code (Tyler, 2026-12-17: "if its delivered it should drop off because
      // it doesnt need an additional code"): the coder's own delivered reading, on the same rows.
      if (groupDelivered(group)) continue;
      const ev = evidence.get(label);
      const issued = !!(ev && Array.isArray(ev.routingIssues) && ev.routingIssues.length);
      if (!zip || issued || routes.isMisloadZip(zip)) out.add(label);
    }
    return out;
  }

  // fedexFlagged(records, opts) -> the packages the report's ISSUE_TYPE calls "Misload - N" that
  // the Misloads tab does not list (opts.skipLabels), with the tab's own exclusions: a bad
  // barcode label (opts.excludedLabels), a flagged work area (opts.isFlaggedArea), a delivered
  // package and one the report already shows 65 on. Read-only rows, shaped like the tab's.
  function fedexFlagged(records, opts) {
    const o = opts || {};
    const skip = o.skipLabels instanceof Set ? o.skipLabels : new Set();
    const flagged = typeof o.isFlaggedArea === 'function' ? o.isFlaggedArea : () => false;
    const rows = rules.withoutBadBarcodeRecords(Array.isArray(records) ? records : [], o.excludedLabels);
    const out = [];
    for (const [label, group] of groupLatest(rows)) {
      if (skip.has(label)) continue;
      const rep = group.rows.find(row => /^misload\s*-\s*\S+/i.test(text(row.ISSUE_TYPE)));
      if (!rep) continue;
      const ibWork = text(rep.IB_WORK_AREA);
      if (flagged(ibWork)) continue;
      const onward = group.rows.map(activity.evidence);
      if (onward.some(e => e.delivery)) continue;
      const status = reportStatus(group.rows);
      if (status.kind === '65') continue;
      const fields = rules.readFields(rep, (row, key) => text(row[key]));
      out.push({
        label, inboundDate:group.day, ibWork, fullSid:fields.fullSid, sortSid:fields.sortSid,
        address:fields.address, firm:fields.firm, postal:fields.postal, city:text(rep.LABEL_CITY), state:text(rep.LABEL_STATE),
        express:fields.express, scanBarcode:fields.scanBarcode, routingIssues:[], reportStatus:status,
        fedexIssue:text(rep.ISSUE_TYPE), vanWork:text(rep.VAN_WORK_AREA),
        onward: onward.some(e => e.van) ? 'Van scanned' : '',
      });
    }
    return out;
  }

  return {collect, reportStatus, action, filtered, restore, snapshot, rowView,
    isDelivered, deliveredLabels, problemLine, reported65Labels, stillMisloadLabels, fedexFlagged};
});
