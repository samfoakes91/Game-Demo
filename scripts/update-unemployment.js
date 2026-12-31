#!/usr/bin/env node
/*
  Keeps data/unemployment.json up to date for the game's "US unemployment" panel.

  Source: U.S. Bureau of Labor Statistics (BLS) Public Data API, series LNS14000000
  (unemployment rate, civilian labour force, seasonally adjusted, monthly).
  Run by .github/workflows/update-unemployment.yml; it can also be run by hand: node scripts/update-unemployment.js

  - Without a key it uses the BLS version 1 service (no registration, 10 years per request, so two requests).
  - With a free key in the BLS_API_KEY secret it uses version 2 (20 years in one request).
  - It always fetches the whole 20-year window again, because BLS revises the seasonally adjusted
    figures every January, and it only writes the file when something changed (or the weekly "checked" stamp is due).
  - If the BLS cannot be reached the old file is kept. The run only fails (and GitHub emails you)
    when the data have gone more than 45 days without a successful update.
*/
'use strict';
const fs = require('fs');
const path = require('path');

const SERIES = 'LNS14000000';
const FILE = process.env.UE_FILE || path.join(__dirname, '..', 'data', 'unemployment.json');
const V1 = process.env.BLS_V1_URL || 'https://api.bls.gov/publicAPI/v1/timeseries/data/';
const V2 = process.env.BLS_V2_URL || 'https://api.bls.gov/publicAPI/v2/timeseries/data/';
const KEY = (process.env.BLS_API_KEY || '').trim();
const TODAY = process.env.UE_TODAY || new Date().toISOString().slice(0, 10);
const RETRY_MS = process.env.UE_RETRY_MS ? Number(process.env.UE_RETRY_MS) : 8000;
const TIMEOUT_MS = process.env.UE_TIMEOUT_MS ? Number(process.env.UE_TIMEOUT_MS) : 30000;
const YEARS = 20;          // the window kept in the file
const STALE_DAYS = 45;     // fail loudly after this long without a good update
const STAMP_DAYS = 7;      // refresh the "retrieved" date at least this often

const day = (s) => Date.parse(s + 'T00:00:00Z') / 86400000;
const pad = (n) => String(n).padStart(2, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(url, body) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      if (!j || j.status !== 'REQUEST_SUCCEEDED') throw new Error('BLS said: ' + (j && j.status) + ' ' + JSON.stringify(j && j.message));
      const s = j.Results && j.Results.series && j.Results.series[0];
      if (!s || !Array.isArray(s.data)) throw new Error('BLS answer has no data');
      return s.data;
    } catch (e) {
      last = e;
      console.log('Attempt ' + attempt + ' failed: ' + (e.name === 'AbortError' ? 'timed out' : e.message));
      if (attempt < 3) await sleep(RETRY_MS * attempt);
    } finally { clearTimeout(timer); }
  }
  throw last;
}

function windowYears(thisYear) {
  const start = thisYear - (YEARS - 1);
  if (KEY) return { url: V2, ranges: [[start, thisYear]] };
  return { url: V1, ranges: [[start, start + 9], [start + 10, thisYear]] };
}

// rows -> Map('YYYY-MM' -> number | null). Annual averages (M13) are ignored; "-" or blank means no figure.
function collect(rows, into) {
  for (const r of rows) {
    const m = /^M(0[1-9]|1[0-2])$/.exec(String(r.period || ''));
    if (!m || !/^\d{4}$/.test(String(r.year))) continue;
    const v = String(r.value == null ? '' : r.value).trim();
    into.set(r.year + '-' + m[1], /^\d+(\.\d+)?$/.test(v) ? Number(v) : null);
  }
  return into;
}

function build(map, thisYear) {
  const firstYear = thisYear - (YEARS - 1);
  const keys = [...map.keys()].sort();
  if (!keys.length) throw new Error('no monthly figures came back');
  const last = keys[keys.length - 1];
  const values = [];
  for (let y = firstYear, m = 1; ; ) {
    const k = y + '-' + pad(m);
    if (k > last) break;
    values.push(map.has(k) ? map.get(k) : null);
    if (++m > 12) { m = 1; y++; }
  }
  return { first: firstYear + '-01', values };
}

function check(next, old) {
  const nums = next.values.filter((v) => v !== null);
  if (nums.length < 200) throw new Error('too few figures (' + nums.length + ')');
  if (next.values.filter((v) => v === null).length > 4) throw new Error('too many months without a figure');
  if (nums.some((v) => v < 0.5 || v > 30)) throw new Error('a figure is outside 0.5 to 30 percent');
  if (next.values[next.values.length - 1] === null && next.values.length < 2) throw new Error('no latest figure');
  if (old && Array.isArray(old.values) && /^\d{4}-\d{2}$/.test(old.first || '')) {
    const idx = (first, i) => { const y = +first.slice(0, 4), m = +first.slice(5); const t = y * 12 + m - 1 + i; return t; };
    const oldLast = idx(old.first, old.values.length - 1), newLast = idx(next.first, next.values.length - 1);
    if (newLast < oldLast) throw new Error('the new data end earlier than the data already stored');
    const byMonth = new Map(next.values.map((v, i) => [idx(next.first, i), v]));
    old.values.forEach((v, i) => {
      const w = byMonth.get(idx(old.first, i));
      if (v !== null && w !== undefined && w !== null && Math.abs(w - v) > 1.0) throw new Error('a stored figure would change by more than 1 point; not trusting this answer');
    });
  }
}

function render(o) {
  return '{\n' +
    '  "series": ' + JSON.stringify(o.series) + ',\n' +
    '  "title": ' + JSON.stringify(o.title) + ',\n' +
    '  "units": ' + JSON.stringify(o.units) + ',\n' +
    '  "source": ' + JSON.stringify(o.source) + ',\n' +
    '  "origin": ' + JSON.stringify(o.origin) + ',\n' +
    '  "retrieved": ' + JSON.stringify(o.retrieved) + ',\n' +
    '  "first": ' + JSON.stringify(o.first) + ',\n' +
    '  "values": ' + JSON.stringify(o.values) + '\n' +
    '}\n';
}

function readOld() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return null; }
}

async function main() {
  if (typeof fetch !== 'function') throw new Error('this version of Node has no fetch; use Node 18 or newer');
  const old = readOld();
  const thisYear = Number(TODAY.slice(0, 4));
  const w = windowYears(thisYear);
  const map = new Map();
  for (const [a, b] of w.ranges) {
    const body = { seriesid: [SERIES], startyear: String(a), endyear: String(b) };
    if (KEY) body.registrationkey = KEY;
    console.log('Asking the BLS for ' + a + ' to ' + b + (KEY ? ' (version 2, with key)' : ' (version 1, no key)'));
    collect(await post(w.url, body), map);
  }
  const next = build(map, thisYear);
  check(next, old);
  const same = old && old.first === next.first && JSON.stringify(old.values) === JSON.stringify(next.values);
  let retrieved = TODAY;
  if (same && /^\d{4}-\d{2}-\d{2}$/.test(old.retrieved || '') && day(TODAY) - day(old.retrieved) < STAMP_DAYS) {
    console.log('No change since ' + old.retrieved + '; file left as it is.');
    return;
  }
  const out = {
    series: SERIES,
    title: 'Unemployment rate, United States',
    units: 'Percent of the civilian labour force, seasonally adjusted',
    source: 'U.S. Bureau of Labor Statistics, Current Population Survey (household survey)',
    origin: 'bls-api',
    retrieved,
    first: next.first,
    values: next.values
  };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, render(out));
  console.log((same ? 'Same figures; refreshed the retrieved date to ' : 'New or revised figures; saved with retrieved date ') + retrieved + '. Latest figure: ' + next.values[next.values.length - 1]);
}

main().catch((e) => {
  const old = readOld();
  console.log('::warning::Could not update the unemployment data: ' + e.message);
  if (!old || !/^\d{4}-\d{2}-\d{2}$/.test(old.retrieved || '')) { console.log('::error::There is no usable data file yet.'); process.exit(1); }
  const age = day(TODAY) - day(old.retrieved);
  if (age > STALE_DAYS) { console.log('::error::The unemployment data have not been updated for ' + age + ' days.'); process.exit(1); }
  console.log('The file from ' + old.retrieved + ' stays in place (' + age + ' days old). Will try again at the next run.');
  process.exit(0);
});
