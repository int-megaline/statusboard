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
   위성(MVSAT) 값이 더 최근이어도 AIS를 사용(48시간 이상 AIS 미수신 시에만 위성) — MVSAT은 선박에 따라 위치·속력 오차가 큼(예: 속력 103kn) */
const LOCODE = { KRKHN: 'Gohyeon/Geoje', CNRCG: 'Rongcheng', KROKP: 'Okpo/Geoje', KRPUS: 'Busan', KRKCN: 'Gamcheon/Busan', KRMAS: 'Masan', CNYNT: 'Yantai', KRKAN: 'Gwangyang',
  GOHYEON: 'Gohyeon/Geoje', RONGCHENG: 'Rongcheng', OKPO: 'Okpo/Geoje', BUSAN: 'Busan', GAMCHEON: 'Gamcheon/Busan', MASAN: 'Masan', YANTAI: 'Yantai', GWANGYANG: 'Gwangyang', KWANGYANG: 'Gwangyang' };
/* AIS 목적지는 선박마다 표기가 다름(OKPO,KOREA · KR OKP · BUSAN 등) → 목록과 같은 항만명으로 통일 */
export const portName = raw => { const c = String(raw || '').trim().toUpperCase(); return LOCODE[c.replace(/[^A-Z]/g, '')] || LOCODE[c.split(/[,/]/)[0].replace(/[^A-Z]/g, '')] || String(raw || '').trim(); };
const kst = iso => { const d = new Date(Date.parse(iso) + 9 * 3600e3); return isNaN(d) ? null : d.toISOString().slice(0, 16).replace('T', ' '); };
const dms = (v, p, n) => { const a = Math.abs(v), d = Math.floor(a); return `${d}°${((a - d) * 60).toFixed(3)}′${v >= 0 ? p : n}`; };
const isAis = c => /^AIS/i.test(c.POSITION_TAG || '');
const AIS_MAX = 48 * 3600e3; // AIS가 이 시간 넘게 없으면 위성(MVSAT) 위치로 대체
export function fromPos(raw, name) {
  const arr = Array.isArray(raw) ? raw : (raw && Object.values(raw).find(Array.isArray)) || [];
  const cur = arr.flatMap(x => x && Array.isArray(x.CURRENT) ? x.CURRENT : []).filter(c => c && c.SHIP_NAME === name && typeof c.LAT === 'number' && typeof c.LON === 'number');
  if (!cur.length) return {};
  const at = c => c ? Date.parse(c.TIME_STAMP_UTC) : NaN;
  const newest = l => l.sort((a, b) => at(b) - at(a))[0];
  const ais0 = newest(cur.filter(isAis)), sat = newest(cur.filter(c => !isAis(c) && c.POSITION_TAG !== 'NOON_REPORT'));
  const live = ais0 && !(Date.now() - at(ais0) > AIS_MAX && at(sat) > at(ais0)) ? ais0 : sat || ais0 || newest(cur);
  const o = { pos: `${dms(live.LAT, 'N', 'S')} ${dms(live.LON, 'E', 'W')}`, lat: +live.LAT.toFixed(5), lon: +live.LON.toFixed(5),
    posAt: kst(live.TIME_STAMP_UTC), posSrc: live.POSITION_TAG, hdg: live.SHIP_HEADING ?? null };
  o.spd = typeof live.SHIP_SPEED === 'number' && live.SHIP_SPEED >= 0 && live.SHIP_SPEED <= 30 ? live.SHIP_SPEED : null; // 비정상 속력 제외
  const ais = cur.find(c => c.DESTINATION && c.ETA);
  if (ais && Date.parse(ais.ETA) > Date.now() - 6 * 3600e3) {
    const code = String(ais.DESTINATION).trim().toUpperCase();
    o.next = { p: portName(code), code, t: kst(ais.ETA), src: 'AIS' };
  }
  return o;
}

/* 위치·상태를 AIS 기준으로 통일
   - 이번 응답에 AIS 값이 없으면 직전 수집의 AIS 위치를 48시간까지 유지, 이후 위성 값 사용
   - 목록의 IN PORT/UNDERWAY는 위성 속력에 좌우되므로 AIS 속력으로 재판정 (VesselLink와 같은 2.0kn 기준) */
export function aisBase(s, pos, prev) {
  const pAis = prev && prev.posSrc === 'AIS' ? prev : null;
  let o = pos;
  if (pos.posSrc !== 'AIS' && pAis && Date.now() - ms(pAis.posAt) <= AIS_MAX) {
    o = { ...(pos.next ? { next: pos.next } : {}) };
    for (const k of ['pos', 'lat', 'lon', 'posAt', 'posSrc', 'hdg', 'spd']) o[k] = pAis[k];
  }
  const r = { ...s, ...o };
  if (r.posSrc && ['IN PORT', 'UNDERWAY'].includes(r.cond)) r.cond = r.spd != null ? (r.spd < 2 ? 'IN PORT' : 'UNDERWAY') : (prev && prev.cond) || r.cond;
  return r;
}

/* 진행 중 항차 보정 — 선박 선택 목록은 '마지막 완료 항차'만 보여 주므로,
   항해 중인 선박은 NOTICES의 PASSAGE_PLAN(출항지·출항시각·목적지·ETA)과 LAST/DEPATURE로 현재 항차를 채움 */
export function applyLeg(s, raw) {
  if (!raw || s.cond === 'IN PORT') return s;
  const lastArr = s.legSrc === 'NOON' && s.eta ? ms(s.dep.t) - 12 * 3600e3 : ms(s.arr.t);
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
  if (s.legSrc === 'NOON' && s.eta) {                                        // 출항은 Noon 확정값, 목적지·ETA만 PASSAGE_PLAN으로 보완
    return leg.arr && Math.abs(ms(leg.dep.t) - ms(s.dep.t)) < 12 * 3600e3 ? { ...s, arr: { p: portName(leg.arr.p), t: leg.arr.t } } : s;
  }
  if (!leg.arr && s.next) leg.arr = { p: s.next.p, t: s.next.t };           // 목적지 미입력 시 AIS 목적지·ETA
  if (!leg.arr) leg.arr = { p: '미정', t: null };
  const d0 = Date.parse(leg.dep.t.replace(' ', 'T') + ':00+09:00'), d1 = leg.arr.t ? Date.parse(leg.arr.t.replace(' ', 'T') + ':00+09:00') : NaN;
  const prog = isFinite(d1) && d1 > d0 ? Math.max(0, Math.min(99, Math.round((Date.now() - d0) / (d1 - d0) * 100))) : 0;
  return { ...s, prev: { dep: s.dep, arr: s.arr }, dep: leg.dep, arr: leg.arr, eta: true, prog, legSrc: leg.src };
}

/* Noon 카드(THIS_LEG_ROUTE/NOON_REPORT) → 이번 항차의 주요 이벤트 시각
   출항 = 항차 시작(DEPARTURE SBY), 입항 = ARRIVAL, 없으면 이후 항해 기록이 없는 DROP ANCHOR(투묘) */
export function parseNoon(j) {
  const g = j && j.thisLegSummary;
  if (!g || !g.beginPortName || !g.beginDateTimeUtc) return null;
  const k = t => kst(String(t).replace(' ', 'T') + 'Z');
  const ev = (j.thisLegDaily || []).filter(d => d && d.eventKey && d.dateUtc).map(d => ({ e: d.eventKey.trim().toUpperCase(), t: k(d.dateUtc) })).filter(d => d.t).sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : 0);
  const last = f => ev.filter(f).pop();
  const sea = last(d => /AT SEA|^RUP/.test(d.e));
  const arr = last(d => /^ARRIVAL(?! *S\/?BY)/.test(d.e)) || ev.find(d => /^DROP ANCHOR/.test(d.e) && !(sea && sea.t > d.t)) || null;
  const stop = last(d => /IN PORT|STOP ENG|^ARRIVAL(?! *S\/?BY)|^DROP ANCHOR/.test(d.e));
  return { voy: g.voyNo != null ? `${g.voyNo}${g.legNo != null ? '-' + g.legNo : ''}` : null, dep: { p: portName(g.beginPortName), t: k(g.beginDateTimeUtc) },
    arr: arr ? { t: arr.t, ev: arr.e } : null, stopAt: stop ? stop.t : null };
}
/* 입출항 시각을 Noon 카드 기준으로 확정 */
export function applyNoon(s, noon) {
  if (!noon) return s;
  const r = { ...s, noon };
  if (Math.abs(ms(noon.dep.t) - ms(s.dep.t)) < 12 * 3600e3) {                // 목록과 같은 항차
    r.dep = { p: s.dep.p, t: noon.dep.t };
    if (noon.arr) Object.assign(r, { arr: { p: s.arr.p, ...noon.arr }, prog: 100, legSrc: 'NOON' });
    return r;
  }
  if (!(ms(noon.dep.t) > ms(s.dep.t))) return r;                             // Noon이 더 오래된 항차 → 목록 유지
  const pp = s.next && s.next.p !== noon.dep.p ? { p: s.next.p, t: s.next.t } : null; // 목록 미반영 새 항차
  Object.assign(r, { prev: { dep: s.dep, arr: s.arr }, dep: noon.dep, legSrc: 'NOON' });
  if (noon.arr) { const near = nearPort(s); return Object.assign(r, { arr: { p: near || (pp && pp.p) || '미정', ...noon.arr }, prog: 100 }); }
  const d0 = ms(noon.dep.t), d1 = pp ? ms(pp.t) : NaN;
  return Object.assign(r, { arr: pp || { p: '미정', t: null }, eta: true, prog: d1 > d0 ? Math.max(0, Math.min(99, Math.round((Date.now() - d0) / (d1 - d0) * 100))) : 0 });
}

/* 출항 감지 보정 — VesselLink에 현재 항차의 출항 기록·PASSAGE_PLAN이 모두 없을 때 사용.
   직전 수집(prev)과 비교해 정박→항해 전환 시점을 출항(추정)으로, AIS 목적지·ETA를 입항 예정으로 표시.
   VesselLink 목록에 새 항차가 등록되면 목록 값을 우선함 */
const PORTS = { 'Rongcheng': [37.27, 122.56], 'Yantai': [37.6, 121.4], 'Gohyeon/Geoje': [34.92, 128.59], 'Okpo/Geoje': [34.88, 128.71], 'Busan': [35.1, 129.04], 'Gamcheon/Busan': [35.07, 129.0], 'Masan': [35.19, 128.57], 'Gwangyang': [34.91, 127.6] };
const ms = t => t ? Date.parse(t.replace(' ', 'T') + ':00+09:00') : NaN;
const nmTo = (s, port) => { const c = PORTS[port]; return c && isFinite(s.lat) && isFinite(s.lon) ? Math.hypot((s.lat - c[0]) * 60, (s.lon - c[1]) * 60 * Math.cos(c[0] * Math.PI / 180)) : NaN; };
const nearPort = s => Object.keys(PORTS).map(p => [nmTo(s, p), p]).filter(x => x[0] < 8).sort((a, b) => a[0] - b[0]).map(x => x[1])[0] || null;
export function observeLeg(s0, prev) {
  // portAt: 마지막으로 정박이 확인된 시각 — 항해 전환 후에도 유지해 출항(추정) 시각으로 사용
  const portAt = s0.cond === 'IN PORT' ? s0.posAt || s0.upd : (prev && (prev.portAt || (prev.cond === 'IN PORT' ? prev.posAt || prev.upd : null))) || null;
  const s = { ...s0, portAt };
  if (s.eta || !s.arr || !(ms(s.arr.t) < Date.now())) return s;             // 현재 항차 정보가 이미 있음
  const old = prev && prev.legSrc === 'OBSERVED' && !(ms(s.dep.t) > (ms(prev.dep.t) || ms(s.arr.t)) - 12 * 3600e3)
    && portName(prev.arr.p) !== prev.dep.p                                   // 같은 항구 → 같은 항구: 항내 이동을 항차로 잘못 잡은 기록
    && !(s.noon && ms(s.noon.stopAt) > ms(prev.dep.t)) ? prev : null;        // Noon상 이후에도 정박 → 실제 출항 아님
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
      let m = u.match(/THIS_LEG_ROUTE\/NOON_REPORT\/([^/?]+)/i);
      if (m) { (legRaw[m[1]] ||= {}).noon = await r.json(); return; }
      m = u.match(/SUMMARY\/NOTICES\/([^/?]+)/i);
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
        // Noon 카드(AIS 옆 탭) 열기 → 주요 이벤트 시각 응답 수신
        const got = page.waitForResponse(r => /THIS_LEG_ROUTE\/NOON_REPORT\//i.test(r.url()), { timeout: 12000 }).catch(() => null);
        await page.locator('.data-type-select:visible').filter({ hasText: /^\s*NOON\s*$/ }).first().click({ timeout: 5000 });
        if (!(await got)) errors.push(`${s.n} Noon: 응답 없음`);
        await sleep(800);
      } catch (e) { errors.push(`${s.n} 위치: ${e.message.split('\n')[0]}`); }
    }
  } finally { await browser.close(); }

  const list = ships.map(s => {
    const old = (prev.ships || []).find(p => p.n === s.n), raw = legRaw[(PART[s.n] || {}).cs] || {};
    const noon = parseNoon(raw.noon) || (old && old.noon) || null;           // 응답 실패 시 직전 Noon 값 유지
    return applyLeg(applyNoon(aisBase({ ...s, ...(PART[s.n] || {}) }, fromPos(posRaw, s.n), old), noon), raw);
  })
    .map(s => observeLeg(s, (prev.ships || []).find(p => p.n === s.n)))
    .map(s => { const a = ms(s.dep.t), b = ms(s.arr.t); return (s.legSrc === 'OBSERVED' || s.legSrc === 'NOON') && s.eta && b > a ? { ...s, prog: Math.max(0, Math.min(99, Math.round((Date.now() - a) / (b - a) * 100))) } : s; });
  const asOf = list.map(s => s.posAt || s.upd).filter(Boolean).sort().pop() || null;
  const out = { schema: 1, src: SITE, tz: 'KST', asOf, ships: list, errors, checkedAt: new Date().toISOString() };
  const sig = o => JSON.stringify((o.ships || []).map(s => [s.n, s.cond, s.dep?.t, s.arr?.t, s.arr?.p, s.arr?.ev, s.noon, s.spd, s.pos, s.posAt, s.posSrc, s.upd, s.next?.p, s.next?.t, s.eta]));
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
