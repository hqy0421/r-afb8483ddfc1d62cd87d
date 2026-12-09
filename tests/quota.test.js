import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseManual } from '../app/document/parse.js';
import { Catalog } from '../app/document/catalog.js';
import {
  blockNodeCost,
  normalizeNodeQuota,
  planNodeResidency,
  residencySignature,
} from '../app/residency/node-quota.js';

const data = JSON.parse(readFileSync(new URL('../app/samples/estuary.json', import.meta.url)));
const catalog = new Catalog(parseManual(data));
const bigTable = catalog.find('reading-123');

function costAtFactory(extra = new Map()) {
  return index => {
    const entry = catalog.at(index);
    if (extra.has(entry.key)) return extra.get(entry.key);
    return blockNodeCost(entry.block, false);
  };
}

test('block node cost matches the rendered article tree, including the 90-row table', () => {
  // reading-123: 3 columns, 90 rows, 3 paragraphs -> 376 element nodes total.
  assert.equal(bigTable.block.kind, 'table');
  assert.equal(bigTable.block.rows.length, 90);
  assert.equal(blockNodeCost(bigTable.block, false), 376);
  assert.equal(catalog.find('reading-1').key, 'reading-1');
  assert.equal(blockNodeCost(catalog.find('reading-1').block), 7);
  // reading-5 is the first procedure: base 6 + 5 paragraph <p> +
  // ol(1) + 6 steps * (li + strong + p = 3) = 30.
  assert.equal(catalog.find('reading-5').block.kind, 'procedure');
  assert.equal(blockNodeCost(catalog.find('reading-5').block), 30);
  // reading-3 is a small 3-column, 8-row table: 6 + 3 paragraphs +
  // 4 + 3 columns + 8 * (3 + 1) = 48.
  assert.equal(blockNodeCost(catalog.find('reading-3').block), 48);
  // Expanded record notes add one <p> per note.
  const record = catalog.entries.find(entry => entry.block.kind === 'record');
  assert.ok(blockNodeCost(record.block, true) > blockNodeCost(record.block, false));
});

test('quota normalization treats empty as unlimited and clamps the range', () => {
  assert.equal(normalizeNodeQuota(null), null);
  assert.equal(normalizeNodeQuota(''), null);
  assert.equal(normalizeNodeQuota(undefined), null);
  assert.equal(normalizeNodeQuota(240.9), 240);
  assert.equal(normalizeNodeQuota(99999), 5000);
  assert.throws(() => normalizeNodeQuota(-1), RangeError);
  assert.throws(() => normalizeNodeQuota('lots'), RangeError);
});

test('unlimited quota keeps the whole pixel-margin interval (legacy behavior)', () => {
  const plan = planNodeResidency({
    windowFirst: 118,
    windowLast: 122,
    visibleFirst: 119,
    visibleLast: 121,
    costAt: costAtFactory(),
    quota: null,
    direction: 1,
  });
  assert.equal(plan.first, 118);
  assert.equal(plan.last, 122);
  assert.deepEqual(plan.core, [119, 120, 121]);
  assert.equal(plan.quotaActive, false);
  assert.ok(plan.nodes > plan.coreNodes);
});

test('an expensive off-screen reserve is excluded while the small visible core stays', () => {
  // Core indices 119..121 = reading-120/121/122 (costs 11+7+8 = 26). The
  // nearest downward window block is reading-123 (index 122, 376 nodes),
  // fully off-screen; the one upward window block reading-119 costs only 13.
  const plan = planNodeResidency({
    windowFirst: 118,
    windowLast: 122,
    visibleFirst: 119,
    visibleLast: 121,
    costAt: costAtFactory(),
    quota: 120,
    direction: 1,
  });
  assert.equal(plan.first, 118, 'the cheap upward reserve is admitted');
  assert.equal(plan.last, 121, 'the 376-node table must not be mounted as a reserve');
  assert.ok(!plan.core.includes(122));
  assert.equal(plan.coreOverQuota, false);
  assert.ok(plan.nodes <= 120);
  assert.deepEqual(plan.sides.down.added, []);
  assert.equal(plan.sides.down.stopped, true);
  assert.equal(plan.sides.down.reason, 'node-quota');
  // The interval stays contiguous and contains the core.
  for (let i = plan.first; i <= plan.last; i++) assert.ok(i >= 118 && i <= 121);
  assert.ok(!plan.expansions.some(item => item.index === 122));
});

test('the visible core is rendered in full even when it alone exceeds the quota', () => {
  // The big table intersects the viewport: it is part of the core and must be
  // kept whole despite costing far more than the quota.
  const plan = planNodeResidency({
    windowFirst: 120,
    windowLast: 123,
    visibleFirst: 120,
    visibleLast: 122, // reading-123 is index 122
    costAt: costAtFactory(),
    quota: 60,
    direction: 1,
  });
  assert.deepEqual(plan.core, [120, 121, 122]);
  assert.equal(plan.first, 120);
  assert.equal(plan.last, 122);
  assert.equal(plan.coreNodes, 7 + 8 + 376); // reading-121=7? indices: 120=reading-121(7),121=reading-122(8),122=table
  assert.equal(plan.coreOverQuota, true);
  assert.equal(plan.budget, 0);
  assert.equal(plan.nodes, plan.coreNodes);
});

test('direction priority gives the new direction the remaining adjacent budget first', () => {
  // Core is the single block at index 12 (cost 10); the nearest reserve on
  // each side costs 50 and every farther block costs 10. Quota 60 leaves
  // budget 50, so exactly one nearest reserve fits and the active direction
  // wins it; no leftover budget reaches the other side or distance two.
  const costAt = index => {
    if (index === 11 || index === 13) return 50; // nearest reserves each side
    return 10; // core and all farther blocks
  };
  const down = planNodeResidency({
    windowFirst: 10, windowLast: 14, visibleFirst: 12, visibleLast: 12,
    costAt, quota: 60, direction: 1,
  });
  // round 1 active(down) index13 costs 50 -> added, budget exhausted;
  // up nearest index11 costs 50 -> blocked; later rounds stay blocked.
  assert.deepEqual(down.sides.down.added, [13]);
  assert.deepEqual(down.sides.up.added, []);
  assert.equal(down.last, 13);
  assert.equal(down.first, 12);
  assert.equal(down.nodes, 60);

  const up = planNodeResidency({
    windowFirst: 10, windowLast: 14, visibleFirst: 12, visibleLast: 12,
    costAt, quota: 60, direction: -1,
  });
  assert.deepEqual(up.sides.up.added, [11]);
  assert.deepEqual(up.sides.down.added, []);
  assert.equal(up.first, 11);
  assert.equal(up.last, 12);
  assert.equal(up.nodes, 60);
});

test('quota retraction releases outer reserves before touching the visible core', () => {
  // Generous quota first admits a far reserve; a tighter quota retracts from
  // the edges toward the core while the core interval is unchanged.
  const costAt = index => 10;
  const generous = planNodeResidency({
    windowFirst: 0, windowLast: 8, visibleFirst: 4, visibleLast: 4,
    costAt, quota: 1000, direction: 0,
  });
  assert.equal(generous.first, 0);
  assert.equal(generous.last, 8);
  const tight = planNodeResidency({
    windowFirst: 0, windowLast: 8, visibleFirst: 4, visibleLast: 4,
    costAt, quota: 50, direction: 0,
  });
  // core 10 + budget 40 admits exactly two nearest reserves per side (indices
  // 3,5 at distance 1 and 2,6 at distance 2); the distance-3 edges do not fit.
  assert.equal(tight.first, 2);
  assert.equal(tight.last, 6);
  assert.equal(tight.nodes, 50);
  assert.deepEqual(tight.core, [4]);
  assert.ok(tight.first > generous.first || tight.last < generous.last);
});

test('signature captures DOM and queue state for convergence checks', () => {
  const snapshot = {
    resident: 2, dom: 30,
    entries: [{ key: 'reading-1', nodes: 7, visible: 200 }],
    range: { first: 0, last: 1 },
    quota: { active: true, quota: 240, first: 0, last: 1 },
    observer: { queued: 0 },
    commitQueued: false,
  };
  const sig = residencySignature(snapshot);
  assert.match(sig, /reading-1:7:200/);
  assert.equal(residencySignature({ ...snapshot, dom: 31 }), residencySignature({ ...snapshot, dom: 31 }));
  assert.notEqual(residencySignature(snapshot), residencySignature({ ...snapshot, dom: 31 }));
  assert.match(residencySignature({ ...snapshot, commitQueued: true }), /ticket=1/);
});
