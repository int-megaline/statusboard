// Megaline statusboard — 선박 현황(VesselLink Smart Fleet Watch) 자동 수집기
// GitHub Actions에서 실행 → data/vessel.json 갱신
// 로그인 정보는 저장소 Secrets(VESSELLINK_EMAIL / VESSELLINK_PASSWORD)로만 전달 — 로그·파일에 남기지 않음
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const OUT = new URL('../data/vessel.json', import.meta.url);
const SITE = 'https://vessellink.com/#/';
const EMAIL = process.env.VESSELLINK_EMAIL, PASS = process.env.VESSELLINK_PASSWORD;
const DEBUG_DIR = process.env.VESSEL_DEBUG_DIR || ''; // 실패 시 스크린샷 저장 위치(Actions 아티팩트용)
const CONDS = ['IN PORT', 'UNDERWAY', 'AT SEA', 'STOPPAGE', 'ANCHORAGE', 'DRIFTING', 'ETC'];

// 선박 제원 (VesselLink Ship Particular, 2026-12-18 확인) — 변동이 거의 없어 고정값 사용
const PART = {
  'MEGA PASSION': { cs: 'DSQU2', loa: 203, b: 63, dwt: 41448, mcr: 8000 },
  'MEGA TRUST': { cs: 'DSQH4', loa: 148, b: 44, dwt: 19118, mcr: 7800 },
  'PALOS': { cs: 'D7KA', loa: 90, b: 28, dwt: 6209, mcr: 2610 },
  'TAIHAN CONNECTOR': { cs: 'D8FK', loa: 138.35, b: 27.45, dwt: 8347, mcr: null },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const isDT = s => /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(s || '');

/* 선박 선택 목록(SHIP NAME · CONDITION · DEPARTURE · ARRIVAL · PROGRESS · UPDATE) 텍스트 → 선박 배열 */
export function parseList(text) {
  const L = text.split(/[\n\t]+/).map(s => s.trim()).filter(Boolean);
  const ships = [];
  for (let i = 0; i < L.length; i++) {
    const cond = L[i + 2];
    if (!CONDS.includes((cond || '').toUpperCase())) continue;
    const [n, type, , dp, dt, ap, at, prog, upd] = L.slice(i, i + 9);
    if (!isDT(dt) || !isDT(at)) continue;
    ships.push({ n, type, cond: cond.toUpperCase(), dep: { p: dp, t: dt.slice(0, 16) }, arr: { p: ap, t: at.slice(0, 16) },
      prog: Number(String(prog).replace(/[^\d.]/g, '')) || 0, upd: isDT(upd) ? upd.slice(0, 16) : null });
    i += 8;
  }
  return ships;
}

/* 상단 정보바 텍스트 → 속력·위치 */
export function parseBar(text) {
  const t = text.replace(/\s+/g, ' ');
  const spd = t.match(/SPEED\s*([\d.]+)\s*kn/i);
  const lat = t.match(/LAT\s*(\d+°[\d.]+′\s*[NS])/), lon = t.match(/LON\s*(\d+°[\d.]+′\s*[EW])/);
  const sat = t.match(/\(SATELLITE\)\s*(\d{4}-\d\d-\d\d \d\d:\d\d)/) || t.match(/LAST DATA[^0-9]*(\d{4}-\d\d-\d\d \d\d:\d\d)/);
  return { spd: spd ? Number(spd[1]) : null, pos: lat && lon ? `${lat[1].replace(/\s/g, '')} ${lon[1].replace(/\s/g, '')}` : null, posAt: sat ? sat[1] : null };
}

async function shot(page, name) {
  if (!DEBUG_DIR) return;
  try { await mkdir(DEBUG_DIR, { recursive: true }); await page.screenshot({ path: `${DEBUG_DIR}/${name}.png` }); } catch {}
}

async function fillLogin(p) {
  // VesselLink 자체 로그인 카드 또는 Microsoft(ciamlogin) 로그인 화면 공통 처리
  const email = p.locator('input[type=email]:visible, input[name*=mail i]:visible, input[id*=mail i]:visible, input[placeholder*=mail i]:visible, input[name=username]:visible').first();
  const pass = p.locator('input[type=password]:visible').first();
  let acted = false;
  if (await email.count()) { await email.fill(EMAIL); acted = true; }
  if (await pass.count()) { await pass.fill(PASS); acted = true; }
  if (!acted) return false;
  const btn = p.locator('button:visible, input[type=submit]:visible, a:visible')
    .filter({ hasText: /log ?in|sign ?in|next|continue|로그인|다음/i }).first();
  if (await btn.count()) await btn.click().catch(() => {});
  else await (await pass.count() ? pass : email).press('Enter').catch(() => {});
  return true;
}

const fleetReady = p => p.locator('text=/TOTAL/').first().isVisible().catch(() => false);

async function login(page, ctx) {
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(6000);
  for (let i = 0; i < 6; i++) {
    if (await fleetReady(page)) return;
    const pages = ctx.pages();
    let acted = false;
    for (const p of pages) acted = (await fillLogin(p).catch(() => false)) || acted;
    await sleep(acted ? 9000 : 4000);
  }
  if (!(await fleetReady(page))) { await shot(page, 'login-failed'); throw new Error('로그인 실패 — 계정 정보·인증(MFA) 여부 확인 필요'); }
}

async function barText(page) {
  return page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => {
    const r = e.getBoundingClientRect(); return r.top >= 0 && r.top < 50 && r.width > 600 && r.height < 80;
  }).map(e => e.innerText).sort((a, b) => b.length - a.length)[0] || '');
}

/* 선박 선택 패널 한 행 → 선박 (예: "MEGA TRUST OTHER UNDERWAY Gohyeon/Geoje 2026-12-14 07:30 Rongcheng 2026-12-16 08:30 100 % 2026-12-18 11:50") */
const DT = '(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d)(?::\\d\\d)?';
const ROW = new RegExp(`^(.+?) (\\S+) (${CONDS.join('|')}) (.+?) ${DT} (.+?) ${DT} (\\d+(?:\\.\\d+)?) ?%(?: ${DT})?`, 'i');
export function parseRow(text) {
  const m = String(text).replace(/\s+/g, ' ').trim().match(ROW);
  if (!m) return null;
  return { n: m[1], type: m[2], cond: m[3].toUpperCase(), dep: { p: m[4], t: m[5] }, arr: { p: m[6], t: m[7] }, prog: Number(m[8]), upd: m[9] || null };
}

const ROWS = '.ship-select-panel-content .table-ship-select.list .ship-list';
async function openSelector(page) {
  // 상단 선박명(▾, .ship-select-collapse-btn) → 선박 선택 패널
  for (let k = 0; k < 3; k++) {
    const rows = page.locator(ROWS);
    if (await rows.first().isVisible().catch(() => false)) return rows;
    await page.locator('.ship-select-collapse-btn').first().click({ timeout: 5000 }).catch(() => {});
    await sleep(2500);
  }
  await shot(page, 'list-missing');
  throw new Error('선박 선택 목록을 찾지 못함 — 화면 구조 변경 가능성');
}
async function readRows(page) {
  const rows = await openSelector(page);
  return (await rows.allInnerTexts()).map(parseRow).filter(Boolean);
}

/* LAST_SHIP_POSITION 응답 → AIS 위치·속력 + AIS 목적지/ETA(차기 일정)
   위성(MVSAT) 값이 더 최근이어도 AIS를 사용 — MVSAT은 선박에 따라 위치·속력 오차가 큼(예: 속력 103kn) */
const LOCODE = { KRKHN: 'Gohyeon/Geoje', CNRCG: 'Rongcheng', KROKP: 'Okpo/Geoje', KRPUS: 'Busan', KRMAS: 'Masan', CNYNT: 'Yantai', 'YANTAI,CHINA': 'Yantai' };
const kst = iso => { const d = new Date(Date.parse(iso) + 9 * 3600e3); return isNaN(d) ? null : d.toISOString().slice(0, 16).replace('T', ' '); };
const dms = (v, p, n) => { const a = Math.abs(v), d = Math.floor(a); return `${d}°${((a - d) * 60).toFixed(3)}′${v >= 0 ? p : n}`; };
const isAis = c => /^AIS/i.test(c.POSITION_TAG || '');
export function fromPos(raw, name) {
  const arr = Array.isArray(raw) ? raw : (raw && Object.values(raw).find(Array.isArray)) || [];
  const cur = arr.flatMap(x => x && Array.isArray(x.CURRENT) ? x.CURRENT : []).filter(c => c && c.SHIP_NAME === name && isFinite(c.LAT) && isFinite(c.LON));
  if (!cur.length) return {};
  const newest = l => l.sort((a, b) => Date.parse(b.TIME_STAMP_UTC) - Date.parse(a.TIME_STAMP_UTC))[0];
  const live = newest(cur.filter(isAis)) || newest(cur.filter(c => c.POSITION_TAG !== 'NOON_REPORT')) || newest(cur);
  const o = { pos: `${dms(live.LAT, 'N', 'S')} ${dms(live.LON, 'E', 'W')}`, lat: +live.LAT.toFixed(5), lon: +live.LON.toFixed(5),
    posAt: kst(live.TIME_STAMP_UTC), posSrc: live.POSITION_TAG, hdg: live.SHIP_HEADING ?? null };
  o.spd = typeof live.SHIP_SPEED === 'number' && live.SHIP_SPEED >= 0 && live.SHIP_SPEED <= 30 ? live.SHIP_SPEED : null; // 비정상 속력 제외
  const ais = cur.find(c => c.DESTINATION && c.ETA);
  if (ais && Date.parse(ais.ETA) > Date.now() - 6 * 3600e3) {
    const code = String(ais.DESTINATION).trim().toUpperCase();
    o.next = { p: LOCODE[code.replace(/\s+/g, '')] || code, code, t: kst(ais.ETA), src: 'AIS' };
  }
  return o;
}

/* 위치·상태를 AIS 기준으로 통일
   - 이번 응답에 AIS 값이 없으면 직전 수집의 AIS 위치를 수신 시각과 함께 유지 (없을 때만 위성 값 사용)
   - 목록의 IN PORT/UNDERWAY는 위성 속력에 좌우되므로 AIS 속력으로 재판정 (VesselLink와 같은 2.0kn 기준) */
export function aisBase(s, pos, prev) {
  const pAis = prev && prev.posSrc === 'AIS' ? prev : null;
  let o = pos;
  if (pos.posSrc !== 'AIS' && pAis) {
    o = { ...(pos.next ? { next: pos.next } : {}) };
    for (const k of ['pos', 'lat', 'lon', 'posAt', 'posSrc', 'hdg', 'spd']) o[k] = pAis[k];
  }
  const r = { ...s, ...o };
  if (r.posSrc === 'AIS' && ['IN PORT', 'UNDERWAY'].includes(r.cond)) r.cond = r.spd != null ? (r.spd < 2 ? 'IN PORT' : 'UNDERWAY') : (pAis && pAis.cond) || r.cond;
  return r;
}

/* 진행 중 항차 보정 — 선박 선택 목록은 '마지막 완료 항차'만 보여 주므로,
   항해 중인 선박은 NOTICES의 PASSAGE_PLAN(출항지·출항시각·목적지·ETA)과 LAST/DEPATURE로 현재 항차를 채움 */
export function applyLeg(s, raw) {
  if (!raw || s.cond === 'IN PORT') return s;
  const lastArr = Date.parse(s.arr.t.replace(' ', 'T') + ':00+09:00');
  const pp = (Array.isArray(raw.notices) ? raw.notices : [])
    .filter(e => e && e.EVENT_TYPE === 'PASSAGE_PLAN' && e.DEPARTURE_PORT_NAME && e.DEPARTURE_TIEM_UTC)
    .sort((a, b) => Date.parse(b.EVENT_TIME_UTC) - Date.parse(a.EVENT_TIME_UTC))[0];
  let leg = null;
  if (pp && Date.parse(pp.DEPARTURE_TIEM_UTC) > lastArr - 3600e3) {
    leg = { dep: { p: pp.DEPARTURE_PORT_NAME, t: kst(pp.DEPARTURE_TIEM_UTC) },
      arr: pp.ARRIVAL_PORT_NAME ? { p: pp.ARRIVAL_PORT_NAME, t: pp.ARRIVAL_TIME_UTC ? kst(pp.ARRIVAL_TIME_UTC) : null } : null, src: 'PASSAGE_PLAN' };
  } else if (raw.dep && raw.dep.beginPortName && raw.dep.beginDateTimeUtc) {
    const iso = raw.dep.beginDateTimeUtc.replace(' ', 'T') + 'Z';
    if (Date.parse(iso) > lastArr - 3600e3) leg = { dep: { p: raw.dep.beginPortName, t: kst(iso) }, arr: null, src: 'DEPARTURE' };
  }
  if (!leg) return s;
  if (!leg.arr && s.next) leg.arr = { p: s.next.p, t: s.next.t };           // 목적지 미입력 시 AIS 목적지·ETA
  if (!leg.arr) leg.arr = { p: '미정', t: null };
  const d0 = Date.parse(leg.dep.t.replace(' ', 'T') + ':00+09:00'), d1 = leg.arr.t ? Date.parse(leg.arr.t.replace(' ', 'T') + ':00+09:00') : NaN;
  const prog = isFinite(d1) && d1 > d0 ? Math.max(0, Math.min(99, Math.round((Date.now() - d0) / (d1 - d0) * 100))) : 0;
  return { ...s, prev: { dep: s.dep, arr: s.arr }, dep: leg.dep, arr: leg.arr, eta: true, prog, legSrc: leg.src };
}

/* 출항 감지 보정 — VesselLink에 현재 항차의 출항 기록·PASSAGE_PLAN이 모두 없을 때 사용.
   직전 수집(prev)과 비교해 정박→항해 전환 시점을 출항(추정)으로, AIS 목적지·ETA를 입항 예정으로 표시.
   VesselLink 목록에 새 항차가 등록되면 목록 값을 우선함 */
const PORTS = { 'Rongcheng': [37.27, 122.56], 'Yantai': [37.6, 121.4], 'Gohyeon/Geoje': [34.92, 128.59], 'Okpo/Geoje': [34.88, 128.71], 'Busan': [35.1, 129.04], 'Gamcheon/Busan': [35.07, 129.0], 'Masan': [35.19, 128.57] };
const ms = t => t ? Date.parse(t.replace(' ', 'T') + ':00+09:00') : NaN;
const nmTo = (s, port) => { const c = PORTS[port]; return c && isFinite(s.lat) && isFinite(s.lon) ? Math.hypot((s.lat - c[0]) * 60, (s.lon - c[1]) * 60 * Math.cos(c[0] * Math.PI / 180)) : NaN; };
export function observeLeg(s0, prev) {
  // portAt: 마지막으로 정박이 확인된 시각 — 항해 전환 후에도 유지해 출항(추정) 시각으로 사용
  const portAt = s0.cond === 'IN PORT' ? s0.posAt || s0.upd : (prev && (prev.portAt || (prev.cond === 'IN PORT' ? prev.posAt || prev.upd : null))) || null;
  const s = { ...s0, portAt };
  if (s.eta || !s.arr || !(ms(s.arr.t) < Date.now())) return s;             // 현재 항차 정보가 이미 있음
  const old = prev && prev.legSrc === 'OBSERVED' && !(ms(s.dep.t) > (ms(prev.dep.t) || ms(s.arr.t)) - 12 * 3600e3) ? prev : null;
  const keep = x => ({ ...s, dep: old.dep, arr: old.arr, prev: old.prev, legSrc: 'OBSERVED', ...x });
  if (s.cond === 'IN PORT') {
    if (!old) return s;
    if (!old.eta) return keep({ prog: 100 });                               // 이미 입항 처리됨
    if (nmTo(s, old.arr.p) < 15) return keep({ arr: { p: old.arr.p, t: s.posAt || s.upd }, prog: 100 });
    if (nmTo(s, old.dep.p) < 5) return s;                                   // 출항지로 복귀(시운전·묘박 이동 등)
    return keep({ eta: true });
  }
  const to = s.next && s.next.t ? { p: s.next.p, t: s.next.t } : null;
  if (old && old.eta) return keep({ eta: true, arr: to || old.arr });
  const from = old ? old.arr.p : s.arr.p;
  if (!to || to.p === from || !(s.spd >= 3 && s.spd <= 30)) return old ? keep({ prog: 100 }) : s;  // 비정상 속력·목적지 미갱신 제외
  return { ...s, prev: old ? { dep: old.dep, arr: old.arr } : { dep: s.dep, arr: s.arr },
    dep: { p: from, t: portAt }, arr: to, eta: true, prog: 0, legSrc: 'OBSERVED' };
}

async function main() {
  if (!EMAIL || !PASS) throw new Error('VESSELLINK_EMAIL / VESSELLINK_PASSWORD 시크릿 미설정');
  let prev = {};
  try { prev = JSON.parse(await readFile(OUT, 'utf8')); } catch {}
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', timezoneId: 'Asia/Seoul' });
  const page = await ctx.newPage();
  // 지도용 최신 위치 응답(LAST_SHIP_POSITION) 확보 — 상단 정보바에 위치가 없을 때 보조로 사용
  const posRaw = [];
  const legRaw = {}; // 콜사인별 NOTICES(PASSAGE_PLAN) · LAST/DEPATURE 응답
  page.on('response', async r => {
    const u = r.url();
    try {
      if (/LAST_SHIP_POSITION/i.test(u)) { const j = await r.json(); posRaw.push(...(Array.isArray(j) ? j : [j])); return; }
      let m = u.match(/SUMMARY\/NOTICES\/([^/?]+)/i);
      if (m) { (legRaw[m[1]] ||= {}).notices = await r.json(); return; }
      m = u.match(/LAST\/DEPATURE\/([^/?]+)/i);
      if (m) (legRaw[m[1]] ||= {}).dep = await r.json();
    } catch {}
  });
  const errors = [];
  let ships = [];
  try {
    await login(page, ctx);
    await sleep(3000);
    ships = await readRows(page);
    if (!ships.length) {
      await shot(page, 'parse-empty');
      const raw = await page.locator(ROWS).allInnerTexts().catch(() => []);
      console.log('목록 행 텍스트:', JSON.stringify(raw.map(t => t.replace(/\s+/g, ' ').slice(0, 160))));
      throw new Error('선박 목록 파싱 결과 없음');
    }
    // 선박별 상단 정보바(속력·위치) — 목록에서 선박 선택
    for (const s of ships) {
      try {
        const rows = await openSelector(page);
        await rows.filter({ hasText: s.n }).first().click({ timeout: 5000 });
        await sleep(3500);
        Object.assign(s, parseBar(await barText(page)));
      } catch (e) { errors.push(`${s.n} 위치: ${e.message.split('\n')[0]}`); }
    }
  } finally { await browser.close(); }

  const list = ships.map(s => applyLeg(aisBase({ ...s, ...(PART[s.n] || {}) }, fromPos(posRaw, s.n), (prev.ships || []).find(p => p.n === s.n)), legRaw[(PART[s.n] || {}).cs]))
    .map(s => observeLeg(s, (prev.ships || []).find(p => p.n === s.n)))
    .map(s => { const a = ms(s.dep.t), b = ms(s.arr.t); return s.legSrc === 'OBSERVED' && s.eta && b > a ? { ...s, prog: Math.max(0, Math.min(99, Math.round((Date.now() - a) / (b - a) * 100))) } : s; });
  const asOf = list.map(s => s.posAt || s.upd).filter(Boolean).sort().pop() || null;
  const out = { schema: 1, src: SITE, tz: 'KST', asOf, ships: list, errors, checkedAt: new Date().toISOString() };
  const sig = o => JSON.stringify((o.ships || []).map(s => [s.n, s.cond, s.dep?.t, s.arr?.t, s.arr?.p, s.spd, s.pos, s.posAt, s.posSrc, s.upd, s.next?.p, s.next?.t, s.eta]));
  const changed = sig(out) !== sig(prev);
  const HEARTBEAT = 25 * 60e3;
  const fresh = prev.checkedAt && Date.now() - Date.parse(prev.checkedAt) < HEARTBEAT;
  if (!changed && prev.updatedAt && fresh) { console.log('변동 없음(기록 생략) —', list.length, '척'); return; }
  out.updatedAt = changed || !prev.updatedAt ? new Date().toISOString() : prev.updatedAt;
  await mkdir(new URL('../data/', import.meta.url), { recursive: true });
  await writeFile(OUT, JSON.stringify(out) + '\n');
  console.log('갱신 —', list.map(s => `${s.n}:${s.cond}:${s.dep.p}→${s.arr.p}${s.spd != null ? ':' + s.spd + 'kn' : ''}`).join(' | '), errors.length ? '경고: ' + errors.join(' / ') : '');
}
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) main().catch(e => { console.error(e.message); process.exit(1); });
