// Centro Tipster: loads the records (QUORUM's tipster method or the user's own plays), the closing prices and
// the earlier scans, then runs the pure analysis of tipster-center.ts. Refreshed after every scan (every 3 hours).
import { env } from 'cloudflare:workers';
import { latestPredictions } from './scanner';
import { checkFixture, italianOdds, lastCheckAt, matchItalian, oddsPlan, storedCheck, usage } from './italian-odds';
import { applyReports, margins, movements, opportunities, performance, segments, streaks, type CenterRec, type PriceReport } from './tipster-center';

const db = () => env.DB!;
const pair: Record<string, [string, string]> = { homeDraw: ['home', 'draw'], drawAway: ['draw', 'away'], homeAway: ['home', 'away'] };
const sharpOf = (mk: any, k: string): number | null => {
  if (!mk) return null;
  if (pair[k]) { const a = sharpOf(mk, pair[k][0]), b = sharpOf(mk, pair[k][1]); return a !== null && b !== null ? a + b : null; }
  const m = mk[k]; return m ? (Number.isFinite(m.pSharp) ? m.pSharp : Number.isFinite(m.pMarket) ? m.pMarket : null) : null;
};

// Closing probability of each leg (last scan before kickoff), one batched query; the product for multiples.
async function withClosing(recs: Omit<CenterRec, 'closeP'>[]): Promise<CenterRec[]> {
  const now = Date.now(), need = new Map<string, string>();
  for (const r of recs) for (const l of r.legs) if (l.kickoff && Date.parse(l.kickoff) < now && /^sm-\d+$/.test(l.fixtureId)) need.set(l.fixtureId, l.kickoff);
  const ids = [...need.keys()], close = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 40) {
    const part = ids.slice(i, i + 40);
    const res = await db().batch(part.map(id => db().prepare('SELECT fixture_id,markets FROM scanner_matches WHERE fixture_id=? AND created_at<=? ORDER BY created_at DESC LIMIT 1').bind(id, need.get(id)!)));
    res.forEach((x: any) => { const row = x.results?.[0]; if (row) close.set(row.fixture_id, JSON.parse(row.markets)); });
  }
  return recs.map(r => {
    let p: number | null = 1;
    for (const l of r.legs) { const mk = close.get(l.fixtureId), x = mk ? sharpOf(mk, l.market) : null; if (x === null) { p = null; break; } p *= x; }
    return { ...r, closeP: p };
  });
}

export async function methodRecords(): Promise<CenterRec[]> {
  // Real prices reported before kickoff by those who played the pick: if lower than the price QUORUM had read,
  // the register uses the reported one (the price really available), so results and CLV are not flattered.
  const reports = await priceReports().catch(() => ({} as Record<string, PriceReport>));
  const real = (l: any) => { const r = reports[l.fixtureId + ':' + l.market]; return r && r.odds < l.odds && Date.parse(r.at) < Date.parse(l.kickoff) ? r.odds : l.odds; };
  const rows = (await db().prepare("SELECT id,kind,legs,odds,p,result,created_at FROM scanner_tickets WHERE kind IN ('tipster-singola','tipster-doppia') ORDER BY created_at DESC LIMIT 600").all<any>()).results;
  return withClosing(rows.map(r => { const legs = JSON.parse(r.legs).map((l: any) => ({ fixtureId: l.fixtureId, competition: l.competition, market: l.market, label: l.label, odds: real(l), bookmaker: l.bookmaker, kickoff: l.kickoff }));
    return { id: r.id, kind: r.kind, legs, odds: legs.reduce((q: number, l: any) => q * l.odds, 1), p: r.p, result: r.result ?? null, createdAt: r.created_at }; }));
}
export async function myRecords(owner: string): Promise<CenterRec[]> {
  const rows = (await db().prepare("SELECT id,fixture_id,competition,market,odds,probability,status,snapshot,created_at FROM bets WHERE owner=? AND fixture_id NOT LIKE 'system:%' ORDER BY created_at DESC LIMIT 400").bind(owner).all<any>()).results;
  return withClosing(rows.map(r => {
    let snap: any = {}; try { snap = JSON.parse(r.snapshot); } catch { }
    const legs = Array.isArray(snap.legs) && snap.legs.length ? snap.legs.map((l: any) => ({ fixtureId: l.fixtureId, competition: l.competition, market: l.market, label: l.label, odds: l.odds, kickoff: l.kickoff }))
      : [{ fixtureId: r.fixture_id, competition: r.competition, market: r.market, odds: r.odds, kickoff: snap.kickoff }];
    return { id: r.id, kind: legs.length > 1 ? 'multipla' : 'singola', legs, odds: r.odds, p: r.probability, result: ['won', 'lost', 'void'].includes(r.status) ? r.status : null, createdAt: r.created_at };
  }));
}

// First scan of each upcoming fixture and the scan of about 3 hours ago: the reference points of the movements.
async function snapshots(fixtures: string[]) {
  const nowIso = new Date().toISOString(), prevIso = new Date(Date.now() - 2.5 * 3600000).toISOString();
  const open = new Map<string, { at: string; markets: any }>(), prev = new Map<string, { at: string; markets: any }>();
  for (let i = 0; i < fixtures.length; i += 40) {
    const part = fixtures.slice(i, i + 40);
    const res = await db().batch(part.flatMap(id => [
      db().prepare('SELECT fixture_id,markets,created_at FROM scanner_matches WHERE fixture_id=? ORDER BY created_at ASC LIMIT 1').bind(id),
      db().prepare('SELECT fixture_id,markets,created_at FROM scanner_matches WHERE fixture_id=? AND created_at<=? ORDER BY created_at DESC LIMIT 1').bind(id, prevIso),
    ]));
    res.forEach((x: any, j: number) => { const row = x.results?.[0]; if (!row || row.created_at > nowIso) return; (j % 2 ? prev : open).set(row.fixture_id, { at: row.created_at, markets: JSON.parse(row.markets) }); });
  }
  return { open, prev };
}

export async function buildCenter(source: 'metodo' | 'mie' = 'metodo', owner?: string) {
  const [lp, recs] = await Promise.all([latestPredictions(), source === 'mie' && owner ? myRecords(owner) : methodRecords()]);
  const rows = lp.matches as any[], snaps = await snapshots(rows.map(r => r.fixture_id));
  const moves = movements(rows, snaps.open, snaps.prev), seg = segments(recs);
  // The checklist's "history" uses QUORUM's tipster record (larger and objective) also when you look at your plays.
  const methodSeg = source === 'metodo' ? seg : segments(await methodRecords());
  // Cup context (league phase standings): motivation and rotation risk for every match.
  const cup: Record<string, any> = {};
  try { const { allStandings } = await import('./sportmonks'); const { cupContext } = await import('./cup-context'); const st = await allStandings();
    for (const r of rows) { const [h, a] = String(r.fixture).split(' – '); const lg = st.leagues.find((x: any) => x.league === r.competition); cup[r.fixture_id] = cupContext(lg?.rows as any, h, a); } } catch { }
  const opp = opportunities(rows, moves, methodSeg, { equityCents: 0, capBps: 2000, cup });
  return { at: new Date().toISOString(), run: lp.run ? { finished_at: lp.run.finished_at } : null, source, performance: performance(recs), segments: seg, streaks: streaks(recs), moves, margins: margins(rows), opportunities: opp };
}

// After every scan: the method's analysis is saved, so the page opens instantly.
export async function refreshCenter() {
  const out = await buildCenter('metodo');
  await db().prepare("INSERT INTO model_state (id,built_at,payload) VALUES ('tipster-center',?,?) ON CONFLICT(id) DO UPDATE SET built_at=excluded.built_at,payload=excluded.payload").bind(out.at, JSON.stringify(out)).run();
  return out;
}
export async function storedCenter() {
  const row = await db().prepare("SELECT built_at,payload FROM model_state WHERE id='tipster-center'").first<{ built_at: string; payload: string }>().catch(() => null);
  const last = await db().prepare("SELECT finished_at FROM scanner_runs WHERE status='ok' ORDER BY started_at DESC LIMIT 1").first<{ finished_at: string }>().catch(() => null);
  // Rebuilt when a scan is newer or the saved analysis predates a new field (format version).
  if (row && (!last || row.built_at >= last.finished_at)) { const x = JSON.parse(row.payload); if (x.performance?.curve && x.opportunities?.doubles) return x; }
  return refreshCenter();
}

// Prices reported by users (kept 3 days).
export async function priceReports(): Promise<Record<string, PriceReport>> {
  const row = await db().prepare("SELECT payload FROM model_state WHERE id='it-reports'").first<{ payload: string }>().catch(() => null);
  return row ? JSON.parse(row.payload) : {};
}
async function saveReports(all: Record<string, PriceReport>) {
  const now = Date.now();
  for (const [k, v] of Object.entries(all)) if (now - Date.parse(v.at) > 3 * 86400000) delete all[k];
  await db().prepare("INSERT INTO model_state (id,built_at,payload) VALUES ('it-reports',?,?) ON CONFLICT(id) DO UPDATE SET built_at=excluded.built_at,payload=excluded.payload").bind(new Date().toISOString(), JSON.stringify(all)).run();
}

// Targeted pre-kickoff check (hourly cron): for the Centro's A/B proposals starting in 1–3.5 hours, re-reads the
// Italian prices of that match (one request, every bookmaker) and writes them as price reports. The opportunity
// is then re-graded: if the price has dropped below value it becomes C ("non giocare"); the method's register
// uses the lower price, the one really available. Never more than AUTO_PER_DAY requests a day.
export const AUTO_PER_DAY = 3;
export async function autoCheckPrices(t = Date.now()) {
  const c = await storedCenter();
  const opp = applyReports(c.opportunities, await priceReports());
  // Free plan: 3 checks a day, 1–3.5 h before kickoff. Paid plan: up to 100 a day, every A/B within 12 h, every 2 h.
  const plan = await oddsPlan();
  // Free plan: no automatic checks — the requests are kept for the users' own "Quote adesso" button.
  if (!plan.paid) return { checked: 0 };
  const perDay = 100, maxH = plan.paid ? 12 : 3.5, minH = plan.paid ? 0.5 : 1, gapH = plan.paid ? 2 : 6;
  const due = opp.list.filter((o: any) => o.grade !== 'C' && Date.parse(o.kickoff) - t > minH * 3600000 && Date.parse(o.kickoff) - t < maxH * 3600000);
  if (!due.length) return { checked: 0 };
  const it = await italianOdds().catch(() => null); if (!it) return { checked: 0 };
  const reports = await priceReports(); let checked = 0;
  const seen = new Set<string>();
  for (const o of due) {
    const [home, away] = String(o.fixture).split(' – ');
    const fx = matchItalian({ home, away, kickoff: o.kickoff, competition: o.competition }, it);
    if (!fx?.id || seen.has(fx.id)) continue; seen.add(fx.id);
    const last = await lastCheckAt(fx.id); if (last && t - Date.parse(last) < gapH * 3600000) continue;
    const chk = await checkFixture(fx.id, { maxToday: perDay }); if (!chk) break;
    checked++;
    for (const x of opp.list.filter((y: any) => y.fixtureId === o.fixtureId)) {
      const q: Record<string, { odds: number }> | undefined = chk.quotes[x.market]; if (!q) continue;
      const book = q.Lottomatica ? 'Lottomatica' : Object.keys(q)[0]; const odds = q[book]?.odds; if (!(odds > 1)) continue;
      // Same safety as the scan: a price far from the true probability is a feed error, not a real offer.
      const edge = x.pTrue * odds - 1; if (edge > 0.25 || edge < -0.4) continue;
      reports[x.fixtureId + ':' + x.market] = { odds: Math.round(odds * 100) / 100, at: new Date(t).toISOString(), book: 'auto:' + book };
    }
  }
  if (checked) await saveReports(reports);
  return { checked };
}

export async function reportPrice(key: string, odds: number) {
  if (!/^sm-\d{1,12}:[A-Za-z0-9]{2,20}$/.test(key) || !(odds > 1 && odds < 1000)) throw new Error('Segnalazione non valida.');
  const all = await priceReports(), now = Date.now();
  for (const [k, v] of Object.entries(all)) if (now - Date.parse(v.at) > 3 * 86400000) delete all[k];
  all[key] = { odds: Math.round(odds * 100) / 100, at: new Date().toISOString() };
  await db().prepare("INSERT INTO model_state (id,built_at,payload) VALUES ('it-reports',?,?) ON CONFLICT(id) DO UPDATE SET built_at=excluded.built_at,payload=excluded.payload").bind(new Date().toISOString(), JSON.stringify(all)).run();
  return true;
}
export async function centerWithReports(source: 'metodo' | 'mie', owner?: string) {
  const c = source === 'mie' && owner ? await buildCenter('mie', owner) : await storedCenter();
  const oddsUsage = await import('./italian-odds').then(m => m.usage()).catch(() => null);
  const { salesGoal } = await import('./tipster-center');
  return { ...c, oddsUsage, goal: c.performance ? salesGoal(c.performance) : null, opportunities: applyReports(c.opportunities, await priceReports()) };
}

// ---- On-demand refresh ("Quote adesso"): one request reads every Italian bookmaker for that match, right now. ----
// A check less than 15 minutes old is reused at no cost. Each user has a small daily allowance so the free plan
// (250 requests a month for everyone) lasts the whole month.
export const REFRESH_PER_DAY = { user: 5, owner: 20 }, REUSE_MIN = 15;
async function userCounts(): Promise<{ day: string; n: Record<string, number> }> {
  const d = new Date().toISOString().slice(0, 10);
  const row = await db().prepare("SELECT payload FROM model_state WHERE id='oddspapi:users'").first<{ payload: string }>().catch(() => null);
  const u = row ? JSON.parse(row.payload) : null;
  return u?.day === d ? u : { day: d, n: {} };
}
export async function refreshMatch(fixtureId: string, user: string, owner: boolean, t = Date.now()) {
  if (!/^sm-\d{1,12}$/.test(fixtureId)) throw new Error('Partita non valida.');
  const row = await db().prepare("SELECT fixture_id,fixture,competition,kickoff,markets FROM scanner_matches WHERE fixture_id=? ORDER BY created_at DESC LIMIT 1").bind(fixtureId).first<any>();
  if (!row) throw new Error('Partita non trovata.');
  if (Date.parse(row.kickoff) < t - 5 * 60000) throw new Error('La partita è già iniziata.');
  const [home, away] = String(row.fixture).split(' – ');
  const it = await italianOdds(); const fx = it ? matchItalian({ home, away, kickoff: row.kickoff, competition: row.competition }, it) : null;
  if (!fx?.id) throw new Error('Questa partita non è quotata dai bookmaker italiani collegati.');
  const last = await lastCheckAt(fx.id), cap = owner ? REFRESH_PER_DAY.owner : REFRESH_PER_DAY.user;
  const counts = await userCounts(); let chk = null, reused = false;
  if (last && t - Date.parse(last) < REUSE_MIN * 60000) { chk = await storedCheck(fx.id); reused = true; }
  if (!chk) {
    if ((counts.n[user] ?? 0) >= cap) throw new Error('Hai usato i ' + cap + ' aggiornamenti di oggi. Domani se ne aggiungono altri.');
    chk = await checkFixture(fx.id, { maxToday: 999 });
    if (!chk) throw new Error('Aggiornamenti del mese esauriti per il piano gratuito: le quote si aggiornano comunque due volte al giorno.');
    counts.n[user] = (counts.n[user] ?? 0) + 1;
    await db().prepare("INSERT INTO model_state (id,built_at,payload) VALUES ('oddspapi:users',?,?) ON CONFLICT(id) DO UPDATE SET built_at=excluded.built_at,payload=excluded.payload").bind(new Date(t).toISOString(), JSON.stringify(counts)).run();
  }
  // The fresh prices become price reports: every Centro proposal on this match is re-graded at once.
  const mk = JSON.parse(row.markets), reports = await priceReports(), at = Object.values(chk.at)[0] ?? new Date(t).toISOString(), quotes: Record<string, Record<string, number>> = {};
  for (const [k, q] of Object.entries(chk.quotes)) {
    const p = sharpOf(mk, k), book = q.Lottomatica ? 'Lottomatica' : Object.keys(q)[0], odds = q[book]?.odds;
    if (!(odds > 1)) continue;
    if (p !== null) { const edge = p * odds - 1; if (edge > 0.25 || edge < -0.4) continue; }
    quotes[k] = Object.fromEntries(Object.entries(q).filter(([b]) => b !== 'Planetwin365').map(([b, v]) => [b, v.odds]));
    if (!reused) reports[fixtureId + ':' + k] = { odds: Math.round(odds * 100) / 100, at, book: 'agg:' + book };
  }
  if (!reused) {
    await saveReports(reports);
    // Also written on the match itself, so Pronostici and Costruisci show the fresh prices and the time of the reading.
    for (const [k, q] of Object.entries(quotes)) if (mk[k]) mk[k].it = { ...q, ...(q.Lottomatica ? { Planetwin365: q.Lottomatica } : {}) };
    mk.itAt = { ...(mk.itAt ?? {}), ...chk.at };
    await db().prepare('UPDATE scanner_matches SET markets=? WHERE fixture_id=? AND run_id=(SELECT run_id FROM scanner_matches WHERE fixture_id=? ORDER BY created_at DESC LIMIT 1)').bind(JSON.stringify(mk), fixtureId, fixtureId).run();
  }
  const u = await usage();
  return { fixture: row.fixture, at, reused, quotes, left: Math.max(0, cap - (counts.n[user] ?? 0)), month: { used: u.n, limit: (await oddsPlan()).limit } };
}
