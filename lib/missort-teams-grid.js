'use strict';

// Missorts "Copy for Teams" grid (Part 4). Modelled on lib/dsw-teams-grid.js,
// which stays untouched. Teams does not render Markdown, so the clipboard gets a
// real HTML table with a plain-text fallback. Four columns only: Where, Tracking #,
// Address, Problem. Tracking is bare digits with no inner markup so a double click
// selects it. The copy is in Tyler's voice (notes/email-voice.md 7a-7c): flat, no
// emoji, no em dashes, no exclamation points, no bold lead-ins.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.MissortTeamsGrid = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  const PURPLE = '#4D148C';     // FedEx purple, same as the DSW grid header.
  const LOADED_BG = '#fde2e1';  // the DSW grid's Loaded shading (lib/dsw-teams-grid.js LOADED_BG).
  const HEADERS = ['Where', 'Tracking #', 'Address', 'Problem'];
  const DIRECTIONS = new Set(['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW']);

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function text(v) { return String(v == null ? '' : v).trim(); }

  // The report prints labels in capitals. Title-case them the way Tyler types an
  // address, and leave anything already in mixed case alone.
  function titleCase(value) {
    const s = text(value).replace(/\s+/g, ' ');
    if (!s || s !== s.toUpperCase()) return s;
    return s.split(' ').map(function (word) {
      if (DIRECTIONS.has(word) || word === 'PO') return word;
      if (/^\d+(ST|ND|RD|TH)$/.test(word)) return word.toLowerCase();
      if (/^[#\d]/.test(word) && /\d/.test(word)) return word;
      return word.toLowerCase().replace(/(^|[-'/])([a-z])/g, function (m, pre, ch) { return pre + ch.toUpperCase(); });
    }).join(' ');
  }

  function addressOf(row) {
    const tail = [titleCase(row.city), text(row.zip)].filter(Boolean).join(' ');
    return [titleCase(row.street), tail].filter(Boolean).join(', ');
  }

  function compareWhere(a, b) {
    return text(a.where).localeCompare(text(b.where), undefined, {numeric: true}) ||
      text(a.label).localeCompare(text(b.label));
  }

  function titleLine(rows, dateText) {
    const allLoading = rows.length > 0 && rows.every(function (r) { return r.kind === 'loadingError'; });
    return (allLoading ? 'Loading errors ' : 'Missorts ') + text(dateText) + ' (' + rows.length + '). Grab these and correct or code them.';
  }

  function cells(row) {
    return [text(row.where), text(row.label), addressOf(row), text(row.problem)];
  }

  function buildHtml(rows, dateText) {
    const cell = 'border:1px solid #ccc;padding:6px 10px';
    const head = '<tr style="background:' + PURPLE + ';color:#fff">' +
      HEADERS.map(function (h) { return '<th style="' + cell + ';text-align:left">' + esc(h) + '</th>'; }).join('') + '</tr>';
    const body = rows.map(function (row) {
      const style = row.kind === 'loadingError' ? ' style="background:' + LOADED_BG + '"' : '';
      return '<tr' + style + '>' + cells(row).map(function (c) {
        // Plain text in every cell, tracking included: nothing inside to break a double click.
        return '<td style="' + cell + '">' + esc(c) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return '<p style="font-family:Segoe UI,Arial,sans-serif">' + esc(titleLine(rows, dateText)) + '</p>' +
      '<table style="border-collapse:collapse;font-family:Segoe UI,Arial,sans-serif;font-size:13px">' +
      '<thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
  }

  function buildText(rows, dateText) {
    const lines = [titleLine(rows, dateText), '', HEADERS.join('  |  ')];
    rows.forEach(function (row) { lines.push(cells(row).join('  |  ')); });
    return lines.join('\n');
  }

  // build(rows, dateText) -> {html, text}. `rows` are IbnoMissorts rows; `dateText` is
  // the preformatted sort day, e.g. '12/16'.
  function build(rows, dateText) {
    const list = (Array.isArray(rows) ? rows : []).slice().sort(compareWhere);
    return {html: buildHtml(list, dateText), text: buildText(list, dateText)};
  }

  // copyToClipboard(grid, env) -> Promise<boolean>. The rich HTML table plus the
  // plain-text fallback through ClipboardItem, the way dsw.html copyTeams() does
  // it. The environment is handed in so the page keeps no direct clipboard
  // access (tests/ibno-copy-paths-dom.test.js): `env.fallback(text)` is the
  // page's guarded plain-text copier and must resolve true or false.
  function copyToClipboard(grid, env) {
    const nav = env && env.navigator;
    if (nav && nav.clipboard && typeof nav.clipboard.write === 'function' && env.ClipboardItem && env.Blob) {
      try {
        const item = new env.ClipboardItem({
          'text/html': new env.Blob([grid.html], {type: 'text/html'}),
          'text/plain': new env.Blob([grid.text], {type: 'text/plain'}),
        });
        return Promise.resolve(nav.clipboard.write([item])).then(function () { return true; }, function () { return env.fallback(grid.text); });
      } catch (e) { /* fall through to plain text */ }
    }
    return Promise.resolve(env.fallback(grid.text));
  }

  return {build: build, addressOf: addressOf, titleCase: titleCase, copyToClipboard: copyToClipboard, LOADED_BG: LOADED_BG};
});
