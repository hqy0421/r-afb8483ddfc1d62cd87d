import { HeightIndex } from '../geometry/heights.js';
import { planWindow, snapshotAnchor, resolveAnchor, overlapAt, pageTarget } from '../geometry/window.js';
import { createBlock, inspectReading } from './block-view.js';
import { BoxObserver } from './measurement.js';
import {
  DEFAULT_NODE_QUOTA,
  normalizeNodeQuota,
  planNodeResidency,
  blockNodeCost,
  residencySignature,
} from './node-quota.js';

export class ReadingSurface {
  constructor(catalog, viewport, canvas, layer, onFrame) {
    this.catalog = catalog;
    this.viewport = viewport;
    this.canvas = canvas;
    this.layer = layer;
    this.onFrame = onFrame;
    this.expanded = new Set();
    this.nodes = new Map();
    // Exact rendered node counts per key, recorded at mount/disclosure so the
    // quota planner prices blocks from measured DOM rather than estimates.
    this.costs = new Map();
    this.heights = new HeightIndex(catalog, viewport.clientWidth, this.expanded);
    this.margin = 500;
    // Node budget for the resident interval. Visible blocks are always kept
    // whole; the quota only bounds off-screen reserve expansion. null = off.
    this.nodeQuota = DEFAULT_NODE_QUOTA;
    this.quotaPlan = null;
    // Direction of the newest scroll movement (-1 up/back, 0 unknown, 1 down).
    this.direction = 0;
    this.directionTop = viewport.scrollTop;
    this.ticket = null;
    this.disposed = false;
    this.reasons = new Set();
    this.counters = { commits: 0, mounted: 0, evicted: 0, corrections: 0, changed: 0, quotaTrims: 0 };
    this.observer = new BoxObserver(() => this.schedule('measure'));
    this.viewportObserver = new ResizeObserver(() => this.schedule('viewport'));
    this.viewportObserver.observe(viewport);
    this.scroll = () => {
      this.noteDirection(this.viewport.scrollTop);
      this.schedule('scroll');
    };
    viewport.addEventListener('scroll', this.scroll, { passive: true });
    this.commit(performance.now());
  }

  get anchor() {
    return snapshotAnchor(this.catalog, this.heights, this.viewport.scrollTop);
  }

  setMargin(value) {
    if (!Number.isFinite(value) || value < 0 || value > 6000) return false;
    this.margin = value;
    this.schedule('margin');
    return true;
  }

  setNodeQuota(value) {
    let quota;
    try {
      quota = normalizeNodeQuota(value);
    } catch {
      return false;
    }
    if (quota !== this.nodeQuota) {
      this.nodeQuota = quota;
      this.schedule('quota');
    }
    return true;
  }

  /** Record the newest scroll direction from an observed scroll position. */
  noteDirection(top) {
    const delta = top - this.directionTop;
    if (Math.abs(delta) > 0.5) this.direction = delta > 0 ? 1 : -1;
    this.directionTop = top;
  }

  blockCost(index) {
    const entry = this.catalog.at(index);
    if (!entry) return 1;
    const exact = this.costs.get(entry.key);
    if (Number.isInteger(exact) && exact > 0) return exact;
    return blockNodeCost(entry.block, this.expanded.has(entry.key));
  }

  quotaInfo() {
    const plan = this.quotaPlan;
    return {
      quota: this.nodeQuota,
      active: this.nodeQuota !== null,
      direction: this.direction,
      first: plan?.first ?? this.plan?.first ?? null,
      last: plan?.last ?? this.plan?.last ?? null,
      windowFirst: plan?.windowFirst ?? this.plan?.first ?? null,
      windowLast: plan?.windowLast ?? this.plan?.last ?? null,
      visibleFirst: plan?.visibleFirst ?? null,
      visibleLast: plan?.visibleLast ?? null,
      coreNodes: plan?.coreNodes ?? null,
      reserveNodes: plan?.reserveNodes ?? null,
      plannedNodes: plan?.nodes ?? null,
      coreOverQuota: Boolean(plan?.coreOverQuota),
      budget: plan?.budget ?? null,
      remainingBudget: plan?.remainingBudget ?? null,
      expansions: plan?.expansions ?? [],
    };
  }

  /**
   * Resolve once the resident DOM has converged: the inspection signature must
   * repeat for `stable` frames with no queued commit/observer reports. Used by
   * the station walk and by diagnostics; bounded by `timeout`.
   */
  async whenSettled(options = {}) {
    const timeout = options.timeout ?? 2000;
    const stableNeeded = options.stable ?? 3;
    const started = performance.now();
    let signature = '';
    let stable = 0;
    let last = null;
    while (!this.disposed && performance.now() - started < timeout) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const snapshot = this.inspect();
      last = snapshot;
      const next = residencySignature(snapshot);
      const busy = snapshot.commitQueued || snapshot.observer.queued > 0;
      stable = !busy && next === signature ? stable + 1 : 0;
      signature = next;
      if (stable >= stableNeeded) {
        return { settled: true, elapsed: performance.now() - started, snapshot };
      }
    }
    return { settled: false, elapsed: performance.now() - started, snapshot: last };
  }

  schedule(reason) {
    if (this.disposed) return;
    this.reasons.add(reason);
    if (this.ticket !== null) return;
    this.ticket = requestAnimationFrame(time => {
      this.ticket = null;
      this.commit(time);
    });
  }

  evict(key) {
    const node = this.nodes.get(key);
    this.observer.forget(node);
    node.remove();
    this.nodes.delete(key);
    this.costs.delete(key);
    this.counters.evicted++;
  }

  mount(entry) {
    const node = createBlock(entry, this.expanded.has(entry.key), (key, open) => {
      if (open) this.expanded.add(key);
      else this.expanded.delete(key);
      // Expanding/collapsing notes changes the real node count; re-price so
      // the next quota reconciliation sees measured cost.
      const mounted = this.nodes.get(key);
      if (mounted) this.costs.set(key, mounted.getElementsByTagName('*').length + 1);
      this.schedule('disclosure');
    });
    this.nodes.set(entry.key, node);
    this.costs.set(entry.key, node.getElementsByTagName('*').length + 1);
    this.observer.watch(node, entry.index, this.heights.epoch);
    this.counters.mounted++;
    return node;
  }

  reconcile(plan) {
    for (const key of this.nodes.keys()) {
      const index = this.catalog.find(key).index;
      if (index < plan.first || index > plan.last) this.evict(key);
    }
    let cursor = this.layer.firstElementChild;
    for (let index = plan.first; index <= plan.last; index++) {
      const entry = this.catalog.at(index);
      const node = this.nodes.get(entry.key) ?? this.mount(entry);
      if (node !== cursor) this.layer.insertBefore(node, cursor);
      cursor = node.nextElementSibling;
    }
    this.layer.style.transform = 'translateY(' + plan.before + 'px)';
  }

  updateExtent() {
    this.canvas.style.height = this.heights.total + 'px';
  }

  applyAnchor(anchor) {
    const result = resolveAnchor(this.catalog, this.heights, anchor, this.viewport.clientHeight);
    if (result.ok && Math.abs(result.top - this.viewport.scrollTop) > .75) {
      this.viewport.scrollTop = result.top;
      this.counters.corrections++;
    }
    return result;
  }

  commit(frameTime) {
    if (this.disposed) return;
    const start = performance.now();
    const reasons = Array.from(this.reasons);
    this.reasons.clear();
    const anchor = this.anchor;
    const width = this.viewport.clientWidth;
    let reset = false;
    if (width > 0 && width !== this.heights.width) {
      for (const key of this.nodes.keys()) this.evict(key);
      this.heights.reset(width, this.expanded);
      reset = true;
    }
    const changes = [];
    for (const sample of this.observer.take(this.heights.epoch)) {
      const change = this.heights.accept(sample.index, sample.height);
      if (change) changes.push(change);
    }
    this.counters.changed += changes.length;
    this.updateExtent();
    if ((reset || changes.length) && anchor) this.applyAnchor(anchor);
    const windowPlan = planWindow(this.heights, this.viewport.scrollTop, this.viewport.clientHeight, this.margin);
    const quotaPlan = planNodeResidency({
      windowFirst: windowPlan.first,
      windowLast: windowPlan.last,
      visibleFirst: windowPlan.firstVisible,
      visibleLast: windowPlan.lastVisible,
      costAt: index => this.blockCost(index),
      quota: this.nodeQuota,
      direction: this.direction,
    });
    if (quotaPlan.first > windowPlan.first || quotaPlan.last < windowPlan.last) {
      this.counters.quotaTrims++;
    }
    this.quotaPlan = quotaPlan;
    // The quota selection is a contiguous sub-interval of the pixel window;
    // recompute the layer offset from the chosen first block's indexed top so
    // every remaining block keeps its document coordinate. Retracting the
    // reserve edges only removes off-screen nodes — the visible core (and its
    // anchor line) stays aligned and must not jump.
    this.plan = {
      ...windowPlan,
      ...quotaPlan,
      first: quotaPlan.first,
      last: quotaPlan.last,
      before: this.heights.top(quotaPlan.first),
      after: Math.max(0, this.heights.total - this.heights.top(quotaPlan.last + 1)),
    };
    this.reconcile(this.plan);
    this.counters.commits++;
    this.onFrame({
      time: start,
      frameTime,
      duration: performance.now() - start,
      reasons,
      changes: changes.length,
      resident: this.nodes.size,
      top: this.viewport.scrollTop,
    });
  }

  seek(anchor) {
    const result = resolveAnchor(this.catalog, this.heights, anchor, this.viewport.clientHeight);
    if (result.ok) {
      this.noteDirection(result.top);
      this.viewport.scrollTop = result.top;
      this.schedule('seek');
    }
    return result;
  }

  page(direction) {
    const top = pageTarget(this.heights, this.viewport.scrollTop, this.viewport.clientHeight, direction);
    this.noteDirection(top);
    this.viewport.scrollTop = top;
    this.schedule('page');
  }

  position(key) {
    const entry = this.catalog.find(key);
    if (!entry) return null;
    return {
      resident: this.nodes.has(key),
      measured: Boolean(this.heights.known[entry.index]),
      height: this.heights.heights[entry.index],
      top: this.heights.top(entry.index),
      overlap: overlapAt(this.heights, entry.index, this.viewport.scrollTop, this.viewport.clientHeight),
    };
  }

  inspect() {
    const start = performance.now();
    const entries = [...this.layer.children].map(node => inspectReading(node, this.viewport));
    return {
      anchor: this.anchor,
      width: this.viewport.clientWidth,
      viewport: this.viewport.clientHeight,
      scrollTop: this.viewport.scrollTop,
      totalHeight: this.heights.total,
      epoch: this.heights.epoch,
      known: this.heights.measured,
      blocks: this.catalog.size,
      resident: entries.length,
      visible: entries.filter(entry => entry.visible > 0).length,
      dom: entries.reduce((sum, entry) => sum + entry.nodes, 0),
      entries,
      range: { ...this.plan },
      quota: this.quotaInfo(),
      commitQueued: this.ticket !== null,
      observer: this.observer.stats(),
      counters: { ...this.counters },
      layoutReadMs: performance.now() - start,
    };
  }

  dispose() {
    this.disposed = true;
    this.viewportObserver.disconnect();
    this.viewport.removeEventListener('scroll', this.scroll);
    if (this.ticket !== null) cancelAnimationFrame(this.ticket);
    this.observer.close();
    this.nodes.clear();
    this.layer.replaceChildren();
    this.canvas.style.height = '0px';
  }
}
