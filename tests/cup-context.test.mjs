import test from 'node:test';
import assert from 'node:assert/strict';
import { teamStatus, cupContext, contextAgainst } from '../lib/cup-context.ts';

// 36 teams after 7 matchdays: team 1 on 21 pts, the rest spread down to 0.
const rows = Array.from({ length: 36 }, (_, i) => ({ position: i + 1, name: 'Team ' + String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26)), points: 36 - i, played: 7 }));
test('league phase status', () => {
  assert.equal(teamStatus(rows, rows[0].name).status, 'top8-certo');   // 36 pts: only 3 rivals can still reach it
  assert.equal(teamStatus(rows, rows[35].name).status, 'fuori-certo'); // 1 pt, max 4: 32 rivals already above
  assert.equal(teamStatus(rows, rows[12].name).status, 'in-corsa');
});
test('rotation risk against the chosen side', () => {
  const ctx = cupContext(rows, rows[0].name, rows[12].name);
  assert.equal(ctx.rotation, 'home');
  assert.equal(contextAgainst(ctx, 'home'), true);   // betting on the team that may rotate
  assert.equal(contextAgainst(ctx, 'away'), false);
  assert.equal(contextAgainst(null, 'home'), null);
});
