(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./zip-isp-belt'), require('./ibno-rules'), require('./ibno-scan-activity'));
  else root.IbnoMisloadReview = factory(root.ZipIspBeltLib, root.IbnoRules, root.IbnoScanActivity);
})(typeof globalThis === 'object' ? globalThis : this, function (routes, rules, activity) {
  'use strict';

  function text(v) { return String(v == null ? '' : v).trim(); }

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
        reportStatus:row.reportStatus, ...(row.onward ? {onward:row.onward} : {})};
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

  return {collect, reportStatus, action, filtered, restore, snapshot, rowView};
});
