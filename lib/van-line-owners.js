(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.VanLineOwners = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  // Van Line Sort Review -> which contractor owns each work area (Part 4, spec
  // call 2). The last column, SERVICE AREA, is the contractor's own number, one
  // per contractor, so a "2ND WAVE" area resolves like any other. The names on
  // the right equal the `isp` strings in lib/zip-isp-belt.js TABLE; a test pins
  // that. 900849 and 903849 are the station's own numbers (QA, TERMINAL): no
  // contractor, those areas are skipped.
  const SERVICE_AREA_CONTRACTORS = Object.freeze({
    '304736': 'Alpha Deliveries',
    '304738': 'Monarch Logistics',
    '304739': 'A&D Ground Transporters',
    '304741': 'Lehman Logistics',
    '304742': 'BB Deliveries',
    '304744': 'MSJ Delivery',
    '304747': 'JJS Logistics',
    '305104': 'ZE Distribution',
    '305132': 'Desert West Logistics',
    '307666': 'Shantig Services',
    '309808': 'Hermes Logistics Co',
    '310228': 'Redbird Logistics',
  });
  const STATION_NUMBERS = Object.freeze(['900849', '903849']);

  // Leading-prefix aliases for reading a contractor out of a work-area name.
  const ALIASES = [
    ['ZALPHA', 'Alpha Deliveries'], ['ALPHA', 'Alpha Deliveries'],
    ['MONARCH', 'Monarch Logistics'],
    ['A&D', 'A&D Ground Transporters'], ['AD', 'A&D Ground Transporters'],
    ['LEHMAN', 'Lehman Logistics'],
    ['BB DEL', 'BB Deliveries'], ['BB', 'BB Deliveries'],
    ['MSJ', 'MSJ Delivery'], ['JJS', 'JJS Logistics'],
    ['ZE', 'ZE Distribution'],
    ['DESERT WEST', 'Desert West Logistics'],
    ['SHANTIG', 'Shantig Services'], ['HERMES', 'Hermes Logistics Co'],
    ['REDBIRD', 'Redbird Logistics'],
  ].sort((a, b) => b[0].length - a[0].length);

  const COL_AREA = 'WORK AREA # (DETAIL)';
  const COL_SERVICE = 'SERVICE AREA (DETAIL)';
  const COL_NAME = 'WORK AREA (DETAIL)';
  const REQUIRED = [['WORK AREA # (Detail)', COL_AREA], ['SERVICE AREA (Detail)', COL_SERVICE]];

  function text(v) { return String(v == null ? '' : v).replace(/^﻿/, '').trim(); }
  function headerKey(v) { return text(v).replace(/\s+/g, ' ').toUpperCase(); }
  function areaKey(v) {
    const digits = text(v).replace(/\D/g, '').replace(/^0+/, '');
    return digits;
  }
  function numberKey(v) { return text(v).replace(/\D/g, ''); }

  // guess(name) -> contractor from the longest leading alias, or null. An alias
  // must end at a word boundary, so ADAMS is not the AD alias.
  function guess(name) {
    const n = text(name).toUpperCase().replace(/\s+/g, ' ');
    for (const [alias, contractor] of ALIASES) {
      if (n === alias) return contractor;
      if (n.startsWith(alias) && !/[A-Z0-9&]/.test(n.charAt(alias.length))) return contractor;
    }
    return null;
  }
  // The everyday name each contractor goes by on the floor.
  const SHORT_NAMES = Object.freeze({
    'Alpha Deliveries': 'Alpha', 'Monarch Logistics': 'Monarch', 'A&D Ground Transporters': 'A&D',
    'Lehman Logistics': 'Lehman', 'BB Deliveries': 'BB', 'MSJ Delivery': 'MSJ', 'JJS Logistics': 'JJS',
    'ZE Distribution': 'ZE', 'Desert West Logistics': 'Desert West', 'Shantig Services': 'Shantig',
    'Hermes Logistics Co': 'Hermes', 'Redbird Logistics': 'Redbird',
  });
  function shortOf(contractor) { return SHORT_NAMES[contractor] || String(contractor || ''); }
  // The article that goes before a short name, by how it is SAID: "an Alpha route",
  // "an A&D route", "an MSJ route" (em-ess-jay), "a ZE route" (zee), "a BB route",
  // "a JJS route" (jay). A test pins one entry per short name, so a new contractor
  // cannot ship without someone choosing its article.
  const ARTICLES = Object.freeze({
    'Alpha Deliveries': 'an', 'Monarch Logistics': 'a', 'A&D Ground Transporters': 'an',
    'Lehman Logistics': 'a', 'BB Deliveries': 'a', 'MSJ Delivery': 'an', 'JJS Logistics': 'a',
    'ZE Distribution': 'a', 'Desert West Logistics': 'a', 'Shantig Services': 'a',
    'Hermes Logistics Co': 'a', 'Redbird Logistics': 'a',
  });
  // withArticle('A&D Ground Transporters') -> 'an A&D'. Unknown names fall back to the first letter.
  function withArticle(contractor) {
    const name = shortOf(contractor);
    const article = ARTICLES[contractor] || (/^[aeiou]/i.test(name) ? 'an' : 'a');
    return article + ' ' + name;
  }

  function parse(rows) {
    const result = {owners: {}, areaCount: 0, unknownNumbers: [], disagreements: [], skipped: [], conflictingAreas: [], missingColumns: []};
    if (!Array.isArray(rows) || !rows.length || !Array.isArray(rows[0])) {
      result.missingColumns = REQUIRED.map(r => r[0]);
      return result;
    }
    const header = rows[0].map(headerKey);
    const iArea = header.indexOf(COL_AREA);
    const iService = header.indexOf(COL_SERVICE);
    const iName = header.indexOf(COL_NAME);
    if (iArea < 0) result.missingColumns.push(REQUIRED[0][0]);
    if (iService < 0) result.missingColumns.push(REQUIRED[1][0]);
    if (result.missingColumns.length) return result;

    // number -> {areas, names:[{name, guess}]}
    const byNumber = new Map();
    for (const row of rows.slice(1)) {
      if (!Array.isArray(row)) continue;
      const area = areaKey(row[iArea]);
      const number = numberKey(row[iService]);
      if (!area || !number) continue;
      const name = iName >= 0 ? text(row[iName]) : '';
      if (!byNumber.has(number)) byNumber.set(number, []);
      byNumber.get(number).push({area, name, guess: guess(name)});
      result.areaCount++;
    }

    const assigned = new Map(); // area -> contractor | null (null = conflict)
    function assign(area, contractor) {
      if (assigned.has(area) && assigned.get(area) !== contractor) assigned.set(area, null);
      else if (!assigned.has(area)) assigned.set(area, contractor);
    }
    for (const [number, list] of byNumber) {
      if (STATION_NUMBERS.includes(number)) { for (const e of list) result.skipped.push(e.area); continue; }
      const table = SERVICE_AREA_CONTRACTORS[number];
      if (table) {
        const odd = list.filter(e => e.guess && e.guess !== table);
        if (odd.length) result.disagreements.push({number, table, names: odd.map(e => e.name)});
        for (const e of list) assign(e.area, table);
        continue;
      }
      // Not in the table: learn it from the named rows, majority wins, a tie reads as unknown.
      const votes = new Map();
      for (const e of list) if (e.guess) votes.set(e.guess, (votes.get(e.guess) || 0) + 1);
      const ranked = [...votes].sort((a, b) => b[1] - a[1]);
      const guessedFrom = ranked.length && (ranked.length === 1 || ranked[0][1] > ranked[1][1]) ? ranked[0][0] : null;
      result.unknownNumbers.push({number, guessedFrom, areas: list.map(e => e.area)});
      for (const e of list) {
        if (guessedFrom) assign(e.area, guessedFrom);
        else result.skipped.push(e.area);
      }
    }
    for (const [area, contractor] of assigned) {
      if (contractor) result.owners[area] = contractor;
      else result.conflictingAreas.push(area);
    }
    return result;
  }

  // isVanLine(rows) -> does this file carry the Van Line Sort Review's two
  // required columns in its header row? A cheap look at the first row only, so the
  // coder can ask it of ANY dropped file before it decides what the file is.
  function isVanLine(rows) {
    const head = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0].map(headerKey) : [];
    return head.includes(COL_AREA) && head.includes(COL_SERVICE);
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function summary(result) {
    if (!result || (result.missingColumns && result.missingColumns.length)) {
      return 'This is not a Van Line Sort Review. It needs the columns ' + ((result && result.missingColumns) || []).join(' and ') + '.';
    }
    const parts = [plural(result.areaCount, 'area', 'areas') + ' read.'];
    const station = result.skipped.length - result.unknownNumbers.filter(u => !u.guessedFrom).reduce((s, u) => s + u.areas.length, 0);
    if (station > 0) parts.push(plural(station, 'station area has', 'station areas have') + ' no contractor.');
    for (const u of result.unknownNumbers) {
      parts.push(u.guessedFrom
        ? 'New service area ' + u.number + ' read as ' + shortOf(u.guessedFrom) + ' from its area names.'
        : 'Service area ' + u.number + ' is new and its names do not say which contractor it is. Its areas have no owner.');
    }
    for (const d of result.disagreements) {
      parts.push('Service area ' + d.number + ' is ' + shortOf(d.table) + ' in the table but ' + plural(d.names.length, 'name reads', 'names read') + ' differently. The table wins.');
    }
    if (result.conflictingAreas.length) parts.push(plural(result.conflictingAreas.length, 'area is', 'areas are') + ' listed under two contractors and has no owner.');
    return parts.join(' ');
  }

  return {SERVICE_AREA_CONTRACTORS, STATION_NUMBERS, SHORT_NAMES, ARTICLES, shortName: shortOf, withArticle, parse, summary, guess, isVanLine};
});
