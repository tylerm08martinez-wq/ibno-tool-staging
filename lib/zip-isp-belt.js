'use strict';

// ZIP -> ISP -> Belt lookup (issue #438, grilled 2026-07-07). See
// notes/zip-isp-belt.md for the canonical table (do not edit that note —
// tests/zip-isp-belt.test.js parses it and asserts TABLE matches verbatim).
//
// Product: ZIP -> ISP lookup IS the product. The belt is shown only as humble
// orientation text ("usually belt N00", with the source date) — NEVER as a
// mismatch verdict, flag, or comparison against report belts. The grill
// rejected mismatch hints on real-data evidence: table-vs-report belt
// disagreement is routine (special belts absorb heavy spillover; the table
// itself is off in places), exactly as the sender warned. There is
// deliberately no translation between the report's `B- 0N EVEN/ODD` belt
// vocabulary and this table's `N00` values.
//
// Dual-loadable with no build step:
// - Browser: window.ZipIspBeltLib
// - Node: require('./lib/zip-isp-belt')

(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ZipIspBeltLib = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  const SOURCE_DATE = '2026-07-29';

  // Verbatim, in notes/zip-isp-belt.md's order. ISP values are the full legal
  // names the 2026-07-29 sheet uses, not the old short forms ('A-D', 'Alpha',
  // 'ZE', ...). Colimax -> Redbird Logistics (85381, 85382) is a rename, not a
  // contract change. The old list's "Shantg"/"Shantig" split is resolved to one
  // ISP, Shantig Services, on all three of its zips.
  const TABLE = [
    { zip: '85255', isp: 'A&D Ground Transporters', belt: '600' },
    { zip: '85262', isp: 'A&D Ground Transporters', belt: '600' },
    { zip: '85263', isp: 'A&D Ground Transporters', belt: '600' },
    { zip: '85266', isp: 'A&D Ground Transporters', belt: '600' },
    { zip: '85377', isp: 'A&D Ground Transporters', belt: '600' },
    { zip: '85320', isp: 'Alpha Deliveries', belt: '600' },
    { zip: '85332', isp: 'Alpha Deliveries', belt: '600' },
    { zip: '85342', isp: 'Alpha Deliveries', belt: '600' },
    { zip: '85358', isp: 'Alpha Deliveries', belt: '600' },
    { zip: '85361', isp: 'Alpha Deliveries', belt: '600' },
    { zip: '85362', isp: 'Alpha Deliveries', belt: '600' },
    { zip: '85387', isp: 'Alpha Deliveries', belt: '600' },
    { zip: '85390', isp: 'Alpha Deliveries', belt: '600' },
    { zip: '85083', isp: 'BB Deliveries', belt: '100' },
    { zip: '85310', isp: 'BB Deliveries', belt: '100' },
    { zip: '85086', isp: 'Desert West Logistics', belt: '400' },
    { zip: '85087', isp: 'Desert West Logistics', belt: '400' },
    { zip: '85324', isp: 'Desert West Logistics', belt: '400' },
    { zip: '85022', isp: 'Hermes Logistics Co', belt: '300' },
    { zip: '85023', isp: 'Hermes Logistics Co', belt: '300' },
    { zip: '85032', isp: 'Hermes Logistics Co', belt: '300' },
    { zip: '85053', isp: 'Hermes Logistics Co', belt: '300' },
    { zip: '85021', isp: 'JJS Logistics', belt: '100' },
    { zip: '85029', isp: 'JJS Logistics', belt: '100' },
    { zip: '85051', isp: 'JJS Logistics', belt: '100' },
    { zip: '85302', isp: 'Lehman Logistics', belt: '100' },
    { zip: '85304', isp: 'Lehman Logistics', belt: '100' },
    { zip: '85306', isp: 'Lehman Logistics', belt: '100' },
    { zip: '85383', isp: 'Monarch Logistics', belt: '500' },
    { zip: '85050', isp: 'MSJ Delivery', belt: '400' },
    { zip: '85054', isp: 'MSJ Delivery', belt: '400' },
    { zip: '85254', isp: 'MSJ Delivery', belt: '400' },
    { zip: '85057', isp: 'postal', belt: null },
    { zip: '85381', isp: 'Redbird Logistics', belt: '300' },
    { zip: '85382', isp: 'Redbird Logistics', belt: '300' },
    { zip: '85024', isp: 'Shantig Services', belt: '500' },
    { zip: '85085', isp: 'Shantig Services', belt: '500' },
    { zip: '85331', isp: 'Shantig Services', belt: '500' },
    { zip: '85027', isp: 'ZE Distribution', belt: '200' },
    { zip: '85308', isp: 'ZE Distribution', belt: '200' },
  ];

  const BY_ZIP = {};
  TABLE.forEach(function (row) { BY_ZIP[row.zip] = row; });

  // Normalize: trim, strip non-digits, take the first 5 digits (so ZIP+4
  // works) -> require exactly 5 digits after that, else null.
  function normalizeZip(zip) {
    if (typeof zip !== 'string') return null;
    const digits = zip.trim().replace(/\D/g, '');
    if (digits.length < 5) return null;
    return digits.slice(0, 5);
  }

  function lookup(zip) {
    const z = normalizeZip(zip);
    if (!z) return null;
    return BY_ZIP.hasOwnProperty(z) ? BY_ZIP[z] : null;
  }

  // isOffSheetZip(zip) -> is this a real ZIP that is NOT on the CSP sheet?
  // (#1076, spec #1043). The ONE definition of "not our ZIP", shared by every
  // report path so the Post Sort and main report paths cannot drift apart.
  //
  // `lookup(zip) === null` read literally would also be true for a blank or
  // unreadable ZIP, which is a package with no evidence against it, not a
  // misload. So this is true only when the ZIP normalizes to five digits AND
  // BY_ZIP has no entry for them. Blank, short, non-numeric and non-string input
  // all answer false and never throw; a row with no readable ZIP is somebody
  // else's question (Address Catcher, the Unassigned Zip category).
  function isOffSheetZip(zip) {
    const z = normalizeZip(zip);
    if (!z) return false;
    return !BY_ZIP.hasOwnProperty(z);
  }

  // ZIPs that are NOT on the CSP sheet but that Station 849's own vans deliver
  // (#1138 review, spec #1043). The misload rule is "off the sheet", and these
  // are the known exceptions: a package for one of them is ours, not a misload,
  // so it stays in Needs Manual Review.
  //
  // ASSUMPTION, NOT A CONFIRMED FACT: the list comes from van-scan data in the
  // real Inbound and Van Scans exports (reports/source-files and inbox), where
  // 849's van scanned the package and the issue type was OK:
  //   85327 Cave Creek  (44 rows over 7 files, work areas 479 and 560)
  //   85071 Phoenix     (16 rows, work areas 171 and 183)
  //   85385 (7 rows, work area 371)
  // Tyler confirms or edits this list. 95027 is deliberately NOT here: the spec
  // accepts it as a known false positive.
  //
  // This is NOT the CSP sheet. Do not add these ZIPs to TABLE,
  // notes/zip-isp-belt.md or csp-zip-breakdown.html:
  // isOffSheetZip keeps meaning "absent from the sheet" for every other reader.
  const OFF_SHEET_ZIPS_849_DELIVERS = ['85327', '85071', '85385'];

  // ZIPs that are a FedEx report glitch, not a destination (#1143). 42085 is the
  // `420` postal-barcode prefix plus the leading `85` of an Arizona ZIP landing in
  // the ZIP field (129 SCAN_BARCODE values on disk are shaped 420 + ZIP + tracking
  // digits). A row carrying one is dropped from every IBNO Coder work surface on
  // both report paths. This is NOT OFF_SHEET_ZIPS_849_DELIVERS: that list means
  // "off the sheet but ours", this one means "not a real ZIP at all". Do not put
  // one in the other, and do not add a glitch ZIP to TABLE.
  const GLITCH_ZIPS = ['42085'];

  // isGlitchZip(zip) -> does this ZIP (ZIP5 or ZIP+4) read as a glitch ZIP?
  // Blank, short, non-numeric and non-string input all answer false and never
  // throw, the same contract as isOffSheetZip.
  function isGlitchZip(zip) {
    const z = normalizeZip(zip);
    return z !== null && GLITCH_ZIPS.indexOf(z) !== -1;
  }

  // isGlitchZipRow(row) -> is this ROW's ZIP a glitch ZIP? THE ONE PREDICATE every
  // work surface asks (#1143). A row is read the way the tool already reads a ZIP
  // everywhere else: the first five digits of POSTAL_CODE (`row.postal`), and
  // only when that is blank or unreadable, the ZIP at the tail of the joined
  // address (`row.address`). A real POSTAL_CODE therefore wins over an address
  // that happens to end in 42085. A tracking barcode is never read as a ZIP.
  function isGlitchZipRow(row) {
    if (!row || typeof row !== 'object') return false;
    const z = normalizeZip(typeof row.postal === 'string' ? row.postal : '') || zipFromAddressTail(row.address);
    return z !== null && GLITCH_ZIPS.indexOf(z) !== -1;
  }

  // zipFromAddressTail(address) -> the ZIP5 when the joined address ends in the
  // `, ST 12345` shape the reports produce (city, then state, then ZIP), else
  // null. Narrower than zipFromDisplay on purpose (#1143 review): a glitch row is
  // DROPPED, so the fallback may only read a ZIP where one is really the ZIP.
  // `PO BOX 42085` ends in five digits too, and is a street line, not a ZIP.
  function zipFromAddressTail(address) {
    const s = String(address == null ? '' : address).trim();
    const m = /,\s*[A-Za-z]{2}\s+(\d{5})(?:-\d{4})?$/.exec(s);
    return m ? m[1] : null;
  }

  // glitchZipRows(list) -> a NEW array of ONLY the glitch-ZIP rows, the mirror of
  // withoutGlitchZipRows. Used to hold the rows the work surfaces drop, so the
  // owner's own state about them (Park, 503 filing, Station, barcode ticks) is
  // not pruned away as "the report no longer carries it".
  function glitchZipRows(list) {
    return (Array.isArray(list) ? list : []).filter(function (row) { return isGlitchZipRow(row); });
  }

  // withoutGlitchZipRows(list) -> a NEW array of the rows that are not glitch-ZIP
  // rows. The input is never mutated; a non-array reads as empty.
  function withoutGlitchZipRows(list) {
    return (Array.isArray(list) ? list : []).filter(function (row) { return !isGlitchZipRow(row); });
  }

  // isMisloadZip(zip) -> a real ZIP that is off the sheet AND is not one 849
  // delivers anyway AND is not a glitch ZIP. The one predicate the Needs Review
  // pages use for "misload". 42085 is off the sheet, so without the glitch check
  // it would read as a misload (#1143).
  function isMisloadZip(zip) {
    if (isGlitchZip(zip)) return false;
    if (!isOffSheetZip(zip)) return false;
    return OFF_SHEET_ZIPS_849_DELIVERS.indexOf(normalizeZip(zip)) === -1;
  }

  function orientationText(zip) {
    const row = lookup(zip);
    if (!row) return '';
    return row.belt === null
      ? 'ISP: ' + row.isp + ' · no ISP belt (zip list ' + SOURCE_DATE + ')'
      : 'ISP: ' + row.isp + ' · usually belt ' + row.belt + ' (zip list ' + SOURCE_DATE + ')';
  }

  // The ZIP at the END of a display address string
  // ('4441 N Buckboard Trl SCOTTSDALE AZ 85251' -> '85251'), or null.
  // End-anchored with a non-digit boundary before the five digits, so a
  // 5-digit street number never matches and a longer trailing digit run (a
  // hyphen-less ZIP9 like '850085050', a box/lot number) yields null rather
  // than a confidently wrong last-5 read. ZIP+4 with either separator
  // ('85383-1234', '85383 1234') resolves to the ZIP5.
  function zipFromDisplay(display) {
    const s = String(display == null ? '' : display).trim();
    const m = /(?:^|\D)(\d{5})(?:[-\s]\d{4})?$/.exec(s);
    return m ? m[1] : null;
  }

  function orientationTextForAddress(display) {
    return orientationText(zipFromDisplay(display));
  }

  // Municipalities on the CSP breakdown (the cage printable is checked against
  // this set), plus real local mailing aliases. City review compares stationwide:
  // a different sheet city for this ZIP is common, even on correctly routed vans.
  const SHEET_CITIES = ['Aguila', 'Anthem', 'Black Canyon City', 'Cave Creek', 'Congress',
    'Glendale', 'Morristown', 'New River', 'Peoria', 'Phoenix', 'Scottsdale', 'Surprise',
    'Wickenburg', 'Wittman', 'Yarness'];
  const localCities = new Set(SHEET_CITIES.concat([
    // Confirmed against the label samples in notes/csp-zip-breakdown-analysis.md.
    'Wittmann', 'Yarnell', 'Rio Verde', 'Carefree',
    // Local mailing names on station 849 van-scanned rows in the June 30 and July 1 reports.
    'Peeples Valley', 'Sun City', 'Sun City West', 'Desert Hills',
  ]).map(name => name.toUpperCase()));
  const postalStates = new Set('AL AK AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
  const shortNames = {
    'A&D Ground Transporters': ['A&D','A-D','AD'], 'Alpha Deliveries': ['Alpha'],
    'BB Deliveries': ['BB'], 'Desert West Logistics': ['Desert West'],
    'Hermes Logistics Co': ['Hermes'], 'JJS Logistics': ['JJS'],
    'Lehman Logistics': ['Lehman'], 'Monarch Logistics': ['Monarch'],
    'MSJ Delivery': ['MSJ'], 'Redbird Logistics': ['Redbird','Colimax'],
    'Shantig Services': ['Shantig','Shantg'], 'ZE Distribution': ['ZE'],
  };
  function nameKey(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  const contractorNames = new Map();
  for (const {isp} of TABLE) {
    if (isp === 'postal') continue;
    for (const name of [isp].concat(shortNames[isp] || [])) contractorNames.set(nameKey(name), isp);
  }

  const routingStages = [
    {id:'ib', name: 'Inbound', area: ['ibWork','reportedInboundArea','IB_WORK_AREA'], csp: ['ibContractor','IB_CSP','IB_CONTRACTOR'], station: 'IB_IORG_NBR'},
    {id:'van', name: 'Van', area: ['vanWork','vanArea','VAN_WORK_AREA'], csp: ['vanContractor','VAN_CSP','VAN_CONTRACTOR'], station: 'VAN_IORG_NBR'},
  ];
  const MIN_ROUTE_PEERS = 5;
  function firstValue(row, ...keys) {
    for (const key of keys) {
      const value = String(row[key] == null ? '' : row[key]).trim();
      if (value) return value;
    }
    return '';
  }
  function routingZip(row) {
    const raw = firstValue(row, 'postal', 'postalCode', 'POSTAL_CODE');
    if (!raw) return zipFromAddressTail(row.address);
    return /^\d{5}(?:[- ]?\d{4})?$/.test(raw) ? raw.slice(0,5) : null;
  }
  function routeDay(row, rules) {
    return rules.toIsoDate(firstValue(row, 'inboundDate', 'inboundDateRaw', 'INBOUND_DATE'));
  }

  function routingRules() {
    return root.IbnoRules || (typeof require === 'function' && require('./ibno-rules'));
  }

  function localStage(row, stage) {
    const station = firstValue(row, stage.station);
    return !station || routingRules().has849(station);
  }

  function validRoutingArea(value, isFlaggedArea) {
    const area = String(value == null ? '' : value).trim();
    const rules = routingRules();
    return /^[1-9]\d{2,3}$/.test(area) && area !== '503' && area !== '9908' &&
      !rules.DEFAULT_FLAGGED_WORK_AREAS.includes(area) && !rules.isWorkAreaFlagged(area) &&
      !(isFlaggedArea && isFlaggedArea(area));
  }

  // A van LINE can contain several CSPs. Only an observed name, a confirmed
  // exact-area mapping, or independent evidence for that exact work area can
  // identify its contractor. Peers are grouped by scan stage and report day.
  function buildRoutingContext(items, options = {}) {
    const rules = routingRules();
    const eligible = new Map();
    function allowedArea(area) {
      if (!eligible.has(area)) eligible.set(area, validRoutingArea(area, options.isFlaggedArea));
      return eligible.get(area);
    }
    const confirmed = new Map();
    for (const [area, name] of Object.entries(options.areaOwners || {})) {
      const csp = contractorNames.get(nameKey(name));
      if (csp && allowedArea(area)) confirmed.set(area, csp);
    }
    const profiles = new Map();
    const areaKey = (day, stage, area) => day + '|' + stage.name + '|' + area;
    for (const row of items || []) {
      if (!row) continue;
      const expected = lookup(routingZip(row));
      if (!expected || expected.isp === 'postal') continue;
      const label = firstValue(row, 'label', 'PKG_LABEL_XREF');
      const day = routeDay(row, rules);
      if (!label || !day) continue;
      for (const stage of routingStages) {
        const area = firstValue(row, ...stage.area);
        if (!allowedArea(area) || confirmed.has(area) || !localStage(row, stage)) continue;
        const key = areaKey(day, stage, area);
        if (!profiles.has(key)) profiles.set(key, new Map());
        const csps = profiles.get(key);
        if (!csps.has(expected.isp)) csps.set(expected.isp, new Set());
        csps.get(expected.isp).add(label);
      }
    }
    function observedOwner(row, stage) {
      if (!localStage(row,stage)) return null;
      const area = firstValue(row, ...stage.area);
      if (area && !allowedArea(area) && !contractorNames.has(nameKey(area))) return null;
      const explicit = firstValue(row, ...stage.csp);
      const named = contractorNames.get(nameKey(explicit || area));
      if (named) return {name:named, area, basis:'observed'};
      if (explicit || !area) return null;
      if (confirmed.has(area)) return {name:confirmed.get(area), area, basis:'confirmed'};
      const label = firstValue(row, 'label', 'PKG_LABEL_XREF');
      const csps = profiles.get(areaKey(routeDay(row, rules), stage, area));
      if (!csps || !label) return null;
      let owner;
      for (const [name, labels] of csps) {
        const peers = labels.size - (labels.has(label) ? 1 : 0);
        if (!peers) continue;
        if (owner || peers < MIN_ROUTE_PEERS) return null;
        owner = {name, area, basis:'inferred', peers};
      }
      return owner || null;
    }
    return {
      observedOwner(row, name) {
        const stage = routingStages.find(s => s.id === name);
        return row && stage ? observedOwner(row, stage) : null;
      },
    };
  }

  function routingIssues(row, context) {
    if (!row || !routingStages.some(stage => firstValue(row, ...stage.area, ...stage.csp) && localStage(row,stage))) return [];
    const zip = routingZip(row);
    if (zip && isGlitchZip(zip)) return [];
    const issues = [];
    if (zip && isMisloadZip(zip)) issues.push({kind:'zip', detail:'ZIP ' + zip + ' is outside the station CSP breakdown.'});
    const city = firstValue(row, 'city', 'labelCity', 'LABEL_CITY').replace(/[,\s]+(?:AZ|ARIZONA)\.?$/i, '').replace(/[.,]/g,' ').replace(/\s+/g,' ').trim();
    const state = firstValue(row,'state','labelState','LABEL_STATE').toUpperCase();
    if (postalStates.has(state)) {
      issues.push({kind:'city', detail:'Destination state ' + state + ' is outside the Arizona service area.'});
    } else if (/^[a-z][a-z '-]{2,}$/i.test(city) && !/^(UNKNOWN|NONE|NULL|NOT AVAILABLE|N A|ARIZONA)$/i.test(city) && !localCities.has(city.toUpperCase())) {
      issues.push({kind:'city', detail:'City ' + city + ' is unlisted in the CSP breakdown and local mailing aliases. Verify the label.'});
    }
    const expected = zip && lookup(zip);
    if (!expected || expected.isp === 'postal') return issues;
    const routes = context || buildRoutingContext([]);
    for (const stage of routingStages) {
      const owner = routes.observedOwner(row, stage.id);
      if (!owner || owner.name === expected.isp) continue;
      const source = owner.basis === 'inferred' ? 'inferred from same-day ZIPs on ' + owner.peers + ' other packages'
        : owner.basis === 'confirmed' ? 'confirmed area mapping' : 'reported CSP';
      const where = stage.name + (owner.area && owner.area !== owner.name ? ' area ' + owner.area : ' scan');
      issues.push({kind:'contractor', stage:stage.name, area:owner.area, actual:owner.name, expected:expected.isp, basis:owner.basis,
        detail:where + ' · ' + owner.name + ' (' + source + '). ZIP ' + zip + ' is served by ' + expected.isp + '.'});
    }
    return issues;
  }

  return {
    buildRoutingContext, routingIssues, validRoutingArea, SHEET_CITIES,
    SOURCE_DATE: SOURCE_DATE,
    TABLE: TABLE,
    lookup: lookup,
    isOffSheetZip: isOffSheetZip,
    OFF_SHEET_ZIPS_849_DELIVERS: OFF_SHEET_ZIPS_849_DELIVERS,
    isMisloadZip: isMisloadZip,
    GLITCH_ZIPS: GLITCH_ZIPS,
    isGlitchZip: isGlitchZip,
    isGlitchZipRow: isGlitchZipRow,
    withoutGlitchZipRows: withoutGlitchZipRows,
    glitchZipRows: glitchZipRows,
    orientationText: orientationText,
    zipFromDisplay: zipFromDisplay,
    orientationTextForAddress: orientationTextForAddress,
  };
});
