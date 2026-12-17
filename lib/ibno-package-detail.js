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

  // ─── THE ONE PACKAGE PANEL ──────────────────────────────────────────────────
  // Every surface that opens a package builds the same view model here and draws
  // it with html(). A scan line of chips, four key facts, and a fold for the rest.
  // Pure: the page hands in everything it knows (the raw report row, the owners,
  // the ZIP lookup, the scanner gate) and nothing here reads a store.
  const ICON = {inbound: '📥', van: '🚚', flag: '⚡'};
  const session = {moreOpen: false};

  const txt = value => (value == null ? '' : String(value).trim());
  function first() { for (let i = 0; i < arguments.length; i++) { const t = txt(arguments[i]); if (t) return t; } return ''; }

  // "6:05 AM", "12/16/2026 8:36 AM", "2026-12-16T08:36:00" and "14:05" all read as a clock.
  function clock(value) {
    const raw = txt(value);
    const m = /(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp])?[Mm]?\s*$/.exec(raw);
    if (!m) return raw;
    const h = Number(m[1]);
    const mer = (m[3] || '').toUpperCase();
    if (mer) return h >= 1 && h <= 12 ? h + ':' + m[2] + ' ' + mer + 'M' : raw;
    if (h > 23) return raw;
    return (h % 12 || 12) + ':' + m[2] + (h < 12 ? ' AM' : ' PM');
  }

  // "12/17/2026" -> "12/17"; a time on it stays.
  function commit(value) {
    const raw = txt(value);
    if (!raw) return '';
    let md = '';
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(raw);
    if (m) md = Number(m[2]) + '/' + Number(m[3]);
    else if ((m = /^(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?/.exec(raw))) md = Number(m[1]) + '/' + Number(m[2]);
    if (!md) return raw;
    return md + (/\d{1,2}:\d{2}/.test(raw) ? ' ' + clock(raw) : '');
  }

  // A status row can carry several codes ("79||14") and several descriptions joined by line breaks, each
  // with its own " @ 12/16 03:49" stamp. Each stamp is dropped; the parts keep their order, latest last.
  function stripStamp(part) { return txt(part).replace(/\s+@\s+\d{1,2}\/\d{1,2}.*$/, ''); }
  function statusParts(code, desc) {
    const codes = txt(code).split('||').map(txt).filter(Boolean);
    const descs = String(desc == null ? '' : desc).split(/\r?\n/).map(stripStamp).filter(Boolean);
    return {codes, descs};
  }
  const EARLIER_MAX = 36;
  // Earlier descriptions shorten first; the latest one is never cut.
  function statusDesc(descs) {
    return descs.map((d, i) => i < descs.length - 1 && d.length > EARLIER_MAX ? d.slice(0, EARLIER_MAX - 1) + '…' : d).join(' › ');
  }

  // PRIORITY_PACKAGE is a flag on the full report ("PO", "Date Certain") and a PLA
  // lookup on Post Sort ("PLY", "PLS" next to "Priority Overnight"). A bare PLA code is not a priority.
  function isPriority(value) { const t = txt(value); return !!t && !/^PL[A-Z]?$/i.test(t); }

  // Two raw rows for one package (the full report and Post Sort): the first wins, the second fills its blanks.
  function mergeRecords(primary, secondary) {
    if (!primary) return secondary || null;
    if (!secondary) return primary;
    const out = Object.assign({}, primary);
    Object.keys(secondary).forEach(key => { if (!txt(out[key])) out[key] = secondary[key]; });
    return out;
  }

  function beltOf(value) { return txt(value).replace(/^B-\s*/i, ''); }
  const present = pair => pair[1] != null && txt(pair[1]) !== '';

  function panel(item, context) {
    item = item || {};
    context = context || {};
    const r = context.record || {};
    const ev = context.evidence || {inbound: {}, vanEvent: {}, van: false};
    const allowScanner = context.showScanners !== false; // the #1178 gate: inbound scanner only

    const chips = [];
    const inTime = clock(first(r.IB_SCAN_TIME, item.ibScanTime, ev.inbound && ev.inbound.time));
    const belt = beltOf(first(r.BELT, item.belt));
    const inArea = first(r.IB_WORK_AREA, item.ibWork, item.reportedInboundArea);
    const inName = allowScanner ? first(r.IB_SCAN_NAME, item.ibScanName, ev.inbound && ev.inbound.name) : '';
    if (inTime || belt || inArea || inName) {
      chips.push({kind: 'inbound', icon: ICON.inbound, text: ['Inbound' + (inTime ? ' ' + inTime : ''),
        belt && 'Belt ' + belt, inArea, inName].filter(Boolean).join(' · ')});
    }
    const vanTime = clock(first(r.VAN_SCAN_TIME1, r.VAN_SCAN_TIME, item.vanTime, ev.vanEvent && ev.vanEvent.time));
    const vanArea = first(r.VAN_WORK_AREA, item.vanWork, item.vanArea);
    const truck = first(r.VHCL_NBR_LIST, r.VAN_NUMBER);
    const vanName = first(r.VAN_SCAN_NAME1, r.VAN_SCAN_NAME, item.vanName, ev.vanEvent && ev.vanEvent.name);
    if (vanTime || vanArea || truck || vanName) {
      chips.push({kind: 'van', icon: ICON.van, text: ['Van' + (vanTime ? ' ' + vanTime : ''),
        vanArea, truck && 'Truck ' + truck, vanName].filter(Boolean).join(' · ')});
    }
    const rawCode = first(r.STATUS_CODES1, r.STATUS_CODES, item.status);
    const parts = statusParts(rawCode, first(r.STATUS_DESC1, r.STATUS_DESC));
    const code = parts.codes.join(' › ');
    const desc = statusDesc(parts.descs);
    const meaning = desc || (code && !/[\s,;|]/.test(rawCode) && typeof context.meaning === 'function' ? txt(context.meaning(rawCode)) : '');
    if (code || meaning) {
      const chip = {kind: 'status', icon: '', text: ['Status' + (code ? ' ' + code : ''), meaning].filter(Boolean).join(' · ')};
      if (parts.codes.length > 1 || parts.descs.length > 1) chip.title = ['Status ' + code].concat(parts.descs).join('\n');
      chips.push(chip);
    }
    const stop = clock(first(r.DELV_STOP_TM_END, item.deliveryTime));
    const outcome = first(r.DELIVERY_OUTCOME1, r.DELIVERY_OUTCOME, item.deliveryOutcome);
    const delivered = !!ev.delivery || /^delivered$/i.test(outcome);
    if (delivered) chips.push({kind: 'delivered', icon: '\u2705', text: 'Delivered' + (stop ? ' ' + stop : '')});

    const prio = isPriority(first(r.PRIORITY_PACKAGE, item.priorityPackage));
    const express = /express/i.test(first(r.EXPRESS_TRACK, item.express));
    const due = commit(first(r.DELV_COMMIT_DT, item.commit));
    const flagWord = prio ? 'Priority' : (express ? 'Express' : '');
    const flag = flagWord || due ? {strong: !!flagWord, icon: flagWord ? ICON.flag : '',
      text: [flagWord, due && 'Commit ' + due].filter(Boolean).join(' · ')} : null;

    // Key facts.
    const facts = [];
    const firm = first(r.LABEL_FIRM_NAME, item.firm);
    const state = first(r.LABEL_STATE, item.labelState);
    const zipRaw = first(r.POSTAL_CODE, item.postal);
    const plus4 = first(r.PLUS_4);
    const zipLine = zipRaw && plus4 && /^\d{5}$/.test(zipRaw) ? zipRaw + '-' + plus4 : zipRaw;
    const street = [first(r.LABEL_ADDRESS1), first(r.LABEL_ADDRESS2, item.addr2)].filter(Boolean).join(' ');
    const cityLine = [first(r.LABEL_CITY), [state, zipLine].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    let lines;
    if (street || cityLine) lines = [firm, street, cityLine].filter(Boolean);
    else lines = [firm, first(item.address)].filter(Boolean);
    const copy = (street || cityLine) ? [street, cityLine].filter(Boolean).join(', ') : first(item.address);
    if (lines.length) facts.push({name: 'Address', lines, copy});
    const zip = txt(context.zip);
    if (zip) facts.push({name: 'ZIP belongs to', value: [zip, txt(context.zipOwner)].filter(Boolean).join(' · ')});
    const routeArea = first(item.ibWork, r.IB_WORK_AREA, item.reportedInboundArea, vanArea);
    const owner = routeArea && context.areaOwners ? txt(context.areaOwners[routeArea]) : '';
    if (owner) facts.push({name: 'Route belongs to', value: routeArea + ' · ' + (typeof context.shortName === 'function' ? context.shortName(owner) : owner)});
    facts.push({name: 'Goes To', value: first(context.area) || 'Not set'});
    // A surface's own facts: the same name replaces a standard one, any other name is added.
    (context.facts || []).filter(present).forEach(pair => {
      const own = {name: pair[0], value: txt(pair[1])};
      const at = facts.findIndex(f => f.name.toLowerCase() === own.name.toLowerCase());
      if (at >= 0) facts[at] = own; else facts.push(own);
    });
    const shown = new Set(facts.map(f => f.name.toLowerCase()));

    // Everything else that has a value.
    const service = first(r.SERVICE_CODE_DESC) || (context.service || '');
    const more = [
      ['Service type', service], ['Weight', first(r.PKG_WEIGHT, item.weight)],
      ['Sort SID', first(r.SORT_SID, item.sortSid)], ['Planned stop', first(r.PLANNED_SEQ)],
      ['Inbound trailer', first(r.IB_TRAILER)], ['Delivery details', first(r.DELIVERY_DETAILS)],
      ['Stop time', delivered ? '' : stop], ['Compliance', first(r.COMPLIANCE_DETAIL)],
      ['Shipper #', first(r.CBA_SHIPPER_NUMBER)], ['PLA lookup', item.category],
      ['Issue type', item.issueType], ['Reason', item.reason],
      ['Delivery outcome', delivered ? '' : outcome],
      ['Destination', item.ibDest], ['Code', item.code],
      ['First seen at Station', item.firstSeenDay], ['Marked delivered at Station', item.deliveredDay],
      ['Inbound dates', Array.isArray(item.inboundDates) ? item.inboundDates.join(' · ') : ''],
      ...(context.fields || [])
    ].filter(present).map(pair => [pair[0], txt(pair[1])]).filter(pair => !shown.has(pair[0].toLowerCase()));
    return {label: txt(item.label), source: txt(context.source), chips, flag, facts, more};
  }

  function html(model, esc, options) {
    const open = options && options.moreOpen != null ? !!options.moreOpen : session.moreOpen;
    const field = (name, value, extra, attrs) => '<div class="detail-field"><div class="detail-label">' + esc(name) +
      '</div><div class="detail-value' + (extra || '') + '"' + (attrs || '') + '>' + value + '</div></div>';
    const scan = model.chips.map(chip => '<span class="pkg-chip pkg-chip-' + chip.kind + '"' + (chip.title ? ' title="' + esc(chip.title) + '"' : '') + '>' +
      (chip.icon ? '<span aria-hidden="true">' + chip.icon + '</span> ' : '') + esc(chip.text) + '</span>').join('<span class="pkg-arrow" aria-hidden="true">→</span>');
    const flag = model.flag ? '<span class="pkg-flag' + (model.flag.strong ? ' pkg-flag-strong' : '') + '">' +
      (model.flag.icon ? '<span aria-hidden="true">' + model.flag.icon + '</span> ' : '') + esc(model.flag.text) + '</span>' : '';
    const facts = model.facts.map(f => f.lines
      ? field(f.name + ' \u00B7 click to copy', f.lines.map(esc).join('<br>'), ' addr-copy pkg-address',
        ' data-addr="' + esc(f.copy) + '" data-copy-title="Click to copy" title="Click to copy"')
      : field(f.name, esc(f.value))).join('');
    const more = model.more.length ? '<div class="pkg-more"><button type="button" class="pkg-more-toggle" aria-expanded="' + open + '">' +
      moreLabel(model.more.length, open) + '</button><div class="pkg-more-grid"' + (open ? '' : ' hidden') + '>' +
      model.more.map(p => field(p[0], esc(p[1]))).join('') + '</div></div>' : '';
    return '<div class="package-record-head"><strong class="mono">' + esc(model.label) + '</strong>' +
      '<span class="package-record-source">' + esc(model.source) + '</span></div>' +
      (scan || flag ? '<div class="pkg-scanline">' + (scan ? '<span class="pkg-scan-label">Scans</span>' + scan : '') + flag + '</div>' : '') +
      '<div class="pkg-facts">' + facts + '</div>' + more;
  }

  function moreLabel(count, open) { return open ? '▾ Fewer details' : '▸ More details (' + count + ')'; }

  // The More fold remembers its state for the session: open one, and the next panel opens that way too.
  function toggleMore(button) {
    const grid = button.parentNode.querySelector('.pkg-more-grid');
    const open = grid.hasAttribute('hidden');
    if (open) grid.removeAttribute('hidden'); else grid.setAttribute('hidden', '');
    button.setAttribute('aria-expanded', String(open));
    button.textContent = moreLabel(grid.children.length, open);
    session.moreOpen = open;
    return open;
  }

  return {bind, groups, rememberOpen, panel, html, toggleMore, mergeRecords, isPriority, clock, commit, session};
});
