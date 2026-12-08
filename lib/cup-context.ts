// Cup context for a match of the UEFA league phase (36 teams, 8 matchdays): who still has something to play for.
// Professional tipsters price motivation: a team already sure of the top 8, or already out, rotates and plays
// softer; a team fighting for 8th or 24th place pushes. Pure logic, tested.
import { normalizeTeam, sameTeam } from './scanner-contract.ts';
// Strict lookup: the same normalized name, otherwise a loose match only when it is unique ("Real" alone is ambiguous).
function findRow(rows: CupRow[], name: string) {
  const n = normalizeTeam(name).join(' '), exact = rows.find(x => normalizeTeam(x.name).join(' ') === n);
  if (exact) return exact; const loose = rows.filter(x => sameTeam(x.name, name)); return loose.length === 1 ? loose[0] : undefined;
}

export type CupRow = { position: number; name: string; points: number; played: number | null };
export type CupStatus = 'top8-certo' | 'fuori-certo' | 'in-corsa' | 'sconosciuto';
export type CupContext = { home: CupStatus; away: CupStatus; left: number; note: string; rotation: 'home' | 'away' | 'both' | null };

const GAMES = 8;
// Status after `played` matches: certain of the top 8 if even 9th place at full points cannot reach it, out if
// it cannot reach 24th place even winning everything left.
export function teamStatus(rows: CupRow[], name: string): { status: CupStatus; left: number } {
  const r = findRow(rows, name); if (!r || rows.length < 30) return { status: 'sconosciuto', left: 0 };
  const most = Math.max(...rows.map(x => x.played ?? 0));
  const leftOf = (x: CupRow) => Math.max(0, GAMES - (x.played ?? most)), left = leftOf(r);
  const others = rows.filter(x => x !== r);
  // Certain of the top 8: at most 7 rivals can still reach (or tie) its current points.
  const canPass = others.filter(x => x.points + 3 * leftOf(x) >= r.points).length;
  if (canPass <= 7) return { status: 'top8-certo', left };
  // Certain to be out: at least 24 rivals already have more points than it can reach.
  const above = others.filter(x => x.points > r.points + 3 * left).length;
  if (above >= 24) return { status: 'fuori-certo', left };
  return { status: 'in-corsa', left };
}

export function cupContext(rows: CupRow[] | undefined, home: string, away: string): CupContext | null {
  if (!rows?.length) return null;
  const h = teamStatus(rows, home), a = teamStatus(rows, away);
  if (h.status === 'sconosciuto' && a.status === 'sconosciuto') return null;
  const relaxed = (s: CupStatus) => s === 'top8-certo' || s === 'fuori-certo';
  const rotation = relaxed(h.status) && relaxed(a.status) ? 'both' : relaxed(h.status) ? 'home' : relaxed(a.status) ? 'away' : null;
  const say = (s: CupStatus) => s === 'top8-certo' ? 'già sicura degli ottavi' : s === 'fuori-certo' ? 'già eliminata' : s === 'in-corsa' ? 'ancora in corsa' : 'situazione non nota';
  const note = home + ' ' + say(h.status) + ', ' + away + ' ' + say(a.status) + (Math.max(h.left, a.left) ? ' · ' + Math.max(h.left, a.left) + ' giornate alla fine' : ' · ultima giornata');
  return { home: h.status, away: a.status, left: Math.max(h.left, a.left), note, rotation };
}

// Does the context work against the chosen outcome? Betting ON a team that may rotate (or AGAINST a team that
// needs the result) is the risky side.
export function contextAgainst(ctx: CupContext | null, market: string): boolean | null {
  if (!ctx || !ctx.rotation) return ctx ? false : null;
  const onHome = /^(home|homeDraw)$/.test(market), onAway = /^(away|drawAway)$/.test(market);
  if (ctx.rotation === 'both') return /^over|^btts$/.test(market) ? true : false;
  if (onHome) return ctx.rotation === 'home';
  if (onAway) return ctx.rotation === 'away';
  return false;
}
