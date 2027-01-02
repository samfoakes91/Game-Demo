#!/usr/bin/env node
/*
  Keeps data/unemployment-au.json (Australia) and data/unemployment-cn.json (China) up to date for the
  game's "Real data: unemployment rate" card. The US file has its own script (update-unemployment.js).

  Run by .github/workflows/update-unemployment.yml, one country at a time:
      node scripts/update-unemployment-intl.js au
      node scripts/update-unemployment-intl.js cn

  Australia: Australian Bureau of Statistics (ABS) Data API, dataflow LF (Labour Force), unemployment rate,
             persons aged 15 and over, seasonally adjusted. The whole series from January 2007 is fetched again
             each time, because the ABS revises seasonally adjusted figures.
  China:     National Bureau of Statistics of China (NBS) data site, "national surveyed urban unemployment rate".
             The latest 24 months are fetched and laid over the stored figures. The NBS site is hard to reach
             from outside China, so if it does not answer the old file stays, and the figure can be added by hand
             (see CN_MONTH and CN_VALUE below, or the two boxes on the "Run workflow" button).

  Safety rules, the same for both countries:
  - The old file is only replaced by data that passes every check: right series (named in the answer), enough
    months, every figure in a believable range, no month more than 2 points from the one before, no stored
    figure changing by more than 1 point, and the data not ending earlier than the data already stored.
  - If the service cannot be reached, or the answer fails a check, the old file is kept. The run only fails
    (and GitHub emails you) when the data have gone more than 45 days without a successful check.
  - The file is only written when a figure changed, or when the "retrieved" date is more than 7 days old.
*/
'use strict';
const fs = require('fs');
const path = require('path');

const COUNTRY = (process.argv[2] || '').toLowerCase();
const TODAY = process.env.UE_TODAY || new Date().toISOString().slice(0, 10);
const RETRY_MS = process.env.UE_RETRY_MS ? Number(process.env.UE_RETRY_MS) : 8000;
const TIMEOUT_MS = process.env.UE_TIMEOUT_MS ? Number(process.env.UE_TIMEOUT_MS) : 30000;
const STALE_DAYS = 45;     // fail loudly after this long without a good update
const STAMP_DAYS = 7;      // refresh the "retrieved" date at least this often
const MAX_CHANGE = 1.0;    // a stored figure may not move by more than this (percentage points)
const MAX_STEP = 2.0;      // one month may not differ from the month before by more than this

const day = (s) => Date.parse(s + 'T00:00:00Z') / 86400000;
const pad = (n) => String(n).padStart(2, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round1 = (x) => Math.round(x * 10) / 10;
const monthNo = (ym) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
const monthKey = (n) => Math.floor(n / 12) + '-' + pad((n % 12) + 1);

const CONF = {
  au: {
    file: 'unemployment-au.json',
    series: 'ABS-LF-UNEMPLOYMENT-RATE',
    title: 'Unemployment rate, Australia',
    units: 'Percent of the labour force aged 15 and over, seasonally adjusted',
    source: 'Australian Bureau of Statistics, Labour Force Survey',
    origin: 'abs-api',
    start: '2007-01',
    minFigures: 200,
    maxGaps: 2,
    lo: 1, hi: 15
  },
  cn: {
    file: 'unemployment-cn.json',
    series: 'NBS-URBAN-SURVEYED-UNEMPLOYMENT-RATE',
    title: 'Surveyed urban unemployment rate, China',
    units: 'Percent of the urban labour force',
    source: 'National Bureau of Statistics of China',
    origin: 'nbs-api',
    start: '2018-01',
    minFigures: 60,
    maxGaps: 2,
    lo: 1, hi: 15
  }
}[COUNTRY];

const FILE = process.env.UE_FILE || (CONF && path.join(__dirname, '..', 'data', CONF.file));
const AU_URL = process.env.AU_URL || 'https://data.api.abs.gov.au/rest/data/ABS,LF,1.0.0/M13.3.1599.20.AUS.M?startPeriod=2007-01&format=csvfilewithlabels';
// NBS "easyquery" interface, database hgyd (monthly data), indicator group A0E01 (surveyed urban unemployment), last 24 months.
const CN_URL = process.env.CN_URL || 'https://data.stats.gov.cn/easyquery.htm?m=QueryData&dbcode=hgyd&rowcode=zb&colcode=sj&wds=%5B%5D&dfwds=' +
  encodeURIComponent('[{"wdcode":"zb","valuecode":"A0E01"},{"wdcode":"sj","valuecode":"LAST24"}]');
const CN_MONTH = (process.env.CN_MONTH || '').trim();   // optional: add one month by hand, e.g. 2026-12
const CN_VALUE = (process.env.CN_VALUE || '').trim();   // ... with its rate, e.g. 5.1

async function get(url, what, parse) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; unemployment-data-update)', 'Accept': '*/*' }, signal: ctl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return parse(await res.text());
    } catch (e) {
      last = e;
      console.log('Attempt ' + attempt + ' (' + what + ') failed: ' + (e.name === 'AbortError' ? 'timed out' : (e.cause && e.cause.code ? e.message + ' ' + e.cause.code : e.message)));
      if (attempt < 3) await sleep(RETRY_MS * attempt);
    } finally { clearTimeout(timer); }
  }
  throw last;
}

// ---- Australia: CSV with labels ----
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}

function parseAu(text) {
  if (/^\s*</.test(text)) throw new Error('the ABS answered with a web page, not data');
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('the ABS answer has no rows');
  const head = rows[0].map((h) => h.trim());
  const ti = head.findIndex((h) => /^TIME_PERIOD\b/i.test(h) || /^TIME\b/i.test(h));
  const vi = head.findIndex((h) => /^OBS_VALUE\b/i.test(h) || /^VALUE\b/i.test(h));
  if (ti < 0 || vi < 0) throw new Error('the ABS answer has no time or value column (columns: ' + head.slice(0, 12).join(' | ') + ')');
  const map = new Map(); const seen = new Set();
  for (const r of rows.slice(1)) {
    // The series is confirmed from the labels on every row, wherever the ABS puts them.
    const labels = r.filter((_, i) => i !== ti && i !== vi).join(' | ');
    if (!/unemployment rate/i.test(labels)) throw new Error('a row is not the unemployment rate: ' + labels.slice(0, 160));
    if (!/\bpersons\b/i.test(labels)) throw new Error('a row is not for persons: ' + labels.slice(0, 160));
    if (!/seasonally adjusted/i.test(labels) || /\bnot seasonally|\boriginal\b|\btrend\b/i.test(labels)) throw new Error('a row is not seasonally adjusted: ' + labels.slice(0, 160));
    const t = (r[ti] || '').trim(); const m = /^(\d{4})-(\d{2})$/.exec(t);
    if (!m) continue;
    if (seen.has(t)) throw new Error('the same month came twice (' + t + '), so more than one series came back');
    seen.add(t);
    const v = (r[vi] || '').trim();
    map.set(t, /^-?\d+(\.\d+)?$/.test(v) ? round1(Number(v)) : null);
  }
  if (!map.size) throw new Error('no monthly figures came back');
  return map;
}

// ---- China: NBS easyquery JSON ----
function parseCn(text) {
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error('the NBS answer is not data'); }
  if (!j || Number(j.returncode) !== 200 || !j.returndata || !Array.isArray(j.returndata.datanodes)) throw new Error('the NBS answer has no data (returncode ' + (j && j.returncode) + ')');
  const rd = j.returndata;
  const zb = (rd.wdnodes || []).find((w) => w.wdcode === 'zb');
  if (!zb || !Array.isArray(zb.nodes)) throw new Error('the NBS answer does not name its series');
  const hits = zb.nodes.filter((n) => /^全国城镇调查失业率/.test(String(n.cname || n.name || '')));
  if (hits.length !== 1) throw new Error('could not find exactly one "全国城镇调查失业率" series (found ' + hits.length + ')');
  const code = hits[0].code;
  const map = new Map();
  for (const d of rd.datanodes) {
    const wds = d.wds || [];
    const z = wds.find((w) => w.wdcode === 'zb'), s = wds.find((w) => w.wdcode === 'sj');
    if (!z || !s || z.valuecode !== code) continue;
    const m = /^(\d{4})(\d{2})$/.exec(String(s.valuecode));
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) continue;
    const dd = d.data || {};
    const raw = dd.hasdata === false ? null : (dd.data != null ? dd.data : dd.strdata);
    const v = String(raw == null ? '' : raw).trim();
    map.set(m[1] + '-' + m[2], /^\d+(\.\d+)?$/.test(v) ? round1(Number(v)) : null);
  }
  if (!map.size) throw new Error('no monthly figures came back');
  return map;
}

function manualCn() {
  if (!CN_MONTH && !CN_VALUE) return null;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(CN_MONTH) || !/^\d+(\.\d)?$/.test(CN_VALUE)) throw new Error('CN_MONTH must look like 2026-12 and CN_VALUE like 5.1 (one decimal place)');
  return new Map([[CN_MONTH, round1(Number(CN_VALUE))]]);
}

// ---- shared ----
function idx(first, i) { return monthNo(first) + i; }

function build(fetched, old) {
  // Months at the end of an answer that have no figure yet (not published) are ignored.
  let lastNum = '';
  for (const [k, v] of fetched) if (v !== null && k > lastNum) lastNum = k;
  for (const k of [...fetched.keys()]) if (fetched.get(k) === null && k > lastNum) fetched.delete(k);
  // China (and a manual entry) lay the new months over the stored ones; Australia replaces the lot.
  const map = new Map();
  if (COUNTRY === 'cn' && old && Array.isArray(old.values) && /^\d{4}-\d{2}$/.test(old.first || '')) {
    old.values.forEach((v, i) => map.set(monthKey(idx(old.first, i)), v));
  }
  for (const [k, v] of fetched) map.set(k, v);
  const keys = [...map.keys()].filter((k) => k >= CONF.start).sort();
  if (!keys.length) throw new Error('no usable months');
  const last = keys[keys.length - 1];
  const values = [];
  for (let n = monthNo(CONF.start); n <= monthNo(last); n++) { const k = monthKey(n); values.push(map.has(k) ? map.get(k) : null); }
  return { first: CONF.start, values };
}

function check(next, old, fetched) {
  const nums = next.values.filter((v) => v !== null);
  if (nums.length < CONF.minFigures) throw new Error('too few figures (' + nums.length + ')');
  if (next.values.filter((v) => v === null).length > CONF.maxGaps) throw new Error('too many months without a figure');
  if (nums.some((v) => v < CONF.lo || v > CONF.hi)) throw new Error('a figure is outside ' + CONF.lo + ' to ' + CONF.hi + ' percent');
  if (next.values[next.values.length - 1] === null) throw new Error('no latest figure');
  next.values.forEach((v, i) => { const p = next.values[i - 1]; if (i > 0 && v !== null && p !== null && Math.abs(v - p) > MAX_STEP + 1e-9) throw new Error('a jump of more than ' + MAX_STEP + ' points between ' + monthKey(idx(next.first, i - 1)) + ' and ' + monthKey(idx(next.first, i))); });
  const fetchedKeys = [...fetched.keys()].sort();
  const newest = fetchedKeys[fetchedKeys.length - 1];
  if (newest > monthKey(monthNo(TODAY.slice(0, 7)) + 1)) throw new Error('the answer has a month in the future (' + newest + ')');
  if (old && Array.isArray(old.values) && /^\d{4}-\d{2}$/.test(old.first || '')) {
    const oldLast = idx(old.first, old.values.length - 1), newLast = idx(next.first, next.values.length - 1);
    if (newLast < oldLast) throw new Error('the new data end earlier than the data already stored');
    const byMonth = new Map(next.values.map((v, i) => [idx(next.first, i), v]));
    old.values.forEach((v, i) => {
      const w = byMonth.get(idx(old.first, i));
      if (v !== null && w !== undefined && w !== null && Math.abs(w - v) > MAX_CHANGE + 1e-9) throw new Error('a stored figure (' + monthKey(idx(old.first, i)) + ': ' + v + ') would change to ' + w + '; not trusting this answer');
    });
    if (newLast > oldLast + 3) throw new Error('the answer jumps more than 3 months ahead of the stored data');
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
  if (!CONF) throw new Error('say which country: node scripts/update-unemployment-intl.js au   (or cn)');
  if (typeof fetch !== 'function') throw new Error('this version of Node has no fetch; use Node 18 or newer');
  const old = readOld();
  let fetched, origin = CONF.origin;
  if (COUNTRY === 'au') {
    console.log('Asking the Australian Bureau of Statistics for the unemployment rate since ' + CONF.start);
    fetched = await get(AU_URL, 'ABS', parseAu);
  } else {
    fetched = manualCn();
    if (fetched) { origin = 'manual'; console.log('Adding ' + CN_MONTH + ' = ' + CN_VALUE + ' by hand.'); } else {
      console.log('Asking the National Bureau of Statistics of China for the latest 24 months');
      fetched = await get(CN_URL, 'NBS', parseCn);
    }
  }
  const next = build(fetched, old);
  check(next, old, fetched);
  const same = old && old.first === next.first && JSON.stringify(old.values) === JSON.stringify(next.values);
  if (same && origin !== 'manual' && /^\d{4}-\d{2}-\d{2}$/.test(old.retrieved || '') && day(TODAY) - day(old.retrieved) < STAMP_DAYS) {
    console.log('No change since ' + old.retrieved + '; file left as it is.');
    return;
  }
  if (same && origin === 'manual') { console.log('That month is already in the file; nothing to change.'); return; }
  const out = {
    series: CONF.series, title: CONF.title, units: CONF.units, source: CONF.source,
    origin,
    retrieved: TODAY, first: next.first, values: next.values
  };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, render(out));
  console.log((same ? 'Same figures; refreshed the retrieved date to ' : 'New or revised figures; saved with retrieved date ') + TODAY + '. Latest figure: ' + monthKey(monthNo(next.first) + next.values.length - 1) + ' = ' + next.values[next.values.length - 1]);
}

main().catch((e) => {
  console.log('::warning::Could not update the ' + (CONF ? CONF.title.split(',')[1].trim() : '') + ' unemployment data: ' + e.message);
  if (!CONF) process.exit(1);
  if (COUNTRY === 'cn' && (CN_MONTH || CN_VALUE)) { console.log('::error::The figure typed in by hand was not saved: ' + e.message); process.exit(1); }
  const old = readOld();
  if (!old || !/^\d{4}-\d{2}-\d{2}$/.test(old.retrieved || '')) { console.log('::error::There is no usable data file yet.'); process.exit(1); }
  const age = day(TODAY) - day(old.retrieved);
  if (age > STALE_DAYS) { console.log('::error::The ' + COUNTRY.toUpperCase() + ' unemployment data have not been updated for ' + age + ' days.'); process.exit(1); }
  console.log('The file from ' + old.retrieved + ' stays in place (' + age + ' days old). Will try again at the next run.');
  process.exit(0);
});
