import { environmentInfo } from './recorder.js';
import { describeNumbers } from './series.js';
import { residencySignature } from '../residency/node-quota.js';

const defaults = Object.freeze({
  stations: 5,
  frames: 8,
  maxNodes: 240,
  frameMs: 24,
});

export function walkOptions(raw = {}) {
  const options = { ...defaults };
  for (const [key, low, high] of [
    ['stations', 2, 30],
    ['frames', 3, 90],
    ['maxNodes', 12, 5000],
    ['frameMs', 8, 120],
  ]) {
    if (raw[key] === undefined) continue;
    const value = Number(raw[key]);
    if (!Number.isInteger(value) || value < low || value > high) {
      throw new RangeError(key + ' must be an integer between ' + low + ' and ' + high);
    }
    options[key] = value;
  }
  return options;
}

function nextFrame(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const ticket = requestAnimationFrame(stamp => {
      signal.removeEventListener('abort', abort);
      resolve(stamp);
    });
    function abort() {
      cancelAnimationFrame(ticket);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

/**
 * Wait until the surface's real DOM has converged at the destination: the
 * per-block key/node/visibility signature and the quota interval must repeat
 * across several frames while no reconciliation ticket or observer report is
 * queued. This keeps a fast move or reverse scroll from being judged on a
 * transient reserve set (e.g. an off-screen table rows mounted for the old
 * direction). Bounded so a stuck surface still proceeds to the frame samples.
 */
async function waitForConvergence(surface, signal, options = {}) {
  const maxFrames = options.maxFrames ?? 45;
  const stableFrames = options.stableFrames ?? 3;
  let signature = '';
  let stable = 0;
  let frames = 0;
  let snapshot = null;
  for (let i = 0; i < maxFrames; i++) {
    await nextFrame(signal);
    frames++;
    snapshot = surface.inspect();
    const next = residencySignature(snapshot);
    const busy = snapshot.commitQueued || snapshot.observer.queued > 0;
    stable = !busy && next === signature ? stable + 1 : 0;
    signature = next;
    if (stable >= stableFrames) {
      return {
        settled: true,
        frames,
        dom: snapshot.dom,
        resident: snapshot.resident,
        quota: snapshot.quota ? {
          quota: snapshot.quota.quota,
          active: snapshot.quota.active,
          first: snapshot.quota.first,
          last: snapshot.quota.last,
          coreOverQuota: snapshot.quota.coreOverQuota,
        } : null,
      };
    }
  }
  return {
    settled: false,
    frames,
    dom: snapshot?.dom ?? null,
    resident: snapshot?.resident ?? null,
    quota: snapshot?.quota ? {
      quota: snapshot.quota.quota,
      active: snapshot.quota.active,
      first: snapshot.quota.first,
      last: snapshot.quota.last,
      coreOverQuota: snapshot.quota.coreOverQuota,
    } : null,
  };
}

export function classifyStation(readings, timing, options) {
  if (!readings.length || timing.lost || !timing.intervals.count) {
    return { status: 'incomplete', reason: 'Insufficient measurements' };
  }
  if (readings.some(item => !item.present)) {
    return { status: 'incomplete', reason: 'Target left the measured viewport' };
  }
  const nodes = Math.max(...readings.map(item => item.nodes));
  const slow = timing.intervals.p95 > options.frameMs;
  if (nodes > options.maxNodes && slow) return { status: 'over', reason: 'DOM and frame limits exceeded' };
  if (nodes > options.maxNodes) return { status: 'over', reason: 'DOM limit exceeded' };
  if (slow) return { status: 'over', reason: 'Frame limit exceeded' };
  return { status: 'within', reason: 'Station within both limits' };
}

export function summarizeWalk(stations) {
  const counts = { within: 0, over: 0, incomplete: 0 };
  const nodes = [];
  const costs = [];
  for (const station of stations) {
    counts[station.status]++;
    for (const reading of station.readings) {
      nodes.push(reading.nodes);
      costs.push(reading.layoutReadMs);
    }
  }
  return {
    ...counts,
    sampled: stations.length,
    nodes: describeNumbers(nodes),
    layoutReadMs: describeNumbers(costs),
  };
}

export class ResidencyWalk {
  constructor(surface, navigation, recorder, onChange) {
    this.surface = surface;
    this.navigation = navigation;
    this.recorder = recorder;
    this.onChange = onChange;
    this.controller = null;
    this.report = null;
  }

  cancel(message = 'Walk stopped') {
    if (!this.controller) return false;
    this.controller.abort(new Error(message));
    if (this.navigation.pending?.purpose === 'walk') {
      this.navigation.cancel(message);
    }
    return true;
  }

  async sample(key, options, signal) {
    const started = this.recorder.mark();
    const move = await this.navigation.travel(this.navigation.place(key), {
      purpose: 'walk',
      remember: false,
    });
    signal.throwIfAborted();
    const readings = [];
    if (!move.ok) {
      return {
        key,
        move,
        readings,
        status: 'incomplete',
        reason: move.reason,
        timing: this.recorder.since(started, options.frameMs),
      };
    }
    const arrival = this.recorder.mark();
    // Let the quota-aware residency settle at the destination (including any
    // reallocation after a fast reverse) before measuring the station. The
    // verdict below therefore describes the converged real DOM.
    const convergence = await waitForConvergence(this.surface, signal);
    signal.throwIfAborted();
    for (let i = 0; i < options.frames; i++) {
      const stamp = await nextFrame(signal);
      const sample = this.surface.inspect();
      const position = this.surface.position(key);
      const target = sample.entries.find(entry => entry.key === key);
      readings.push({
        stamp,
        nodes: sample.dom,
        resident: sample.resident,
        visible: sample.visible,
        present: Boolean(position?.measured && target?.visible > 0),
        targetHeight: target?.height ?? null,
        targetTop: target?.top ?? null,
        scrollTop: sample.scrollTop,
        layoutReadMs: sample.layoutReadMs,
        boxReports: sample.observer.boxReports,
        quota: sample.quota?.active ? sample.quota.quota : null,
        rangeFirst: sample.range?.first ?? null,
        rangeLast: sample.range?.last ?? null,
      });
    }
    const timing = this.recorder.since(arrival, options.frameMs);
    return {
      key,
      move,
      readings,
      timing,
      convergence,
      approachMs: arrival.stamp - started.stamp,
      ...classifyStation(readings, timing, options),
    };
  }

  async run(rawOptions) {
    if (this.controller) throw new Error('A walk is already running');
    const options = walkOptions(rawOptions);
    const order = this.surface.catalog.stations(options.stations);
    const controller = new AbortController();
    this.controller = controller;
    const report = {
      version: 1,
      manual: this.surface.catalog.identity,
      started: new Date().toISOString(),
      environment: environmentInfo(),
      options,
      order,
      status: 'running',
      current: null,
      stations: [],
      quota: this.surface.quotaInfo(),
      baseline: this.surface.inspect(),
    };
    this.report = report;
    try {
      for (const key of order) {
        controller.signal.throwIfAborted();
        report.current = key;
        this.onChange(report);
        const station = await this.sample(key, options, controller.signal);
        controller.signal.throwIfAborted();
        report.stations.push(station);
        if (station.status === 'incomplete') {
          report.status = 'incomplete';
          report.reason = station.reason;
          break;
        }
      }
      if (report.status === 'running') report.status = 'complete';
    } catch (error) {
      report.status = controller.signal.aborted ? 'cancelled' : 'failed';
      report.reason = error.message;
    } finally {
      report.current = null;
      report.finished = new Date().toISOString();
      report.summary = summarizeWalk(report.stations);
      this.controller = null;
      this.onChange(report);
    }
    return report;
  }
}
