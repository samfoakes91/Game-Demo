#!/usr/bin/env node
/*
  Keeps the eight data files behind the "Real data" cards on the Economic Growth and Inflation screens up to date:

      data/gdp-us.json   data/gdp-cn.json   data/gdp-au.json   data/gdp-ea.json        (real GDP growth, quarterly)
      data/inflation-us.json   data/inflation-cn.json   data/inflation-au.json   data/inflation-ea.json   (inflation rate, quarterly)

  Run by .github/workflows/update-growth-inflation.yml, one series at a time:
      node scripts/update-growth-inflation.js gdp-us        (also gdp-au, gdp-ea, gdp-cn, cpi-us, cpi-au, cpi-ea, cpi-cn)
  Note that the series names start with "gdp-" or "cpi-", but the inflation files are called inflation-xx.json.

  Where the figures come from
  - gdp-us   FRED (Federal Reserve Bank of St. Louis) series GDPC1, real GDP of the US. Growth is worked out as the change
             from the same quarter a year earlier.
  - gdp-ea   FRED series CLV10MNACB1GQSCAEA20Q (Eurostat, euro area real GDP, seasonally adjusted), worked out the same way.
  - cpi-us   FRED series CPIAUCNS (US consumer price index). The rise over 12 months is worked out for March, June, September
             and December.
  - cpi-ea   FRED series CP0000EZCCM086NEST (Eurostat, euro area HICP), worked out the same way.
  - gdp-au   Reserve Bank of Australia table H1, series GGDPCVGDPY (year-ended real GDP growth, from the ABS).
  - cpi-au   Reserve Bank of Australia table G1, series GCPIAGYP (year-ended CPI inflation, from the ABS).
  - gdp-cn, cpi-cn   China has no data service this script can rely on, so these two are typed in by hand: Actions tab,
             "Update growth and inflation data", "Run workflow", then choose the series, the quarter and the figure.
             The run fails (and GitHub emails you) when a figure is overdue, as a reminder to type it in.
  Any series can be typed in by hand in the same way if its service is down or has changed.

  Safety rules:
  - The old file is only replaced by data that pass every check: the right series (named in the answer), enough quarters,
    every figure in a believable range, no quarter more than a set amount from the one before, no stored figure changing by
    more than a set amount (revisions are normal, big ones are not), nothing from a quarter that has not ended yet, and the
    data not ending earlier than the data already stored. New figures are laid over the stored ones, so a service that
    publishes later than another never removes a figure.
  - If the service cannot be reached, or the answer fails a check, the old file is kept. The run only fails (and GitHub
    emails you) when the data have gone more than 45 days without a successful check, or, for the two typed-in series,
    when a figure is overdue.
  - The file is only written when a figure changed, or when the "retrieved" date is more than 7 days old.
  - Set GI_FORCE=true (the "force" box on the Run workflow button) to accept a large revision to a stored figure. Nothing
    else is relaxed.
*/
'use strict';
const fs = require('fs');
const path = require('path');

const KEY = (process.argv[2] || '').toLowerCase();
const TODAY = process.env.GI_TODAY || new Date().toISOString().slice(0, 10);
const RETRY_MS = process.env.GI_RETRY_MS ? Number(process.env.GI_RETRY_MS) : 8000;
const TIMEOUT_MS = process.env.GI_TIMEOUT_MS ? Number(process.env.GI_TIMEOUT_MS) : 30000;
const STALE_DAYS = 45;   // fail loudly after this long without a good check
const STAMP_DAYS = 7;    // refresh the "retrieved" date at least this often
const FORCE = String(process.env.GI_FORCE || '').toLowerCase() === 'true';
const M_SERIES = (process.env.GI_SERIES || '').trim().toLowerCase();   // typed in by hand: which series ...
const M_QUARTER = (process.env.GI_QUARTER || '').trim();               // ... which quarter, like 2026-Q4 ...
const M_VALUE = (process.env.GI_VALUE || '').trim();                   // ... and the figure, like 4.5

const day = (s) => Date.parse(s + 'T00:00:00Z') / 86400000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Half-up rounding to one decimal place, the same way for negative figures (so -0.25 becomes -0.3).
const r1 = (x) => { const s = x < 0 ? -1 : 1; return s * Math.floor(Math.abs(x) * 10 + 0.5 + 1e-9) / 10; };
const qNo = (s) => Number(s.slice(0, 4)) * 4 + Number(s.slice(6, 7)) - 1;     // '2026-Q3' -> a running quarter number
const qKey = (n) => Math.floor(n / 4) + '-Q' + (n % 4 + 1);
const qEnd = (n) => Date.UTC(Math.floor(n / 4), (n % 4) * 3 + 3, 0) / 86400000;    // the last day of the quarter
const todayQ = () => Number(TODAY.slice(0, 4)) * 4 + Math.floor((Number(TODAY.slice(5, 7)) - 1) / 3);

const GDP_UNITS = 'Annual % change in real GDP, compared with the same quarter a year earlier';
const CPI_M = 'Annual % change in the consumer price index from the same month a year earlier, at the end of each quarter';
const GDP = { lo: -30, hi: 35, step: 20, rev: 1.5, min: 40 };   // the largest move between two quarters so far: 15.0 (the euro area in 2021)
const CPI = { lo: -6, hi: 25, step: 7, rev: 0.6, min: 40 };     // the largest so far: 4.8 (the US at the end of 2008)
const CONFS = {
  'gdp-us': Object.assign({ file: 'gdp-us.json', series: 'BEA-REAL-GDP-YOY', title: 'Real GDP growth, United States', units: GDP_UNITS + ', seasonally adjusted', source: 'U.S. Bureau of Economic Analysis, via FRED (GDPC1)', origin: 'fred-api', start: '2007-Q1', kind: 'fred-gdp', id: 'GDPC1' }, GDP),
  'gdp-ea': Object.assign({ file: 'gdp-ea.json', series: 'EUROSTAT-REAL-GDP-YOY', title: 'Real GDP growth, euro area', units: GDP_UNITS + ', seasonally adjusted', source: 'Eurostat, via FRED (CLV10MNACB1GQSCAEA20Q)', origin: 'fred-api', start: '2007-Q1', kind: 'fred-gdp', id: 'CLV10MNACB1GQSCAEA20Q' }, GDP),
  'gdp-au': Object.assign({ file: 'gdp-au.json', series: 'ABS-REAL-GDP-YOY', title: 'Real GDP growth, Australia', units: GDP_UNITS + ', seasonally adjusted', source: 'Australian Bureau of Statistics, National Accounts', origin: 'rba-api', start: '2007-Q1', kind: 'rba', table: 'h1', id: 'GGDPCVGDPY' }, GDP),
  'gdp-cn': Object.assign({ file: 'gdp-cn.json', series: 'NBS-REAL-GDP-YOY', title: 'Real GDP growth, China', units: GDP_UNITS, source: 'National Bureau of Statistics of China', origin: 'manual', start: '2015-Q1', kind: 'manual', lag: 45, min: 40 }, GDP, { min: 40 }),
  'cpi-us': Object.assign({ file: 'inflation-us.json', series: 'BLS-CPI-U-YOY-QUARTER-END', title: 'Inflation rate, United States', units: CPI_M, source: 'U.S. Bureau of Labor Statistics, via FRED (CPIAUCNS)', origin: 'fred-api', start: '2007-Q1', kind: 'fred-cpi', id: 'CPIAUCNS' }, CPI),
  'cpi-ea': Object.assign({ file: 'inflation-ea.json', series: 'EUROSTAT-HICP-YOY-QUARTER-END', title: 'Inflation rate, euro area', units: CPI_M.replace('consumer price index', 'harmonized consumer price index'), source: 'Eurostat, via FRED (CP0000EZCCM086NEST)', origin: 'fred-api', start: '2007-Q1', kind: 'fred-cpi', id: 'CP0000EZCCM086NEST' }, CPI),
  'cpi-au': Object.assign({ file: 'inflation-au.json', series: 'ABS-CPI-QUARTERLY-YOY', title: 'Inflation rate, Australia', units: 'Annual % change in the quarterly consumer price index from the same quarter a year earlier', source: 'Australian Bureau of Statistics, Consumer Price Index', origin: 'rba-api', start: '2007-Q1', kind: 'rba', table: 'g1', id: 'GCPIAGYP' }, CPI),
  'cpi-cn': Object.assign({ file: 'inflation-cn.json', series: 'NBS-CPI-YOY-QUARTER-END', title: 'Inflation rate, China', units: CPI_M, source: 'National Bureau of Statistics of China', origin: 'manual', start: '2007-Q1', kind: 'manual', lag: 40 }, CPI)
};
const CONF = CONFS[KEY];

const FILE = process.env.GI_FILE || (CONF && path.join(__dirname, '..', 'data', CONF.file));
function urlFor() {
  if (process.env.GI_URL) return process.env.GI_URL.replace('{key}', KEY);   // for testing against a pretend service
  if (CONF.kind === 'fred-gdp') return 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=' + CONF.id + '&cosd=2005-10-01';
  if (CONF.kind === 'fred-cpi') return 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=' + CONF.id + '&cosd=2005-12-01';
  return 'https://www.rba.gov.au/statistics/tables/csv/' + CONF.table + '-data.csv';
}

async function get(url, what, parse) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; growth-inflation-data-update)', 'Accept': 'text/csv,*/*' }, signal: ctl.signal });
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

// ---- FRED: two columns, a date and a figure. Returns Map 'YYYY-MM' -> number | null ----
function parseFred(text) {
  if (/^\s*</.test(text)) throw new Error('FRED answered with a web page, not data');
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('the FRED answer has no rows');
  const head = rows[0].map((h) => h.trim());
  if (head.length < 2 || head[1].toUpperCase() !== CONF.id) throw new Error('FRED did not return series ' + CONF.id + ' (columns: ' + head.join(' | ') + ')');
  const map = new Map();
  for (const r of rows.slice(1)) {
    const m = /^(\d{4})-(\d{2})-\d{2}$/.exec((r[0] || '').trim());
    if (!m) continue;
    const v = (r[1] || '').trim();
    map.set(m[1] + '-' + m[2], /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : null);
  }
  if (!map.size) throw new Error('no figures came back');
  return map;
}

function yoyMap(lev) {
  const out = new Map();
  for (const [q, v] of lev) { const p = lev.get(q - 4); if (p === undefined || !(p > 0) || !(v > 0)) continue; out.set(q, r1(100 * (v / p - 1))); }
  return out;
}
function fredGdp(text) {
  const lev = new Map();
  for (const [k, v] of parseFred(text)) {
    const mo = Number(k.slice(5, 7));
    if ((mo - 1) % 3 !== 0) throw new Error('the series is not quarterly (found ' + k + ')');
    if (v !== null) lev.set(Number(k.slice(0, 4)) * 4 + (mo - 1) / 3, v);
  }
  return yoyMap(lev);
}
function fredCpi(text) {
  const lev = new Map();
  for (const [k, v] of parseFred(text)) {
    const mo = Number(k.slice(5, 7));
    if (mo % 3 !== 0 || v === null) continue;     // only March, June, September and December count
    lev.set(Number(k.slice(0, 4)) * 4 + mo / 3 - 1, v);
  }
  return yoyMap(lev);
}

// ---- Reserve Bank of Australia statistical table (CSV with a "Series ID" row). Returns Map quarter -> number ----
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function rbaDate(s) {
  s = String(s || '').trim(); let m;
  if ((m = /^(?:\d{1,2}[-\/ ])?([A-Za-z]{3})[a-z]*[-\/ ](\d{4})$/.exec(s)) && MON[m[1].toLowerCase()]) return [Number(m[2]), MON[m[1].toLowerCase()]];
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) return [Number(m[3]), Number(m[2])];
  if ((m = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(s))) return [Number(m[1]), Number(m[2])];
  return null;
}
function parseRba(text) {
  if (/^\s*</.test(text)) throw new Error('the RBA answered with a web page, not data');
  const rows = parseCsv(text);
  const si = rows.findIndex((r) => /^series id$/i.test((r[0] || '').trim()));
  if (si < 0) throw new Error('the RBA table has no "Series ID" row');
  const ci = rows[si].findIndex((c, i) => i > 0 && c.trim() === CONF.id);
  if (ci < 0) throw new Error('series ' + CONF.id + ' is not in the RBA table');
  const meta = (name) => rows.slice(0, si).find((r) => new RegExp('^' + name + '$', 'i').test((r[0] || '').trim()));
  const units = meta('units'), freq = meta('frequency');
  if (units && !/per cent|%/i.test(units[ci] || '')) throw new Error('the RBA table does not give ' + CONF.id + ' in per cent (it says "' + (units[ci] || '') + '")');
  if (freq && !/quarter/i.test(freq[ci] || '')) throw new Error('the RBA series ' + CONF.id + ' is not quarterly (it says "' + (freq[ci] || '') + '")');
  const map = new Map();
  for (const r of rows.slice(si + 1)) {
    const d = rbaDate(r[0]); if (!d || d[1] % 3 !== 0) continue;
    const v = (r[ci] || '').trim(); if (!/^-?\d+(\.\d+)?$/.test(v)) continue;
    map.set(d[0] * 4 + d[1] / 3 - 1, r1(Number(v)));
  }
  if (!map.size) throw new Error('no quarterly figures came back');
  return map;
}

// ---- typed in by hand ----
function manualEntry() {
  if (M_SERIES !== KEY || (!M_QUARTER && !M_VALUE)) return null;
  if (!/^\d{4}-Q[1-4]$/.test(M_QUARTER) || !/^-?\d+(\.\d)?$/.test(M_VALUE)) throw new Error('the quarter must look like 2026-Q4 and the figure like 4.5 (one decimal place)');
  return new Map([[qNo(M_QUARTER), r1(Number(M_VALUE))]]);
}

// ---- shared ----
function build(fetched, old) {
  const map = new Map();
  if (old && Array.isArray(old.values) && /^\d{4}-Q[1-4]$/.test(old.first || '')) old.values.forEach((v, i) => map.set(qNo(old.first) + i, v));
  for (const [q, v] of fetched) if (q >= qNo(CONF.start)) map.set(q, v);
  const keys = [...map.keys()].sort((a, b) => a - b);
  if (!keys.length) throw new Error('no usable quarters');
  const values = [];
  for (let q = qNo(CONF.start); q <= keys[keys.length - 1]; q++) {
    if (!map.has(q)) throw new Error('there is no figure for ' + qKey(q));
    values.push(map.get(q));
  }
  return { first: CONF.start, values };
}

function check(next, old, fetched, manual) {
  const v = next.values;
  if (v.length < CONF.min) throw new Error('too few quarters (' + v.length + ')');
  if (v.some((x) => typeof x !== 'number' || !isFinite(x))) throw new Error('a figure is missing or is not a number');
  if (v.some((x) => x < CONF.lo || x > CONF.hi)) throw new Error('a figure is outside ' + CONF.lo + ' to ' + CONF.hi);
  v.forEach((x, i) => { if (i > 0 && Math.abs(x - v[i - 1]) > CONF.step + 1e-9) throw new Error('a jump of more than ' + CONF.step + ' points between ' + qKey(qNo(next.first) + i - 1) + ' and ' + qKey(qNo(next.first) + i)); });
  const newest = Math.max(...fetched.keys());
  if (newest > todayQ() - 1) throw new Error('the answer has a quarter that has not ended yet (' + qKey(newest) + ')');
  if (old && Array.isArray(old.values) && /^\d{4}-Q[1-4]$/.test(old.first || '')) {
    const oldLast = qNo(old.first) + old.values.length - 1, newLast = qNo(next.first) + v.length - 1;
    if (newLast < oldLast) throw new Error('the new data end earlier than the data already stored');
    if (newLast > oldLast + (manual ? 1 : 2)) throw new Error('the figure is more than ' + (manual ? 'one quarter' : 'two quarters') + ' ahead of the stored data');
    if (!FORCE && !manual) old.values.forEach((x, i) => {
      const w = v[qNo(old.first) + i - qNo(next.first)];
      if (typeof x === 'number' && typeof w === 'number' && Math.abs(w - x) > CONF.rev + 1e-9) throw new Error('a stored figure (' + qKey(qNo(old.first) + i) + ': ' + x + ') would change to ' + w + '; not trusting this answer (if the change is real, run the workflow by hand with "force" ticked)');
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
function readOld() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return null; } }
const lastQ = (o) => (o && Array.isArray(o.values) && /^\d{4}-Q[1-4]$/.test(o.first || '')) ? qNo(o.first) + o.values.length - 1 : -1;

// For the two typed-in series: the newest quarter that should be in the file by now.
function expectedQ() {
  let q = todayQ() - 1;
  while (q > 0 && day(TODAY) < qEnd(q) + CONF.lag) q--;
  return q;
}
function overdueCheck(old) {
  const want = expectedQ(), have = lastQ(old);
  if (have >= want) { console.log(CONF.title + ' is typed in by hand. The file is up to date (latest quarter ' + qKey(have) + '). Nothing to do.'); return; }
  console.log('::error::' + CONF.title + ': the figure for ' + qKey(want) + ' should be out by now, and the file ends at ' + (have < 0 ? 'nothing' : qKey(have)) + '. Add it: Actions tab, "Update growth and inflation data", "Run workflow", series ' + KEY + ', quarter ' + qKey(want) + '.');
  process.exit(1);
}

async function main() {
  if (!CONF) throw new Error('say which series: node scripts/update-growth-inflation.js gdp-us   (gdp-us, gdp-cn, gdp-au, gdp-ea, cpi-us, cpi-cn, cpi-au or cpi-ea)');
  if (typeof fetch !== 'function') throw new Error('this version of Node has no fetch; use Node 18 or newer');
  const old = readOld();
  let fetched = manualEntry(), origin = CONF.origin, manual = false;
  if (fetched) { manual = true; origin = 'manual'; console.log('Adding ' + M_QUARTER + ' = ' + M_VALUE + ' by hand.'); }
  else if (CONF.kind === 'manual') { overdueCheck(old); return; }
  else {
    console.log('Asking ' + (CONF.kind === 'rba' ? 'the Reserve Bank of Australia' : 'FRED') + ' for ' + CONF.title);
    fetched = await get(urlFor(), CONF.kind === 'rba' ? 'RBA' : 'FRED', CONF.kind === 'fred-gdp' ? fredGdp : CONF.kind === 'fred-cpi' ? fredCpi : parseRba);
  }
  const next = build(fetched, old);
  check(next, old, fetched, manual);
  const same = old && old.first === next.first && JSON.stringify(old.values) === JSON.stringify(next.values);
  if (same && !manual && /^\d{4}-\d{2}-\d{2}$/.test(old.retrieved || '') && day(TODAY) - day(old.retrieved) < STAMP_DAYS) {
    console.log('No change since ' + old.retrieved + '; file left as it is.');
    return;
  }
  if (same && manual) { console.log('That quarter is already in the file with that figure; nothing to change.'); return; }
  const out = { series: CONF.series, title: CONF.title, units: CONF.units, source: CONF.source, origin, retrieved: TODAY, first: next.first, values: next.values };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, render(out));
  console.log((same ? 'Same figures; refreshed the retrieved date to ' : 'New or revised figures; saved with retrieved date ') + TODAY + '. Latest figure: ' + qKey(lastQ(next)) + ' = ' + next.values[next.values.length - 1]);
}

main().catch((e) => {
  console.log('::warning::Could not update "' + (CONF ? CONF.title : KEY) + '": ' + e.message);
  if (!CONF) process.exit(1);
  if (M_SERIES === KEY && (M_QUARTER || M_VALUE)) { console.log('::error::The figure typed in by hand was not saved: ' + e.message); process.exit(1); }
  const old = readOld();
  if (!old || !/^\d{4}-\d{2}-\d{2}$/.test(old.retrieved || '')) { console.log('::error::There is no usable data file yet.'); process.exit(1); }
  if (CONF.kind === 'manual') { overdueCheck(old); process.exit(0); }
  const age = day(TODAY) - day(old.retrieved);
  if (age > STALE_DAYS) { console.log('::error::"' + CONF.title + '" has not been updated for ' + age + ' days.'); process.exit(1); }
  console.log('The file from ' + old.retrieved + ' stays in place (' + age + ' days old). Will try again at the next run.');
  process.exit(0);
});
