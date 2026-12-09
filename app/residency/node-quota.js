// Node-cost aware residency planning for the reading surface.
//
// The reader virtualizes at *block* granularity: one mounted reading is one
// whole <article> element, so a 90-row table is a single block worth hundreds
// of DOM nodes. The pixel margin window (geometry/window.js) decides which
// blocks are spatial candidates; this planner then spends a node quota on the
// off-screen reserve expansion.
//
// Two rules are non-negotiable:
//   1. The visible core (blocks intersecting the real viewport) is always
//      resident in full. If the visible content itself costs more than the
//      quota, the quota is reported as exceeded but nothing visible is
//      clipped.
//   2. The resident set stays a contiguous index interval. The layer is
//      absolutely positioned and translated to the prefix-sum top of its first
//      mounted block, so gaps would misalign every later block. Quota pressure
//      therefore retracts the outermost reserve edges first; visible blocks are
//      never evicted.

export const DEFAULT_NODE_QUOTA = 240;
export const MAX_NODE_QUOTA = 5000;

/**
 * Normalize a quota value. `null`/`undefined`/`''` means the quota is disabled
 * (the plain pixel-margin window is used, preserving the legacy behavior).
 */
export function normalizeNodeQuota(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new RangeError('Node quota must be a non-negative number of nodes, or empty for unlimited');
  }
  return Math.min(MAX_NODE_QUOTA, Math.floor(number));
}

/**
 * Exact structural DOM node cost of a rendered block. This mirrors the element
 * tree built by createBlock() in residency/block-view.js and the count used by
 * inspectReading() (`getElementsByTagName('*').length + 1` for the article).
 * Keeping the formula in lock-step lets the planner price a block before it is
 * mounted; mount() records the measured count and overrides this estimate.
 */
export function blockNodeCost(block, expanded = false) {
  // article root (1) + .reading-inner (1) + header (1) + two meta spans (2)
  // + h2 title (1) = 6, plus one <p> per paragraph.
  let cost = 6 + (Array.isArray(block.paragraphs) ? block.paragraphs.length : 0);
  switch (block.kind) {
    case 'table': {
      // table(1) thead(1) head row(1) + one <th> per column + tbody(1)
      // + per body row: <tr>(1) + one <td> per column.
      const columns = block.columns.length;
      cost += 4 + columns + block.rows.length * (columns + 1);
      break;
    }
    case 'procedure':
      // ol.procedure(1) + per step: <li>(1) + strong.step-title(1) + <p>(1).
      cost += 1 + 3 * block.steps.length;
      break;
    case 'record':
      // field-note wrapper(1) + toggle button(1) + note body(1)
      // + one <p> per note while expanded.
      cost += 3 + (expanded ? block.notes.length : 0);
      break;
    default:
      break;
  }
  return cost;
}

/** Cost of one catalog entry, preferring the exact count recorded at mount. */
export function entryNodeCost(entry, expanded, exactCosts = null) {
  const exact = exactCosts?.get?.(entry.key);
  if (Number.isInteger(exact) && exact > 0) return exact;
  return blockNodeCost(entry.block, expanded?.has?.(entry.key) ?? false);
}

function asIndex(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.trunc(number);
}

/**
 * Plan the contiguous resident interval.
 *
 * @param {object} input
 * @param {number} input.windowFirst   first block of the pixel-margin window
 * @param {number} input.windowLast     last block of the pixel-margin window
 * @param {number} input.visibleFirst   first block intersecting the viewport
 * @param {number} input.visibleLast    last block intersecting the viewport
 * @param {(index:number)=>number} [input.costAt] node cost per block index
 * @param {number|null} [input.quota] total resident node budget; null disables
 * @param {-1|0|1} [input.direction] newest scroll direction (1 = forward/down,
 *   -1 = backward/up). The active side claims the next adjacent reserve first
 *   in each proximity round, so a fast reversal hands the freed budget to the
 *   new direction's neighbors on the next reconciliation.
 * @returns {object} selection with first/last (inclusive), core accounting,
 *   per-side expansion records and quota diagnostics.
 */
export function planNodeResidency(input = {}) {
  const rawWF = asIndex(input.windowFirst);
  const rawWL = asIndex(input.windowLast);
  const wf = Math.min(rawWF, rawWL);
  const wl = Math.max(rawWF, rawWL);
  let vf = Math.max(wf, Math.min(wl, asIndex(input.visibleFirst, wf)));
  let vl = Math.max(wf, Math.min(wl, asIndex(input.visibleLast, vf)));
  if (vl < vf) [vf, vl] = [vl, vf];

  const costAt = typeof input.costAt === 'function' ? input.costAt : () => 1;
  const cost = index => {
    const value = Number(costAt(index));
    return Number.isFinite(value) && value > 0 ? value : 1;
  };

  const quotaActive = input.quota !== null && input.quota !== undefined &&
    Number.isFinite(Number(input.quota));
  const limit = quotaActive ? Math.max(0, Math.floor(Number(input.quota))) : null;
  const direction = Number(input.direction) > 0 ? 1 : Number(input.direction) < 0 ? -1 : 0;

  const sides = {
    up: { added: [], nodes: 0, stopped: false, reason: '' },
    down: { added: [], nodes: 0, stopped: false, reason: '' },
  };
  const expansions = [];

  const addExpansion = (side, index, blockCost) => {
    const state = sides[side];
    state.added.push(index);
    state.nodes += blockCost;
    expansions.push({ side, index, nodes: blockCost });
  };

  let coreNodes = 0;
  const core = [];
  for (let index = vf; index <= vl; index++) {
    core.push(index);
    coreNodes += cost(index);
  }

  const plan = {
    first: vf,
    last: vl,
    windowFirst: wf,
    windowLast: wl,
    visibleFirst: vf,
    visibleLast: vl,
    core,
    coreNodes,
    reserveNodes: 0,
    nodes: coreNodes,
    quota: limit,
    quotaActive,
    coreOverQuota: quotaActive && coreNodes > limit,
    budget: quotaActive ? Math.max(0, limit - coreNodes) : null,
    remainingBudget: quotaActive ? Math.max(0, limit - coreNodes) : null,
    direction,
    expansions,
    sides,
  };

  if (!quotaActive) {
    // Legacy behavior: every block inside the pixel margin window is resident.
    for (let index = wf; index < vf; index++) addExpansion('up', index, cost(index));
    for (let index = vl + 1; index <= wl; index++) addExpansion('down', index, cost(index));
    plan.first = wf;
    plan.last = wl;
    plan.reserveNodes = sides.up.nodes + sides.down.nodes;
    plan.nodes = coreNodes + plan.reserveNodes;
    return plan;
  }

  let remaining = plan.budget;
  const activeSide = direction === 1 ? 'down' : direction === -1 ? 'up' : null;
  const maxDistance = Math.max(vf - wf, wl - vl);

  for (let distance = 1; distance <= maxDistance; distance++) {
    // Nearest blocks first at every distance; within a round the direction the
    // reader is currently moving toward gets first claim on the remaining
    // budget. A side whose next contiguous block does not fit stops expanding
    // (an expensive off-screen reserve is released instead of starving the
    // visible core).
    const round = activeSide
      ? [activeSide, activeSide === 'up' ? 'down' : 'up']
      : ['up', 'down'];
    for (const side of round) {
      const state = sides[side];
      if (state.stopped) continue;
      const index = side === 'up' ? vf - distance : vl + distance;
      if (index < wf || index > wl) {
        state.stopped = true;
        state.reason = 'window-edge';
        continue;
      }
      const blockCost = cost(index);
      if (blockCost > remaining) {
        state.stopped = true;
        state.reason = 'node-quota';
        continue;
      }
      remaining -= blockCost;
      addExpansion(side, index, blockCost);
    }
  }

  plan.first = vf - sides.up.added.length;
  plan.last = vl + sides.down.added.length;
  plan.reserveNodes = sides.up.nodes + sides.down.nodes;
  plan.nodes = coreNodes + plan.reserveNodes;
  plan.remainingBudget = remaining;
  return plan;
}

/**
 * Compact stability signature of a surface inspection. The walk waits for this
 * signature (plus an idle observer/commit queue) to repeat across frames so
 * station classification reads the converged real DOM rather than a transient
 * reserve set left by a fast move or reverse scroll.
 */
export function residencySignature(snapshot) {
  if (!snapshot) return '';
  const entries = (snapshot.entries ?? [])
    .map(entry => entry.key + ':' + entry.nodes + ':' + entry.visible)
    .join('|');
  const range = snapshot.range ?? {};
  const quota = snapshot.quota ?? {};
  return [
    entries,
    'resident=' + snapshot.resident,
    'dom=' + snapshot.dom,
    'range=' + range.first + '..' + range.last,
    'quota=' + (quota.active ? quota.quota : 'off') + ':' + quota.first + '..' + quota.last,
    'queued=' + (snapshot.observer?.queued ?? 0),
    'ticket=' + (snapshot.commitQueued ? 1 : 0),
  ].join('//');
}
