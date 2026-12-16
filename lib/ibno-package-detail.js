(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.IbnoPackageDetail = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  // Row gestures leave all copy, link, selection and coding controls alone.
  // A native disclosure button also works with a keyboard or a single tap.
  function bind(row, button, toggle) {
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (event.detail > 1) return;
      toggle();
    });
    row.addEventListener('dblclick', event => {
      const target = event.target;
      if (!target.isConnected || event.defaultPrevented || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      if (target.closest('button, a, select, input, textarea, label, [role="button"], .action-cell, .chk-cell, .goesto-cell, .addr-copy, .street-copy, .repeat-pill, .today-tag')) return;
      const cell = target.closest('td');
      if (cell && cell.querySelector('.label-copy, .recip-addr, .recip-firm')) return;
      event.preventDefault();
      toggle();
    });
  }

  // A pull can rebuild a pane while its record is being read. Scope by pane,
  // desk and disposition: two admins can show the same package independently.
  function rememberOpen(host) {
    function key(row) {
      const pane = row.closest('[role="tabpanel"]');
      const desk = row.closest('.other-desk-group');
      return JSON.stringify([pane && pane.id, desk && desk.dataset.by,
        row.dataset.kind || '', row.dataset.label]);
    }
    const open = new Set(Array.from(host.querySelectorAll('tr.row-open[data-label]'), key));
    return function restore() {
      if (!open.size) return;
      for (const row of host.querySelectorAll('tr.expandable[data-label]')) {
        if (open.has(key(row)) && !row.classList.contains('row-open')) row.querySelector('.expand-indicator').click();
      }
    };
  }

  function groups(item, context) {
    const fields = (name, pairs) => ({ name, fields: pairs.filter(pair => pair[1] != null && String(pair[1]).trim()) });
    const join = (...values) => values.filter(value => value != null && String(value).trim()).join(' · ');
    const evidence = context.evidence;
    // showScanners === false drops the inbound scanner name (#1178 scope: inbound only; the van scanner stays).
    const hideInbound = context.showScanners === false;
    return [
      fields('Scan history', [
        ['Last reported scan', join(evidence.last.kind, hideInbound && evidence.last.kind === 'Inbound' ? '' : evidence.last.name, evidence.last.time)],
        ['Inbound scan', join(item.inboundDate || item.inboundDateRaw, evidence.inbound.time)],
        ['IB Scanner', hideInbound ? '' : evidence.inbound.name], ['Van Scan', join(evidence.vanEvent.time, item.vanWork, evidence.vanEvent.name) || (evidence.van ? 'Recorded' : '')],
        ['Delivery outcome', evidence.delivery ? 'Delivered' : item.deliveryOutcome], ['Reported status', item.status],
        ['Inbound dates', Array.isArray(item.inboundDates) ? item.inboundDates.join(' · ') : '']
      ]),
      fields('Package details', [
        ['Recipient', item.firm], ['Address', item.address || item.addr2], ['Service', context.service],
        ['ZIP', context.zip], ['Service provider', context.provider], ['Weight', item.weight]
      ]),
      fields('Routing and review', [
        ['Inbound work area', item.ibWork || item.reportedInboundArea], ['Sort', item.sortSid], ['Destination', item.ibDest],
        ['Goes To', context.area], ['Code', item.code], ['PLA Lookup', item.category],
        ['Issue Type', item.issueType], ['Reason', item.reason],
        ['First seen at Station', item.firstSeenDay], ['Marked delivered at Station', item.deliveredDay],
        ...(context.fields || [])
      ])
    ].filter(group => group.fields.length);
  }

  return {bind, groups, rememberOpen};
});
