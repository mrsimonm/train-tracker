// Train Tracker proxy (Cloudflare Worker, no dependencies).
// GRAPP (Správa železnic) sends no CORS headers, so a web page can't read it
// directly. This worker reads it server-side and returns a small JSON.
//
//   GET /train?number=123&date=2027-01-31
//
// Each train is cached for 45 s, so many viewers still mean few GRAPP requests.

const GRAPP = 'https://grapp.spravazeleznic.cz';
const TRAIN_TTL = 45_000;
const LIST_TTL = 45_000;
const SESSION_TTL = 10 * 60_000;
const TIMEOUT = 12_000;
const DAY = 1440;

// Used only if the lists can't be read from the GRAPP home page.
const FALLBACK_CARRIERS = ['991919', '992230', '992719', '991687', '993030', '990010', '993188', '993246', '993386', '993295', '991950', '992693', '991638', '991976', '993089', '993162', '991257', '992636', '546001', '991935', '991562', '993444', '993303', '991026', '991125', '993345', '992644', '992842', '991927', '993170', '991810', '994376', '993337', '993204', '542005', '993436'];
const FALLBACK_KINDS = ['LE', 'Ex', 'Sp', 'rj', 'TL', 'EC', 'SC', 'AEx', 'Os', 'Rx', 'TLX', 'IC', 'EN', 'R', 'RJ', 'NJ', 'LET', 'ES'];
const FALLBACK_DELAYS = ['0', '60', '5', '61', '15', '-1', '30'];

// ---------- tiny HTML reader ----------

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, kids: [], parent: null };
  const clean = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '');
  const re = /<(\/?)([a-z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+|<)/gi;
  let node = root;
  for (const m of clean.matchAll(re)) {
    if (m[4] !== undefined) { node.kids.push(decode(m[4])); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      let up = node;
      while (up !== root && up.tag !== tag) up = up.parent;
      if (up !== root) node = up.parent;
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([^\s=\/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '');
    }
    const el = { tag, attrs, kids: [], parent: node };
    node.kids.push(el);
    if (!VOID.has(tag) && !/\/\s*$/.test(m[3])) node = el;
  }
  return root;
}

const elements = (n) => n.kids.filter((k) => typeof k !== 'string');
const hasClass = (n, c) => (n.attrs.class || '').split(/\s+/).includes(c);
const rawText = (n) => (typeof n === 'string' ? n : n.kids.map(rawText).join(' '));
const text = (n) => rawText(n).replace(/\s+/g, ' ').trim();
function findAll(n, test, out = []) {
  for (const k of elements(n)) { if (test(k)) out.push(k); findAll(k, test, out); }
  return out;
}
const byClass = (n, c) => findAll(n, (k) => hasClass(k, c));

// ---------- time ----------

const PRAGUE = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Prague', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function pragueParts(ms) {
  const p = Object.fromEntries(PRAGUE.formatToParts(ms).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
export const pragueDate = (ms) => pragueParts(ms).date;

// Minutes after midnight (may exceed 1440) of a Prague calendar day -> epoch ms.
export function pragueToEpoch(date, minutes) {
  const wall = Date.parse(`${date}T00:00:00Z`) + minutes * 60_000;
  let t = wall - 3600_000;
  for (let i = 0; i < 2; i++) {
    const p = pragueParts(t);
    t += wall - (Date.parse(`${p.date}T00:00:00Z`) + p.min * 60_000);
  }
  return t;
}
const shiftDate = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400_000).toISOString().slice(0, 10);

const toMin = (s) => {
  const m = /^\(?\s*(\d{1,2}):(\d{2})\s*\)?$/.exec(s || '');
  return m ? +m[1] * 60 + +m[2] : null;
};

// ---------- GRAPP pages ----------

export function parseIndex(html) {
  const doc = parseHtml(html);
  const input = findAll(doc, (n) => n.tag === 'input' && n.attrs.id === 'token')[0];
  const values = (c) => byClass(doc, c).map((n) => n.attrs.value).filter(Boolean);
  return {
    token: input?.attrs.value || '',
    carriers: values('carrierCB'), kinds: values('publicKindOfTrainCB'), delays: values('delayCB'),
  };
}

export function parseMain(html) {
  const doc = parseHtml(html);
  const info = {};
  for (const row of byClass(doc, 'row')) {
    const cols = elements(row);
    if (cols.length === 2) info[text(cols[0]).toLowerCase().replace(/:$/, '').trim()] = text(cols[1]);
  }
  const pick = (...labels) => {
    for (const l of labels) {
      const key = Object.keys(info).find((k) => k === l) ?? Object.keys(info).find((k) => k.includes(l));
      if (key && info[key]) return info[key];
    }
    return null;
  };
  const minutes = (s) => { const m = /\d+/.exec(s || ''); return m ? +m[0] : s === '-' ? 0 : null; };
  const late = minutes(pick('zpoždění'));
  const early = minutes(pick('náskok'));
  const note = [...byClass(doc, 'standbyTitle'), ...byClass(doc, 'originalTitle')][0];
  return {
    known: Object.keys(info).length > 0,
    delay: late || (early ? -early : late ?? early),
    last: pick('potvrzená stanice', 'poslední známá poloha'),
    from: pick('výchozí stanice'),
    to: pick('cílová stanice'),
    note: note ? text(note).replace(/\|/g, '').trim() || null : null,
  };
}

export function parseRoute(html) {
  const doc = parseHtml(html);
  const route = byClass(doc, 'route')[0];
  if (!route) return null;
  const stops = [];
  let current = -1;
  for (const row of byClass(route, 'row')) {
    const first = elements(row)[0];
    if (!first) continue;
    const link = findAll(first, (n) => n.tag === 'a')[0];
    const name = text(link && text(link) ? link : first).replace(/ z$/, ''); // z = request stop
    const isTime = (s) => s === '' || toMin(s) !== null;
    // Each time is in the page twice; hidden-lg marks the copy for phones.
    const wide = { kids: elements(row).filter((n) => !hasClass(n, 'hidden-lg')) };
    const spans = findAll(wide, (n) => n.tag === 'span' && n.attrs.id !== 'currentStation')
      .filter((n) => !elements(n).length && isTime(text(n))).map(text);
    // Order in GRAPP: arrival (planned arrival) departure (planned departure)
    if (!name || !spans.some((s) => toMin(s) !== null)) continue;
    let cells = spans.slice(0, 4);
    if (spans.length < 4) {
      const pair = spans.slice(0, 2);
      cells = stops.length ? [...pair, '', ''] : ['', '', ...pair];
    }
    const [arr, planArr, dep, planDep] = cells.map(toMin);
    if (findAll(row, (n) => n.attrs.id === 'currentStation').length) current = stops.length;
    stops.push({ name, arr, planArr, dep, planDep });
  }
  return stops.length > 1 ? { stops, current } : null;
}

// GRAPP gives only HH:MM. Unroll midnights, then pick the calendar day that
// puts the train's present position closest to now.
export function dateRoute({ stops, current }, delay, now) {
  let prev = null;
  let offset = 0;
  const roll = (m) => {
    if (m === null) return null;
    if (prev !== null && m + offset < prev - DAY / 2) offset += DAY;
    prev = m + offset;
    return prev;
  };
  const near = (real, plan) => {
    if (real === null) return null;
    if (plan === null) return real;
    const d = (((real - plan) % DAY) + DAY) % DAY;
    return plan + (d >= DAY / 2 ? d - DAY : d);
  };
  const rows = stops.map((s) => {
    const planArr = roll(s.planArr ?? s.arr);
    const planDep = roll(s.planDep ?? s.dep);
    return { name: s.name, planArr, planDep, arr: near(s.arr, planArr), dep: near(s.dep, planDep) };
  });
  const at = rows[Math.max(current, 0)];
  const anchor = (at.planDep ?? at.planArr) + (delay || 0);
  const today = pragueDate(now);
  const start = [-2, -1, 0, 1].map((d) => shiftDate(today, d))
    .map((d) => [Math.abs(pragueToEpoch(d, anchor) - now), d])
    .sort((a, b) => a[0] - b[0])[0][1];
  const ms = (m) => (m === null ? null : pragueToEpoch(start, m));
  const firstDep = rows[0].planDep ?? rows[0].planArr;
  return {
    date: shiftDate(start, Math.floor(firstDep / DAY)),
    stops: rows.map((r) => ({ name: r.name, planArr: ms(r.planArr), arr: ms(r.arr), planDep: ms(r.planDep), dep: ms(r.dep) })),
  };
}

export function summarize({ title, gps, main, route, now }) {
  const [kind, number, ...rest] = title.trim().split(/\s+/);
  const out = {
    ok: true, train: `${kind} ${number}`, name: rest.join(' ') || null,
    status: 'running', date: null, from: main.from, to: main.to,
    delay: main.delay, note: main.note, last: main.last, lastAt: null, arrivalAt: null,
    plannedDeparture: null, plannedArrival: null, expectedArrival: null,
    gps, fetchedAt: now,
  };
  if (!route) return out;
  const { stops, date } = dateRoute(route, main.delay, now);
  const first = stops[0];
  const end = stops[stops.length - 1];
  const here = stops[route.current];
  out.date = date;
  // GRAPP times cover only the Czech part; international trains end at the border.
  out.from ??= first.name;
  out.to ??= end.name;
  out.arrivalAt = end.name;
  out.plannedDeparture = first.planDep;
  out.plannedArrival = end.planArr;
  if (here) {
    const departed = here.dep !== null && here.dep <= now;
    out.last = here.name;
    out.lastAt = departed ? here.dep : here.arr ?? here.dep;
    if (out.delay === null) {
      const [real, plan] = departed ? [here.dep, here.planDep] : [here.arr, here.planArr];
      if (real !== null && plan !== null) out.delay = Math.round((real - plan) / 60_000);
    }
  }
  const late = (out.delay || 0) * 60_000;
  out.expectedArrival = end.arr ?? (end.planArr === null ? null : end.planArr + late);
  if (route.current === stops.length - 1) out.status = out.to === end.name ? 'arrived' : 'left';
  else if (route.current <= 0 && first.planDep !== null && now < (first.dep ?? first.planDep + late)) out.status = out.from === first.name ? 'waiting' : 'abroad';
  return out;
}

// ---------- talking to GRAPP ----------

class GrappError extends Error {}

let session = null;
let list = null;
const memory = new Map();

async function get(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new GrappError(`GRAPP HTTP ${res.status}`);
  return res;
}

async function getSession(now) {
  if (session && now - session.at < SESSION_TTL) return session;
  const res = await get(`${GRAPP}/`, { headers: { Accept: 'text/html' } });
  const cookies = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]);
  const page = parseIndex(await res.text());
  if (!page.token) throw new GrappError('GRAPP token not found');
  session = { ...page, at: now, cookie: [...cookies, 'GRAPP_TechnicalCookieName=1'].join('; ') };
  return session;
}

const headers = (s) => ({ Cookie: s.cookie, 'X-Requested-With': 'XMLHttpRequest', Origin: GRAPP, Referer: `${GRAPP}/` });
const orElse = (a, b) => (a.length ? a : b);

async function getList(now) {
  if (list && now - list.at < LIST_TTL) return list.trains;
  const s = await getSession(now);
  const res = await get(`${GRAPP}/post/trains/GetTrainsWithFilter/${s.token}`, {
    method: 'POST',
    headers: { ...headers(s), 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({
      CarrierCode: [...new Set([...orElse(s.carriers, FALLBACK_CARRIERS), 'f_o_r_e_i_g_n'])],
      PublicKindOfTrain: orElse(s.kinds, FALLBACK_KINDS),
      FreightKindOfTrain: [], KindOfExtraordinary: [], TrainRunning: false, PMD: false,
      TrainNoChange: 0, TrainOutOfOrder: false, Delay: orElse(s.delays, FALLBACK_DELAYS),
      DelayMin: -99999, DelayMax: -99999, SearchByTrainNumber: true, SearchByTrainName: true,
      SearchByTRID: false, SearchByVehicleNumber: false, SearchTextType: '0', SearchPhrase: '',
      SelectedTrain: -1, RequestedBy: -1, OrderedBy: '', UnRestriction: true, PlRestriction: true,
    }),
  });
  const data = await res.json();
  // An expired session answers with an empty list, never a real "no trains".
  if (!Array.isArray(data.Trains) || !data.Trains.length) throw new GrappError('GRAPP returned no trains');
  list = { at: now, trains: data.Trains };
  return list.trains;
}

const page = async (s, path, id, now) =>
  (await get(`${GRAPP}/OneTrain/${path}/${s.token}?trainId=${id}&_=${now}`, { headers: headers(s) })).text();

async function lookup(number, date, now) {
  const trains = await getList(now);
  const s = await getSession(now);
  const hits = trains.filter((t) => String(t.Title).trim().split(/\s+/)[1] === number).slice(0, 3);
  let otherDate = null;
  for (const t of hits) {
    const [mainHtml, routeHtml] = await Promise.all([
      page(s, 'MainInfo', t.Id, now), page(s, 'RouteInfo', t.Id, now).catch(() => ''),
    ]);
    const main = parseMain(mainHtml);
    const route = parseRoute(routeHtml);
    if (!main.known && !route) throw new GrappError('GRAPP page not understood');
    const gps = Array.isArray(t.GPS) && t.GPS.every(Number.isFinite) ? { lat: t.GPS[0], lon: t.GPS[1] } : null;
    const out = summarize({ title: t.Title, gps, main, route, now });
    if (!out.date || out.date === date) return out;
    otherDate = out.date;
  }
  return { ok: false, error: 'not_found', otherDate, fetchedAt: now };
}

async function lookupWithRetry(number, date, now) {
  try {
    return await lookup(number, date, now);
  } catch (e) {
    session = null; // token or cookie may have expired: try once with a new one
    list = null;
    return lookup(number, date, now);
  }
}

// ---------- HTTP ----------

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' };
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET') return json({ ok: false, error: 'method' }, 405);
    const url = new URL(request.url);
    if (url.pathname === '/') return json({ ok: true, service: 'train-tracker-proxy' });
    if (url.pathname !== '/train') return json({ ok: false, error: 'path' }, 404);

    const now = Date.now();
    const today = pragueDate(now);
    const number = url.searchParams.get('number') || '';
    const date = url.searchParams.get('date') || today;
    if (!/^\d{1,6}$/.test(number)) return json({ ok: false, error: 'number' }, 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return json({ ok: false, error: 'date' }, 400);
    // GRAPP only knows trains running now; yesterday stays for night trains.
    if (date < shiftDate(today, -1) || date > shiftDate(today, 1)) return json({ ok: false, error: 'date_range', fetchedAt: now });

    const key = `${+number}|${date}`;
    // Only finished results are shared: Workers can't await another request's promise.
    const hit = memory.get(key);
    if (hit && now - hit.at < TRAIN_TTL) return json(hit.body);
    try {
      const body = await lookupWithRetry(String(+number), date, now);
      memory.set(key, { at: now, body });
      if (memory.size > 500) memory.delete(memory.keys().next().value);
      return json(body);
    } catch (e) {
      console.error(e);
      return json({ ok: false, error: 'upstream' }, 502);
    }
  },
};
