// Megaline statusboard — 환율(하나은행 고시) · LSFO(Ship & Bunker) 자동 수집기
// GitHub Actions에서 주기 실행 → data/market.json 갱신 (Node 20+, 외부 의존성 없음)
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const OUT = new URL('../data/market.json', import.meta.url);
const HANA = 'https://biz.kebhana.com/foex/rate/wcfxd740_101i_01.do';
const SNB = 'https://shipandbunker.com/prices';
const UA = 'Mozilla/5.0 (compatible; MegalineStatusboard/1.0; +https://int-megaline.github.io/statusboard/)';
const CUR = ['USD', 'EUR', 'CNY', 'JPY']; // JPY: 하나은행 고시 단위 100엔
const KEEP_DAILY = 40, KEEP_INTRA = 150, KEEP_OIL = 60;

const num = s => s == null ? null : Number(String(s).replace(/[^0-9.+-]/g, ''));
const kstNow = () => new Date(Date.now() + 9 * 3600e3);
const ymd = d => d.toISOString().slice(0, 10);

async function get(url, opt = {}, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { ...opt, headers: { 'User-Agent': UA, ...(opt.headers || {}) }, signal: AbortSignal.timeout(25000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await new Promise(r => setTimeout(r, 3000 * i));
    }
  }
}

/* ---------- 하나은행 ---------- */
export function parseHana(html) {
  const t = html.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ');
  const cell = k => (t.match(new RegExp(`<th scope="row">${k}</th> <td>([^<]*)</td>`)) || [])[1]?.trim();
  const out = { date: cell('고시기준일'), round: num(cell('고시회차')), noticedAt: cell('고시일시'), rates: {} };
  for (const c of CUR) {
    const m = t.match(new RegExp(`<th scope="row">${c}</th> ?<td>[^<]*</td>((?: ?<td class="r">[^<]*</td>){9})`));
    if (!m) continue;
    const v = [...m[1].matchAll(/<td class="r">([^<]*)<\/td>/g)].map(x => x[1].trim());
    // 매매기준율, 현찰살때, 현찰살때스프레드, 현찰팔때, 팔때스프레드, 송금보낼때, 송금받을때, 미화환산율
    out.rates[c] = { base: num(v[0]), cashBuy: num(v[1]), cashSell: num(v[3]), ttSend: num(v[5]), ttRecv: num(v[6]), usdRate: num(v[7]) };
  }
  if (!out.date || CUR.some(c => !out.rates[c]?.base)) throw new Error('하나은행 응답 구조 변경 또는 데이터 없음');
  return out;
}
async function hana(day /* YYYYMMDD */) {
  const body = new URLSearchParams({ ajax: 'true', inqStrDt: day, inqEndDt: day, inqKindCd: '1',
    tmpDt: day.replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3'), pbldDvCd: '0', pbldSqn: '' });
  const html = await get(HANA, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'https://biz.kebhana.com/foex/rate/index.do?menuItemId=wcfxd740_101i' } });
  return parseHana(html);
}

/* ---------- Ship & Bunker ---------- */
export function parseSnB(html) {
  const tiles = [...html.matchAll(/<a[^>]*class="hl-tile[^"]*"[^>]*>([\s\S]*?)<\/a>/g)].map(m => m[1]);
  const text = s => s.replace(/<svg[\s\S]*?<\/svg>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&ndash;|&#8211;/g, '–').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const P = '\\$([\\d,]+\\.\\d+)', C = '([+-]?[\\d,]+\\.\\d+)';
  const pick = name => {
    const raw = tiles.find(x => text(x).startsWith(name + ' VLSFO'));
    if (!raw) return null;
    const s = text(raw);
    const m = s.match(new RegExp(`VLSFO (\\w{3} \\d{1,2}) ${P} ?/mt ${C} (.+?) High ${P} Spread ${P} Low ${P} HSFO ${P} ${C} MGO ${P} ${C}`));
    if (!m) return null;
    // 3개월 스파크라인(polyline, viewBox 0 0 100 20)을 고가/저가로 역환산한 근사 추이
    let trend = [];
    const pts = (raw.match(/<polyline[^>]*points="([^"]+)"/) || [])[1];
    if (pts) {
      const ys = pts.trim().split(/\s+/).map(p => Number(p.split(',')[1]));
      const hi = num(m[5]), lo = num(m[7]), ymin = Math.min(...ys), ymax = Math.max(...ys);
      trend = ys.map(y => Math.round((lo + (ymax - y) / ((ymax - ymin) || 1) * (hi - lo)) * 2) / 2);
    }
    return { asOf: m[1], vlsfo: num(m[2]), chg: num(m[3]), period: m[4].trim(),
      high: num(m[5]), spread: num(m[6]), low: num(m[7]),
      hsfo: num(m[8]), hsfoChg: num(m[9]), mgo: num(m[10]), mgoChg: num(m[11]), trend };
  };
  const sg = pick('Singapore'), g20 = pick('Global 20 Ports');
  if (!sg) throw new Error('Ship & Bunker 싱가포르 VLSFO 파싱 실패');
  return { sg, g20 };
}
function asOfToIso(asOf, ref) { // "Dec 11" → 2026-12-11 (연말·연초 경계 보정)
  const d = new Date(`${asOf} ${ref.getUTCFullYear()} 00:00:00 UTC`);
  if (d - ref > 30 * 864e5) d.setUTCFullYear(d.getUTCFullYear() - 1);
  return ymd(d);
}

/* ---------- 실행 ---------- */
async function main() {
  let prev = {};
  try { prev = JSON.parse(await readFile(OUT, 'utf8')); } catch {}
  const now = kstNow(), today = ymd(now).replace(/-/g, '');
  const out = { ...prev, schema: 1, sources: { fx: 'https://biz.kebhana.com/foex/rate/index.do?menuItemId=wcfxd740_101i', oil: SNB } };
  const errors = [];

  // 환율
  try {
    const cur = await hana(today);
    const fx = prev.fx || { daily: [], intraday: [] };
    let daily = (fx.daily || []).filter(r => r.d !== cur.date);
    if (daily.length < 15) { // 최초 실행: 최근 영업일 종가 백필
      for (let k = 1; k <= 30 && daily.length < 25; k++) {
        const d = ymd(new Date(now - k * 864e5)).replace(/-/g, '');
        try { const r = await hana(d); if (r.date !== cur.date && !daily.some(x => x.d === r.date)) daily.push({ d: r.date, USD: r.rates.USD.base, EUR: r.rates.EUR.base, CNY: r.rates.CNY.base, JPY: r.rates.JPY.base }); } catch {}
      }
    }
    // JPY 추가(2026-12-18) 이전 일별 기록 백필 — JPY 값이 없는 날짜만 1회 재조회
    for (const r of daily) {
      if (r.JPY != null) continue;
      try { const h = await hana(r.d.replace(/-/g, '')); if (h.date === r.d) r.JPY = h.rates.JPY.base; } catch {}
    }
    daily.push({ d: cur.date, USD: cur.rates.USD.base, EUR: cur.rates.EUR.base, CNY: cur.rates.CNY.base, JPY: cur.rates.JPY.base });
    daily = daily.sort((a, b) => a.d < b.d ? -1 : 1).slice(-KEEP_DAILY);
    const pt = { t: cur.noticedAt, r: cur.round, USD: cur.rates.USD.base, EUR: cur.rates.EUR.base, CNY: cur.rates.CNY.base, JPY: cur.rates.JPY.base };
    const intraday = [...(fx.intraday || []).filter(x => x.t !== pt.t), pt].slice(-KEEP_INTRA);
    out.fx = { date: cur.date, round: cur.round, noticedAt: cur.noticedAt, rates: cur.rates, daily, intraday };
  } catch (e) { errors.push('fx: ' + e.message); }

  // LSFO
  try {
    const { sg, g20 } = parseSnB(await get(SNB));
    const date = asOfToIso(sg.asOf, now);
    const hist = [...((prev.oil || {}).hist || []).filter(r => r.d !== date), { d: date, sg: sg.vlsfo, g20: g20?.vlsfo ?? null }]
      .sort((a, b) => a.d < b.d ? -1 : 1).slice(-KEEP_OIL);
    out.oil = { date, sg, g20, hist };
  } catch (e) { errors.push('oil: ' + e.message); }

  if (!out.fx && !out.oil) throw new Error(errors.join(' / '));
  out.checkedAt = new Date().toISOString();
  out.errors = errors;
  // 데이터가 바뀐 경우에만 updatedAt 갱신 (워크플로는 diff 있을 때만 커밋)
  const sig = o => JSON.stringify({ fx: o.fx && [o.fx.date, o.fx.round, o.fx.rates?.JPY?.base ?? null, (o.fx.daily || []).filter(r => r.JPY != null).length], oil: o.oil && [o.oil.date, o.oil.sg?.vlsfo] });
  const changed = sig(out) !== sig(prev);
  // 값 변동이 없어도 확인 시각(heartbeat)은 HEARTBEAT 간격마다 기록 → 화면의 '지연' 오판 방지
  const HEARTBEAT = 25 * 60e3;
  const fresh = prev.checkedAt && Date.now() - Date.parse(prev.checkedAt) < HEARTBEAT;
  if (!changed && prev.updatedAt && fresh) { console.log('변동 없음(기록 생략) —', sig(out), errors.join(' / ')); return; }
  out.updatedAt = changed || !prev.updatedAt ? new Date().toISOString() : prev.updatedAt;
  await mkdir(new URL('../data/', import.meta.url), { recursive: true });
  await writeFile(OUT, JSON.stringify(out) + '\n');
  console.log('갱신 —', sig(out), errors.length ? '경고: ' + errors.join(' / ') : '');
}
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) main().catch(e => { console.error(e.message); process.exit(1); });
