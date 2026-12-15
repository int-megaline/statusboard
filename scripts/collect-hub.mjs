// Megaline statusboard — 각 소스 사이트(int-megaline.github.io/*) 핵심 수치 자동 수집 → data/hub.json
// GitHub Actions 주기 실행. 소스별 추출 실패 시 해당 항목만 이전 값 유지(+ errors 기록).
// 로컬 테스트: SRC_DIR=/path/to/clones node scripts/collect-hub.mjs  (repo 폴더명 = 사이트 경로)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import vm from 'node:vm';
import * as cheerio from 'cheerio';

const OUT = new URL('../data/hub.json', import.meta.url);
const ORIGIN = 'https://int-megaline.github.io/';
const OWNER = 'int-megaline';
const UA = 'Mozilla/5.0 (compatible; MegalineStatusboard/1.0; +https://int-megaline.github.io/statusboard/)';

const sp = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const num = s => { const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : null; };
const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100;
const eok = v => r1(v / 1e8); // 원 → 억원

async function src(repo, file = 'index.html') {
  if (process.env.SRC_DIR) return readFile(`${process.env.SRC_DIR}/${repo}/${file}`, 'utf8');
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(`${ORIGIN}${repo}/${file}?t=${Date.now()}`, { headers: { 'User-Agent': UA, 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { if (i >= 3) throw new Error(`${repo}/${file}: ${e.message}`); await new Promise(r => setTimeout(r, 3000 * i)); }
  }
}
async function lastCommit(repo) { // 소스 저장소 최종 커밋 시각 (페이지에 기준일이 없을 때 사용)
  if (process.env.SRC_DIR) { try { const { execFileSync } = await import('node:child_process'); return execFileSync('git', ['-C', `${process.env.SRC_DIR}/${repo}`, 'log', '-1', '--format=%cI'], { encoding: 'utf8' }).trim() || null; } catch { return null; } }
  try {
    const h = { 'User-Agent': UA, Accept: 'application/vnd.github+json' };
    if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const r = await fetch(`https://api.github.com/repos/${OWNER}/${repo}/commits?per_page=1`, { headers: h, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const j = await r.json(); return j[0]?.commit?.committer?.date || null;
  } catch { return null; }
}
const kstDate = iso => iso ? new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10) : null;

// JS 리터럴(배열/객체) 추출 — 소스 페이지의 데이터 상수 (자체 저장소 코드, 격리 컨텍스트 평가)
function literal(s, name) {
  const at = s.search(new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*`));
  if (at < 0) throw new Error(`${name} 없음`);
  let j = s.slice(at).search(/[\[{]/) + at, d = 0, q = null, k = j;
  for (; k < s.length; k++) {
    const c = s[k];
    if (q) { if (c === '\\') { k++; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '/' && s[k + 1] === '/') { k = s.indexOf('\n', k); continue; }
    if (c === '[' || c === '{') d++; else if (c === ']' || c === '}') { if (--d === 0) break; }
  }
  return vm.runInNewContext('(' + s.slice(j, k + 1) + ')', Object.create(null), { timeout: 2000 });
}

/* ---------- 신조 NB25K (정적 HTML) ---------- */
export function parseNB(html) {
  const $ = cheerio.load(html);
  const ov = $('#overview');
  const asOf = (sp(ov.find('.draft-banner b').first().text()).match(/\d{4}\.\d{2}\.\d{2}/) || [])[0]?.replace(/\./g, '-');
  const mfg = ov.find('.ov-mfg').first();
  const overall = num(mfg.find('.ovm-big').first().text());
  const ovs = sp(mfg.find('.ovm-s').first().text());
  const bars = {}; mfg.find('.ovm-bars').first().find('.barrow').each((_, e) => { const k = sp($(e).children().first().contents().first().text()); bars[k] = num($(e).find('.num').text()); });
  const steel = {}; mfg.find('.ovm-kpis').first().children().each((_, e) => { const t = sp($(e).text()); if (/절단 \/ 입고/.test(t)) steel.ratio = num(t); else if (/입고/.test(t)) steel.inT = num(t), steel.inD = num((t.match(/▲\s*[\d,.]+/) || [])[0]); else if (/Cutting|절단 누계/.test(t)) steel.cutT = num(t), steel.cutD = num((t.match(/▲\s*[\d,.]+/) || [])[0]); });
  const kpis = ov.find('.kpis').first().find('.kpi').map((_, e) => ({ label: sp($(e).find('.label').text()), value: sp($(e).find('.value').text()), delta: sp($(e).find('.delta').text()) })).get();
  const kv = l => kpis.find(k => k.label.includes(l)) || {};
  const tl = ov.find('.tl2-label-row').map((_, e) => {
    const d = $(e).find('.tl2-date').first().clone(); d.find('s').remove();
    return { t: sp($(e).find('.tl2-title').text()), d: sp(d.text()), chg: $(e).find('.tl2-chg').length > 0, sub: sp($(e).find('.tl2-sub').text()).slice(0, 220) };
  }).get();
  // 대금 지급 스케줄 표
  let pay = [];
  $('h2').filter((_, e) => /건조대금 지급 스케줄/.test($(e).text())).first().closest('section').find('.crow').each((_, e) => {
    const c = k => { const x = $(e).find(`[data-k="${k}"]`).first().clone(); x.find('.tt-box,.tl2-chg').remove(); return sp(x.text()); };
    const amt = c('금액'); pay.push({ n: c('구분'), usd: num(amt), pct: num((amt.match(/\((\d+)%\)/) || [])[1]), d: c('예정일'), st: c('상태') });
  });
  const chg = ov.find('.chg-card').first();
  const changes = chg.find('.chg-list li, li').map((_, e) => sp($(e).text())).get().filter(Boolean).slice(0, 6);
  const banner = sp(ov.find('.draft-banner').text());
  const blocks = (banner.match(/착수 블록 (\d+)\s*\/\s*(\d+)/) || []);
  const delay = (sp(html.replace(/<[^>]+>/g, ' ')).match(/계획 대비 지연 (?:\d+ → )?(\d+)개/) || [])[1];
  const next = tl.find(x => !/^\d{4}\.\d{2}\.\d{2}$/.test(x.d) || Date.parse(x.d.replace(/\./g, '-')) > Date.now()) || null;
  if (overall == null || !asOf) throw new Error('NB25K 공정률/기준일 추출 실패');
  return {
    asOf, overall, overallPrev: num((ovs.match(/전주\s*([\d.]+)/) || [])[1]), overallDelta: num((ovs.match(/▲\s*([\d.]+)/) || [])[1]),
    blockFab: bars['Block Fab.'] ?? num((ovs.match(/Block Fab\.\s*([\d.]+)/) || [])[1]), erection: bars['Erection'] ?? null, outfitting: bars['Outfitting'] ?? null,
    period: sp(mfg.find('.meta').first().text()),
    steel, blocksStarted: blocks[1] ? +blocks[1] : null, blocksTotal: blocks[2] ? +blocks[2] : 127, delayBlocks: delay ? +delay : null,
    payPct: num(kv('대금').value), drawSubmit: kv('제출').value || '', drawApprove: kv('승인').value || '',
    timeline: tl, payments: pay, changes, next: next && { t: next.t, d: next.d },
    chgPeriod: sp(chg.find('.chg-period').text()),
  };
}

/* ---------- 매출 (report-freight DATA) ---------- */
export function parseFreight(html) {
  const D = literal(html, 'DATA');
  const c = D.charter_by_owner['2026'], P = D.pnl, i26 = P.years.indexOf('2026');
  const fp = D.fuel_price, n = fp.forecast_from_idx ?? fp.months.length;
  const mt = D.mt_savings['2026'];
  const mon = num(D.meta.asof?.match(/(\d+)월/)?.[1]);
  return {
    asOf: D.meta.updated, asofLabel: D.meta.asof, months: mon,
    total: { billed: eok(c.Total.billed), voy: c.Total.voy, reentry: c.Total.reentry, fixed: eok(c.Total.fixed), variable: eok(c.Total.variable), fuel: eok(c.Total.fuel), monthlyAvg: eok(c.Total.monthly_avg) },
    owners: [['한화오션', '메가패션', c['한화']], ['삼성중공업', '메가트러스트', c['삼성']]].map(([n, v, o]) => ({ n, v, billed: eok(o.billed), voy: o.voy, reentry: o.reentry, fixed: eok(o.fixed) })),
    pnl: { y: P.years.map((y, k) => k >= (P.forecast_from_idx ?? 99) ? (k === P.years.length - 1 ? y + ' 목표' : y + 'E') : y), rev: P.revenue.map(eok), op: P.operating_income.map(eok), eb: P.ebitda.map(v => v == null ? null : eok(v)), m: P.operating_margin_pct.map(v => v + '%') },
    op26: eok(P.operating_income[i26]), margin26: P.operating_margin_pct[i26], ebitda26: P.ebitda[i26] != null ? eok(P.ebitda[i26]) : null,
    fuelPrice: { m: fp.months.slice(0, n), vlsfo: fp.vlsfo.slice(0, n), lsmgo: fp.lsmgo.slice(0, n) },
    mt: { m: mt.months, saved: mt.saved_amount.map(v => r2(v / 1e6)), total: r2(mt.total.saved_amount / 1e8), voy: mt.total.voy },
  };
}

/* ---------- MEPA 유류 성과금 (report-foc-mepa DATA) ---------- */
export function parseMEPA(html) {
  const D = literal(html, 'DATA'), K = D.kpi, M = D.meta;
  const rows = D.incentive_rows;
  const range = l => l.length ? `${l[0]}~${l[l.length - 1]}` : '';
  return {
    asOf: M.updated, voyRange: M.voy_range, baseline: M.baseline,
    total: r2(K.grand_total / 1e8), settled: r2(K.settled_sum / 1e8), unsettled: r2(K.unsettled_sum / 1e8),
    saving: Math.round(K.total_saving), voyageFo: r1(K.total_voyage_fo),
    settledRange: range(M.settled_voy_list), unsettledRange: range(M.unsettled_voy_list), unsettledN: M.unsettled_voy_list.length,
    groups: (M.settle_groups || []).map(g => ({ date: g.date, voys: g.voys, sum: r2(g.sum / 1e8) })),
    voy: rows.map(r => String(r.voy)), inc: rows.map(r => r1(r.total_incentive / 1e6)), settledFlags: rows.map(r => !!r.settled),
  };
}

/* ---------- HTV (report-htv #htv-data) ---------- */
export function parseHTV(html) {
  const $ = cheerio.load(html);
  const D = JSON.parse($('#htv-data').text());
  const ts = D.type_share, kp = l => (D.kpis.find(k => k.label.includes(l)) || {});
  const semi = ts['Semi-Submersible'], deck = ts['Deck Carrier'];
  return {
    total: D.meta.total_vessels, operators: D.top_operators.length + (D.other_operators?.company_count || 0),
    semi: semi.count, deck: deck.count, semiDwt: semi.dwt, deckDwt: deck.dwt,
    avgAge: D.age_stats.avg, maxAge: D.age_stats.max, minAge: D.age_stats.min,
    top: D.top_operators.slice(0, 5).map(o => ({ n: o.name, c: o.count, s: o.semi_sub, d: o.deck_carrier })),
    other: D.other_operators, status: D.status_breakdown,
    heavyUtil: kp('Heavy-lift').value || '', heavyUtilSub: kp('Heavy-lift').sub || '', market: kp('시장 규모').value || '', marketSub: kp('시장 규모').sub || '',
    built: D.build_year_buckets,
  };
}

/* ---------- 해양 플랜트 지도 (project-map MARKERS) ---------- */
export function parseMap(html) {
  const M = literal(html, 'MARKERS');
  const cnt = f => M.reduce((a, m) => (a[f(m)] = (a[f(m)] || 0) + 1, a), {});
  const cat = cnt(m => m.category), st = cnt(m => m.stage_code);
  const g = k => st[k] || 0;
  return {
    total: M.length,
    cat: { oil: cat.offshore_oil_gas || 0, wind: cat.offshore_wind || 0, power: cat.onshore_power || 0 },
    stage: { active: g('construction') + g('installation') + g('fid'), future: g('planned') + g('permitting'), done: g('operating'), construction: g('construction'), installation: g('installation'), fid: g('fid'), planned: g('planned'), permitting: g('permitting') },
    countries: Object.keys(cnt(m => m.country)).length,
    recent: M.flatMap(m => (m.milestones || []).map(x => ({ p: m.name, d: x.date, l: x.label }))).filter(x => /^\d{4}-\d{2}/.test(x.d) && x.d <= new Date().toISOString().slice(0, 10)).sort((a, b) => a.d < b.d ? 1 : -1).slice(0, 4),
  };
}

/* ---------- 고객사 (infor-charterer) ---------- */
export function parseOrg(html) {
  const $ = cheerio.load(html);
  const names = { ho: '한화오션', sh: '삼성중공업', po: '팬오션' };
  const cos = Object.entries(names).map(([co, n]) => {
    const ceoNode = $(`#${co}-org .org-node.ceo`).first().clone(); ceoNode.find('small').remove();
    const ceo = sp(ceoNode.text()).replace(/^대표이사\s*/, '');
    let board = null, ext = null, boardLbl = '';
    $(`#${co}-summary .stat`).each((_, e) => { const l = sp($(e).find('.lbl').text()); if (/사외|독립/.test(l) && /전체 이사/.test(l)) { const v = sp($(e).find('.num').text()).match(/(\d+)\s*\/\s*(\d+)/); if (v) ext = +v[1], board = +v[2], boardLbl = l; } });
    const changes = $(`#${co}-changes .change-list li`).map((_, e) => { const x = $(e).clone(); x.find('sup').remove(); const d = sp(x.find('.tag').first().text()); x.find('.tag').remove(); return { d, t: sp(x.text()).slice(0, 140) }; }).get().slice(0, 3);
    if (board == null) { // 요약 표에 없으면 페이지와 동일하게 임원 데이터의 등기임원 수로 집계
      try { const P = literal(html, 'PEOPLE_' + co.toUpperCase()).filter(p => (p.group || []).includes('board')); board = P.length; ext = P.filter(p => /사외|독립/.test(p.registered || '')).length; boardLbl = '등기임원 데이터 집계'; } catch {}
    }
    const badge = $(`#page-${co}`).attr('data-badge') || '';
    return { co, n, ceo, board, ext, boardLbl, changes, updated: (badge.match(/\d{4}-\d{2}-\d{2}/) || [])[0] || null };
  });
  if (!cos.some(c => c.ceo)) throw new Error('고객사 대표이사 추출 실패');
  return { asOf: cos.map(c => c.updated).filter(Boolean).sort().pop() || null, cos };
}

/* ---------- 출장 (infor-bt-itinerary data.js) ---------- */
export function parseTrip(js) {
  const w = {};
  vm.runInNewContext(js, { window: w, encodeURIComponent }, { timeout: 2000 });
  const T = w.TRIP; if (!T) throw new Error('TRIP 없음');
  const h = (T.hotels || []).find(x => x.pick) || (T.hotels || [])[0] || {};
  return {
    rev: T.revision, asOf: T.updated, title: T.title, region: T.region, purpose: T.purpose,
    period: T.period, departAt: T.departAt, returnAt: T.returnAt,
    site: typeof T.site === 'object' ? (T.site.name || T.site.title || '') : '',
    flights: (T.flights || []).map(f => ({ no: f.flight, date: f.date, from: `${f.from.city} ${f.from.time}`, to: `${f.to.city} ${f.to.time}`, fromTz: f.from.tz, toTz: f.to.tz })),
    hotel: h.name ? { name: h.name, deal: h.deal || '', pay: h.pay || '' } : null,
    travelers: (T.travelers || []).length,
  };
}

/* ---------- 실행 ---------- */
const JOBS = [
  ['nb', 'NB25K', 'index.html', parseNB],
  ['rev', 'report-freight', 'index.html', parseFreight],
  ['fuel', 'report-foc-mepa', 'index.html', parseMEPA],
  ['htv', 'report-htv', 'index.html', parseHTV],
  ['map', 'project-map', 'index.html', parseMap],
  ['org', 'infor-charterer', 'index.html', parseOrg],
  ['trip', 'infor-bt-itinerary', 'data.js', parseTrip],
];

async function main() {
  let prev = {};
  try { prev = JSON.parse(await readFile(OUT, 'utf8')); } catch {}
  const out = { schema: 1, sources: {}, ...Object.fromEntries(JOBS.map(([k]) => [k, prev[k] ?? null])) };
  const errors = [];
  await Promise.all(JOBS.map(async ([k, repo, file, parse]) => {
    const [res, commit] = await Promise.allSettled([src(repo, file).then(parse), lastCommit(repo)]);
    out.sources[k] = { repo, url: ORIGIN + repo + '/', commit: commit.value || prev.sources?.[k]?.commit || null };
    if (res.status === 'fulfilled') { out[k] = res.value; out.sources[k].ok = true; }
    else { errors.push(`${k}: ${res.reason?.message || res.reason}`); out.sources[k].ok = false; }
    if (out[k] && !out[k].asOf) out[k].asOf = kstDate(out.sources[k].commit);
  }));
  if (JOBS.every(([k]) => !out[k])) throw new Error(errors.join(' / '));
  out.errors = errors;
  out.checkedAt = new Date().toISOString();
  const sig = o => JSON.stringify(JOBS.map(([k]) => o[k]));
  if (sig(out) === sig(prev) && prev.updatedAt) {
    out.updatedAt = prev.updatedAt;
    // 내용 동일 → 파일은 그대로 두어 불필요한 커밋 방지
    console.log('변동 없음', errors.length ? '· 경고: ' + errors.join(' / ') : ''); return;
  }
  out.updatedAt = out.checkedAt;
  await mkdir(new URL('../data/', import.meta.url), { recursive: true });
  await writeFile(OUT, JSON.stringify(out) + '\n');
  console.log('갱신 —', JOBS.map(([k]) => `${k}:${out[k]?.asOf || '-'}`).join(' '), errors.length ? '· 경고: ' + errors.join(' / ') : '');
}
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) main().catch(e => { console.error(e.message); process.exit(1); });
