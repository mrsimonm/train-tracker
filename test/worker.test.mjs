// node --test test/     (made-up train, no network)
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { parseIndex, parseMain, parseRoute, summarize, pragueToEpoch, pragueDate } from '../worker.js';

// Like GRAPP: every time is there twice, once for wide screens and once for phones.
const cell = (t, p) => (t ? `<div class="hidden-xs"><span class="delayTo5_text"> ${t} </span></div><div class="hidden-xs"><span class="timeTT"> (${p}) </span></div>
 <div class="hidden-lg col-xs-2"><span class="delayTo5_text"> ${t} </span><span class="timeTT"> (${p}) </span></div>` : '<div>&nbsp;</div>');
const row = (name, a, pa, d, pd, here = false) => `<div class="row"><div class="col-4 bold"><a href="#">${name}</a></div>
 <div class="col-1"/><div>${here ? '<span id="currentStation"></span>' : ''}</div>
 ${cell(a, pa)}${cell(d, pd)}</div>`;
const routeHtml = (here) => `<div class="routeHeader"><div>x</div></div><div class="route">
${row('Alfa', '', '', '22:10', '22:00', here === 0)}
${row('Beta &amp; Gama', '23:40', '23:30', '23:45', '23:35', here === 1)}
${row('Delta', '0:40', '0:30', '', '', here === 2)}</div>`;
const mainHtml = (label, value) => `<div class="content"><div class="row"><div class="col-6">potvrzená stanice</div><div class="col-6">Alfa</div></div>
<div class="row"><div class="col-6">${label}</div><div class="col-6">${value}</div></div></div>`;
const at = (d, h, m) => pragueToEpoch(d, h * 60 + m);
const sum = (here, now) => summarize({ title: 'IC 99999 ', gps: null, now, main: parseMain(mainHtml('zpoždění', '10 min')), route: parseRoute(routeHtml(here)) });

test('Prague time in winter, summer and across a DST change', () => {
  assert.equal(new Date(at('2027-01-10', 12, 0)).toISOString(), '2027-01-10T11:00:00.000Z');
  assert.equal(new Date(at('2027-07-10', 12, 0)).toISOString(), '2027-07-10T10:00:00.000Z');
  assert.equal(new Date(at('2027-03-28', 12, 0)).toISOString(), '2027-03-28T10:00:00.000Z');
});
test('index page', () => {
  const p = parseIndex('<input type="hidden" id="token" value="abc"><input class="carrierCB x" value="1">');
  assert.equal(p.token, 'abc'); assert.deepEqual(p.carriers, ['1']);
});
test('delay, early running and on time', () => {
  assert.equal(parseMain(mainHtml('zpoždění', '12 min')).delay, 12);
  assert.equal(parseMain(mainHtml('náskok', '3 min')).delay, -3);
  assert.equal(parseMain(mainHtml('zpoždění', '-')).delay, 0);
  assert.equal(parseMain(mainHtml('jiné', 'x')).delay, null);
});
test('running over midnight', () => {
  const s = sum(1, at('2027-01-10', 23, 50));
  assert.equal(s.status, 'running'); assert.equal(s.date, '2027-01-10');
  assert.equal(s.last, 'Beta & Gama'); assert.equal(s.lastAt, at('2027-01-10', 23, 45));
  assert.equal(s.expectedArrival, at('2027-01-11', 0, 40)); assert.equal(s.plannedArrival, at('2027-01-11', 0, 30));
});
test('same train seen after midnight keeps its start date', () => {
  assert.equal(sum(1, at('2027-01-11', 0, 20)).date, '2027-01-10');
});
test('waiting and arrived', () => {
  assert.equal(sum(0, at('2027-01-10', 21, 0)).status, 'waiting');
  assert.equal(sum(2, at('2027-01-11', 0, 45)).status, 'arrived');
});
test('international train: arrival is the border, not the destination', () => {
  const main = { ...parseMain(mainHtml('zpoždění', '-')), from: 'Alfa', to: 'Wien Hbf' };
  const s = (here) => summarize({ title: 'EC 1', gps: null, now: at('2027-01-11', 0, 45), main, route: parseRoute(routeHtml(here)) });
  assert.equal(s(1).to, 'Wien Hbf'); assert.equal(s(1).arrivalAt, 'Delta'); assert.equal(s(2).status, 'left');
});
test('worker: finds the train, caches, renews an expired session, checks input', async () => {
  const now = Date.now();
  const calls = [];
  let empty = true;
  const real = globalThis.fetch;
  globalThis.fetch = async (u) => {
    calls.push(String(u));
    if (u.endsWith('.cz/')) return new Response('<input id="token" value="tok">', { headers: { 'Set-Cookie': 'ASP.NET_SessionId=s; path=/' } });
    if (u.includes('GetTrains')) { const t = empty ? [] : [{ Id: 1, GPS: [50, 14], Title: 'IC 99999 ' }]; empty = false; return Response.json({ Trains: t }); }
    return new Response(u.includes('MainInfo') ? mainHtml('zpoždění', '10 min') : '<div class="alertTitle">x</div>');
  };
  try {
    const ask = async (q) => { const r = await worker.fetch(new Request(`https://x.test/train?${q}`)); return [r.status, await r.json(), r]; };
    const [st, body, res] = await ask('number=99999');
    assert.equal(st, 200); assert.equal(body.train, 'IC 99999'); assert.equal(body.delay, 10);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
    const n = calls.length; await ask('number=99999'); assert.equal(calls.length, n);
    assert.equal((await ask('number=1'))[1].error, 'not_found');
    assert.equal((await ask('number=abc'))[0], 400);
    assert.equal((await ask('number=1&date=2001-01-01'))[1].error, 'date_range');
    assert.match(pragueDate(now), /^\d{4}-\d\d-\d\d$/);
  } finally { globalThis.fetch = real; }
});
