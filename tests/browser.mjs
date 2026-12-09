import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { serve } from '../scripts/serve.mjs';

const args = process.argv.slice(2);
const evidenceFile = args[0] === '--evidence' && args[1];
const candidates = [
  process.env.BROWSER_PATH,
  '/usr/local/bin/solocoder-chromium',
  '/usr/bin/chromium',
  '/usr/bin/google-chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
let executable;
for (const candidate of candidates) {
  try {
    await access(candidate);
    executable = candidate;
    break;
  } catch {}
}
if (!executable) throw new Error('Set BROWSER_PATH to installed Chromium, Chrome or Edge');

const server = await serve(0);
const evidence = {
  executable,
  url: server.url,
  cases: [],
};
let browser;
try {
  browser = await chromium.launch({
    executablePath: executable,
    headless: true,
    args: ['--disable-background-timer-throttling'],
  });
  evidence.version = browser.version();
  const page = await browser.newPage({ viewport: { width: 1390, height: 930 }, acceptDownloads: true });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.url });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await page.goto(server.url);
  const status = text => page.waitForFunction(value => document.querySelector('#status').textContent.includes(value), text);
  const scrollTop = () => page.locator('#viewport').evaluate(node => node.scrollTop);
  const reading = key => page.locator('.reading[data-key="' + key + '"]');
  const box = key => reading(key).evaluate(node => {
    const viewport = document.querySelector('#viewport');
    const rect = node.getBoundingClientRect();
    return {
      top: rect.top - viewport.getBoundingClientRect().top,
      height: rect.height,
      viewport: viewport.clientHeight,
    };
  });
  const sample = async () => {
    await page.locator('#snapshot').click();
    return page.locator('#window-facts').evaluate(facts =>
      Object.fromEntries([...facts.querySelectorAll('dt')].map(node => [node.textContent, node.nextElementSibling.textContent])));
  };
  async function download(button) {
    const pending = page.waitForEvent('download');
    await page.locator(button).click();
    const result = await pending;
    const chunks = [];
    for await (const chunk of await result.createReadStream()) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks));
  }

  await status('Opened Estuary Survey Field Manual');
  await page.waitForFunction(() => Number(document.querySelector('#window-facts dt:nth-last-of-type(2) + dd').textContent) > 0);
  const initial = await sample();
  const resident = await page.locator('.reading').count();
  assert.ok(resident > 2 && resident < 20);
  assert.ok(Number(initial['Observer deliveries']) > 0);
  const initialTop = await scrollTop();
  assert.equal(initialTop, 0);
  evidence.cases.push({ case: 'initial residency', resident, facts: initial });

  const selected = await reading('reading-1').locator('p').first().evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    return node.textContent;
  });
  await page.locator('#copy-selection').click();
  await status('Copied ' + selected.length);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), selected);
  await page.evaluate(() => window.getSelection().removeAllRanges());
  evidence.cases.push({ case: 'native selection copy', characters: selected.length });

  await page.locator('#chapter-list button').nth(7).click();
  await status('Arrived · Western Pools');
  const cold = await box('reading-141');
  assert.ok(Math.abs(cold.top) <= 2);
  assert.ok(await scrollTop() > 10000);
  assert.equal(await reading('reading-1').count(), 0);
  await page.locator('#back').click();
  await status('Arrived · Freshwater Gate');
  assert.ok(Math.abs((await box('reading-1')).top) <= 2);
  await page.locator('#forward').click();
  await status('Arrived · Western Pools');
  evidence.cases.push({ case: 'cold chapter and history', target: 'reading-141', box: cold, restoredTop: await scrollTop() });

  await page.locator('#back').click();
  await status('Arrived · Freshwater Gate');
  await page.locator('#page-down').click();
  await page.waitForFunction(() => document.querySelector('#viewport').scrollTop > 200);
  await page.locator('[data-pane="marks"]').click();
  await page.locator('#mark-label').fill('Reference point');
  await page.locator('#mark-form button').click();
  await status('Saved reading mark');
  const saved = await scrollTop();
  await page.reload();
  await status('Opened Estuary Survey Field Manual');
  await page.locator('[data-pane="marks"]').click();
  await page.getByRole('button', { name: 'Reference point' }).click();
  await status('Arrived · Freshwater Gate');
  const restored = await scrollTop();
  assert.ok(Math.abs(saved - restored) <= 2);
  await page.locator('#manual-file').setInputFiles(fileURLToPath(new URL('../app/samples/estuary-revised.json', import.meta.url)));
  await page.waitForFunction(() => document.querySelector('#edition').textContent === 'Edition 2026.2');
  await page.locator('[data-pane="marks"]').click();
  assert.equal(await page.getByRole('button', { name: 'Reference point' }).isDisabled(), true);
  evidence.cases.push({ case: 'saved position and edition guard', saved, restored, revisedDisabled: true });

  await page.reload();
  await status('Opened Estuary Survey Field Manual');
  await page.locator('[data-pane="find"]').click();
  await page.locator('#query').fill('Handover 4');
  await page.locator('#matches button').first().click();
  await status('Arrived · Freshwater Gate / Reference post');
  await reading('reading-4').locator('button').click();
  await page.waitForFunction(() => document.querySelector('[data-key="reading-4"] button')?.getAttribute('aria-expanded') === 'true');
  const expanded = await box('reading-4');
  await reading('reading-4').locator('button').click();
  const compact = await box('reading-4');
  assert.ok(expanded.height > compact.height + 100);
  await page.locator('#audit-open').click();
  assert.match(await page.locator('#audit-coverage').innerText(), /of 240 readings measured/);
  const audit = await download('#audit-export');
  assert.ok(audit.all.measured > 0);
  assert.equal(audit.all.count, 240);
  await page.locator('#audit-next-unknown').click();
  await status('Arrived ·');
  assert.equal(await page.locator('#height-audit').evaluate(node => node.open), false);
  evidence.cases.push({
    case: 'real note reflow and height audit',
    expanded: expanded.height,
    compact: compact.height,
    measured: audit.all.measured,
    absoluteResidualP95: audit.all.absolute.p95,
  });

  await page.setViewportSize({ width: 980, height: 930 });
  await page.waitForFunction(width => document.querySelector('#viewport').clientWidth < width, audit.width);
  await page.locator('#audit-open').click();
  if (!(await page.locator('#audit-heading').innerText()).includes('pass ' + (audit.epoch + 1))) {
    await page.waitForFunction(() => document.querySelector('#window-facts').textContent.includes('Content width'));
    await page.locator('#audit-refresh').click();
  }
  const narrow = await download('#audit-export');
  assert.ok(narrow.width < audit.width);
  assert.equal(narrow.epoch, audit.epoch + 1);
  await page.locator('#audit-close').click();
  await page.setViewportSize({ width: 1390, height: 930 });
  await page.waitForFunction(width => document.querySelector('#viewport').clientWidth === width, audit.width);
  evidence.cases.push({
    case: 'new width measurement pass',
    widths: [audit.width, narrow.width],
    epochs: [audit.epoch, narrow.epoch],
    narrowMeasured: narrow.all.measured,
  });

  await page.locator('#stations').fill('5');
  await page.locator('#frames').fill('10');
  await page.locator('#start-walk').click();
  await page.waitForFunction(() => document.querySelector('#walk-status').textContent.startsWith('complete ·'));
  const walk = await download('#export-walk');
  assert.equal(walk.stations.length, 5);
  const walkFacts = walk.stations.map(station => {
    assert.equal(station.move.ok, true);
    assert.ok(station.readings.every(reading => reading.present && reading.targetHeight > 0));
    assert.equal(station.readings.length, 10);
    assert.ok(station.timing.intervals.count >= 5);
    return {
      key: station.key,
      status: station.status,
      arrivalMs: station.move.elapsed,
      intervals: station.timing.intervals,
      nodes: Math.max(...station.readings.map(reading => reading.nodes)),
      resident: Math.max(...station.readings.map(reading => reading.resident)),
      layoutReadMaxMs: Math.max(...station.readings.map(reading => reading.layoutReadMs)),
      readings: station.readings,
    };
  });
  evidence.cases.push({ case: 'measured station walk', stations: walkFacts });
  evidence.environment = walk.environment;

  await page.locator('#page-up').click();
  await page.locator('#capture-duration').fill('2');
  await page.locator('#trace-start').click();
  for (const delta of [-650, -710, -590, 360, -430]) {
    await page.locator('#viewport').evaluate((node, pixels) => {
      node.scrollTop += pixels;
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, delta);
  }
  await page.waitForFunction(() => document.querySelector('#trace-result').hidden === false);
  const trace = await download('#trace-save');
  assert.equal(trace.eligibility.ok, true);
  assert.ok(trace.analysis.mounted > 0 && trace.analysis.evicted > 0);
  assert.ok(trace.analysis.backwardPixels > 1200);
  assert.ok(trace.timing.intervals.count > 10);
  const traceDone = await scrollTop();
  await page.locator('#trace-revisit').click();
  await page.waitForFunction(before =>
    Math.abs(document.querySelector('#viewport').scrollTop - before) > 500, traceDone);
  evidence.cases.push({
    case: 'scroll trace and checkpoint',
    samples: trace.analysis.samples,
    mounted: trace.analysis.mounted,
    evicted: trace.analysis.evicted,
    travel: trace.analysis.forwardPixels + trace.analysis.backwardPixels,
    nodePeak: trace.analysis.nodes.max,
    readCost: trace.analysis.readCosts,
    intervals: trace.timing.intervals,
    checkpoints: trace.analysis.peaks,
  });

  // Node-quota residency · the four task clauses. The global handle is exposed
  // by the desk bundle for deterministic diagnostics; these assertions mirror
  // the standalone /tmp/vr-diag/quota-verify.mjs scenario script.
  await page.evaluate(() => globalThis.VirtualResidency.setNodeQuota(240));
  await page.evaluate(async () => { await globalThis.VirtualResidency.go('reading-120'); });
  await page.evaluate(async () => { await globalThis.VirtualResidency.settled({ timeout: 8000, stable: 3 }); });
  const quotaOffscreen = await page.evaluate(() => {
    const VR = globalThis.VirtualResidency;
    const ins = VR.inspect();
    const pos = VR.surface.position('reading-123');
    return {
      tableMounted: Boolean(document.querySelector('.reading[data-key="reading-123"]')),
      tableTop: pos ? pos.top - ins.scrollTop : null,
      overlap: pos ? pos.overlap : null,
      dom: ins.dom,
      first: ins.quota.first,
      last: ins.quota.last,
    };
  });
  assert.ok(quotaOffscreen.tableTop > 849 && quotaOffscreen.overlap === 0, JSON.stringify(quotaOffscreen));
  assert.equal(quotaOffscreen.tableMounted, false);
  assert.ok(quotaOffscreen.last < 122, JSON.stringify(quotaOffscreen));
  assert.ok(quotaOffscreen.dom <= 240, JSON.stringify(quotaOffscreen));
  const quotaStation = await page.evaluate(async () => {
    const signal = new AbortController().signal;
    return await globalThis.VirtualResidency.walk.sample('reading-120', { frames: 4, maxNodes: 240, frameMs: 24 }, signal);
  });
  assert.equal(quotaStation.move.ok, true);
  assert.equal(quotaStation.convergence.settled, true, JSON.stringify(quotaStation.convergence));
  assert.equal(quotaStation.status, 'within', quotaStation.reason);
  assert.ok(Math.max(...quotaStation.readings.map(reading => reading.nodes)) <= 240);
  assert.ok(quotaStation.readings.every(reading => reading.present && reading.targetHeight > 0));

  // Visibility priority: with a 60-node quota the 376-node table that actually
  // enters the viewport is still mounted in all 90 rows.
  await page.evaluate(() => globalThis.VirtualResidency.setNodeQuota(60));
  await page.evaluate(async () => { await globalThis.VirtualResidency.go('reading-123'); });
  await page.evaluate(async () => { await globalThis.VirtualResidency.settled({ timeout: 8000, stable: 3 }); });
  const quotaVisible = await page.evaluate(() => {
    const art = document.querySelector('.reading[data-key="reading-123"]');
    const ins = globalThis.VirtualResidency.inspect();
    const entry = ins.entries.find(item => item.key === 'reading-123');
    const viewport = document.querySelector('#viewport');
    const vpRect = viewport.getBoundingClientRect();
    let visibleRows = 0;
    art.querySelectorAll('table tbody tr').forEach(row => {
      const rect = row.getBoundingClientRect();
      if (rect.height > 0 && rect.top - vpRect.top < viewport.clientHeight && rect.bottom - vpRect.top > 0) visibleRows++;
    });
    return {
      rows: art.querySelectorAll('table tbody tr').length,
      artNodes: entry?.nodes ?? 0,
      visibleRows,
      coreOver: ins.quota.coreOverQuota,
      coreLast: ins.quota.visibleLast,
    };
  });
  assert.equal(quotaVisible.rows, 90);
  assert.equal(quotaVisible.artNodes, 376);
  assert.equal(quotaVisible.coreOver, true);
  assert.equal(quotaVisible.coreLast, 122);
  assert.ok(quotaVisible.visibleRows >= 8, JSON.stringify(quotaVisible));

  // Costly off-screen reserve eviction must not shift the visible line.
  await page.evaluate(() => globalThis.VirtualResidency.setNodeQuota(2000));
  await page.evaluate(async () => { await globalThis.VirtualResidency.go('reading-120'); });
  await page.evaluate(async () => { await globalThis.VirtualResidency.settled({ timeout: 8000, stable: 3 }); });
  const lineBefore = await page.evaluate(() => {
    const viewport = document.querySelector('#viewport');
    const vp = viewport.getBoundingClientRect();
    const heading = document.querySelector('.reading[data-key="reading-120"] h2');
    const rect = heading.getBoundingClientRect();
    const table = document.querySelector('.reading[data-key="reading-123"]');
    return {
      top: rect.top - vp.top,
      scrollTop: viewport.scrollTop,
      tableTop: table ? table.getBoundingClientRect().top - vp.top : null,
    };
  });
  assert.ok(lineBefore.tableTop > 749, JSON.stringify(lineBefore));
  const trimsBefore = await page.evaluate(() => globalThis.VirtualResidency.inspect().counters.quotaTrims);
  await page.evaluate(() => globalThis.VirtualResidency.setNodeQuota(120));
  await page.evaluate(async () => { await globalThis.VirtualResidency.settled({ timeout: 8000, stable: 3 }); });
  const lineAfter = await page.evaluate(() => {
    const viewport = document.querySelector('#viewport');
    const vp = viewport.getBoundingClientRect();
    const heading = document.querySelector('.reading[data-key="reading-120"] h2');
    const rect = heading.getBoundingClientRect();
    return {
      top: rect.top - vp.top,
      scrollTop: viewport.scrollTop,
      tableMounted: Boolean(document.querySelector('.reading[data-key="reading-123"]')),
    };
  });
  const trimsAfter = await page.evaluate(() => globalThis.VirtualResidency.inspect().counters.quotaTrims);
  assert.equal(lineAfter.tableMounted, false);
  assert.ok(trimsAfter > trimsBefore, [trimsBefore, trimsAfter].join(' -> '));
  assert.ok(Math.abs(lineAfter.top - lineBefore.top) <= 1.5, JSON.stringify({ before: lineBefore, after: lineAfter }));
  assert.ok(Math.abs(lineAfter.scrollTop - lineBefore.scrollTop) <= 1);

  // Fast reverse scroll reallocates the remaining quota to the new direction
  // within a frame or two; the following station verdict uses converged DOM.
  await page.evaluate(() => globalThis.VirtualResidency.setNodeQuota(140));
  await page.evaluate(async () => { await globalThis.VirtualResidency.go('reading-61'); });
  await page.evaluate(async () => { await globalThis.VirtualResidency.settled({ timeout: 8000, stable: 3 }); });
  const quotaFling = await page.evaluate(async () => {
    const VR = globalThis.VirtualResidency;
    const viewport = document.querySelector('#viewport');
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
    let frame = 0;
    let flip = -1;
    let realloc = -1;
    for (const delta of [800, 1000, 1200]) {
      viewport.scrollTop += delta;
      await nextFrame();
      frame++;
    }
    const reversalStart = frame;
    for (const delta of [-1400, -1200, -1000, -700]) {
      viewport.scrollTop = Math.max(0, viewport.scrollTop + delta);
      for (let k = 0; k < 4; k++) {
        await nextFrame();
        frame++;
        const quota = VR.inspect().quota;
        const upKey = quota.visibleFirst === null ? null : 'reading-' + quota.visibleFirst;
        const upMounted = upKey ? Boolean(document.querySelector('.reading[data-key="' + upKey + '"]')) : false;
        if (flip < 0 && quota.direction === -1) flip = frame - reversalStart;
        if (realloc < 0 && quota.direction === -1 &&
            quota.expansions.some(expansion => expansion.side === 'up') && upMounted) {
          realloc = frame - reversalStart;
        }
      }
    }
    return { flip, realloc, endTop: Math.round(viewport.scrollTop) };
  });
  assert.ok(quotaFling.flip >= 0 && quotaFling.flip <= 8, JSON.stringify(quotaFling));
  assert.ok(quotaFling.realloc >= 0 && quotaFling.realloc <= 14, JSON.stringify(quotaFling));
  await page.evaluate(async () => { await globalThis.VirtualResidency.settled({ timeout: 8000, stable: 3 }); });
  const reverseStation = await page.evaluate(async () => {
    const signal = new AbortController().signal;
    return await globalThis.VirtualResidency.walk.sample('reading-61', { frames: 4, maxNodes: 240, frameMs: 24 }, signal);
  });
  assert.equal(reverseStation.convergence.settled, true, JSON.stringify(reverseStation.convergence));
  assert.equal(reverseStation.status, 'within', reverseStation.reason);
  assert.ok(Math.max(...reverseStation.readings.map(reading => reading.nodes)) <= 240);

  // Restore the default control value for the rest of the run.
  await page.locator('#node-quota').fill('240');
  await page.evaluate(async () => { await globalThis.VirtualResidency.settled({ timeout: 4000, stable: 3 }); });
  evidence.cases.push({
    case: 'node quota residency',
    offscreen: quotaOffscreen,
    station120: { status: quotaStation.status, peak: Math.max(...quotaStation.readings.map(r => r.nodes)), convergenceFrames: quotaStation.convergence.frames },
    visibleTable: quotaVisible,
    evictionStability: { lineDelta: Math.abs(lineAfter.top - lineBefore.top), scrollDelta: Math.abs(lineAfter.scrollTop - lineBefore.scrollTop), trims: [trimsBefore, trimsAfter] },
    reverse: { fling: quotaFling, station61: reverseStation.status, peak: Math.max(...reverseStation.readings.map(r => r.nodes)), convergenceFrames: reverseStation.convergence.frames },
  });
  console.log('ok · node quota residency');

  const supported = await cdp.send('Performance.getMetrics');
  evidence.chromiumMetrics = Object.fromEntries(supported.metrics
    .filter(item => ['Nodes', 'LayoutCount', 'RecalcStyleCount', 'LayoutDuration', 'RecalcStyleDuration', 'TaskDuration'].includes(item.name))
    .map(item => [item.name, item.value]));
  assert.ok(evidence.chromiumMetrics.LayoutCount > 0);
  assert.equal(errors.length, 0, errors.join('\n'));
  if (evidenceFile) await writeFile(evidenceFile, JSON.stringify(evidence, null, 2) + '\n');
  console.log('Chromium ' + evidence.version + ' · ' + evidence.cases.length + ' cases');
  for (const item of evidence.cases) console.log('ok · ' + item.case);
} finally {
  await browser?.close();
  await server.close();
}
