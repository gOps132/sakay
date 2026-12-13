/**
 * Perf and leak gate. Starts its own Vite server and headless Chrome (Metal), then:
 *   1. soaks the ride for 60+ simulated minutes and at least one 42E loop,
 *   2. tears the app down and rebuilds it, looking for leaked GPU resources,
 *   3. times real rendered frames at DPR 1 and 2 across the moods,
 *   4. checks the Perf HUD.
 * Exits non-zero if any gate fails.
 *
 *   npm run perf:soak                      full run
 *   npm run perf:soak -- --minutes 5       shorter soak (does not satisfy the 60 min gate)
 *   npm run perf:soak -- --report out.md   also write the report to a file
 *
 * Uses the installed Google Chrome, or Playwright's Chromium if there is none.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const argument = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const MINUTES = Number(argument('minutes') ?? 60);
const REPORT = argument('report');
/** Simulated seconds per drawn frame during the soak. */
const TICK = 0.1;
const MEASURE_MS = 5000;
const MIN_FPS = 58;

const report = [];
const failures = [];
const errors = [];
const say = (line = '') => {
  report.push(line);
  console.log(line);
};
const gate = (ok, what) => {
  if (!ok) failures.push(what);
  return ok ? 'PASS' : 'FAIL';
};
const table = (head, rows) => {
  say(`| ${head.join(' | ')} |`);
  say(`|${head.map(() => '---').join('|')}|`);
  for (const row of rows) say(`| ${row.join(' | ')} |`);
  say();
};

async function launch() {
  const args = ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'];
  try {
    return await chromium.launch({ channel: 'chrome', args });
  } catch {
    return chromium.launch({ args });
  }
}

async function board(browser, url, width, height, dpr) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  await page.goto(url);
  await page.waitForFunction(() => window.__sakay);
  return page;
}

async function soak(browser, url) {
  const page = await board(browser, url, 960, 600, 1);
  const cdp = await page.context().newCDPSession(page);
  const heapMB = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    return ((await cdp.send('Runtime.getHeapUsage')).usedSize / 1048576).toFixed(1);
  };

  const renderer = await page.evaluate(() => {
    const gl = window.__sakay.engine.renderer.getContext();
    return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
  });
  say(`GPU: ${renderer}`);
  say();

  const loop = await page.evaluate(() => {
    const app = window.__sakay;
    app.engine.pause();
    app.atmosphere.set('cruiseSpeed', 55);
    const state = {
      time: 0,
      stops: 0,
      lugar: 0,
      warps: 0,
      moods: 0,
      low: { geometries: Infinity, textures: Infinity },
      high: { geometries: 0, textures: 0 },
      calls: 0,
      triangles: 0,
      culled: 0,
      culledSum: 0,
      activeSum: 0,
      samples: 0,
      dropped: 0,
    };
    app.physics.on('doorOpen', () => state.stops++);
    app.physics.on('warp', () => state.warps++);
    window.__soak = state;
    app.engine.advance(0);
    return app.route.length;
  });

  /** Drives `ticks` frames inside the page, firing events on a fixed schedule. */
  const drive = (ticks) =>
    page.evaluate(
      ([ticks, dt]) => {
        const app = window.__sakay;
        const state = window.__soak;
        const { memory } = app.engine.renderer.info;
        const moods = ['golden', 'rainy', 'night'];
        const dials = [0, 0.3, 1.5];
        const every = (seconds) => Math.round(state.time / dt) % Math.round(seconds / dt) === 0;
        for (let i = 0; i < ticks; i++) {
          state.time += dt;
          if (every(170)) {
            state.moods++;
            app.atmosphere.setMood(moods[state.moods % 3]);
            app.atmosphere.set('astigmatism', dials[Math.floor(state.moods / 2) % 3]);
          }
          if (every(95) && app.physics.requestStop()) state.lugar++;
          // Warp to a landmark, outbound and return alike.
          if (every(430)) app.physics.jumpTo(app.route.landmarks[(state.warps * 7 + 3) % app.route.landmarks.length].s);
          // Sweep the gaze across its whole clamped range.
          app.view.yawTarget = Math.sin(state.time / 7) * (78 * Math.PI) / 180;
          app.view.pitchTarget = Math.sin(state.time / 11) * 0.4;
          app.engine.advance(dt);

          for (const key of ['geometries', 'textures']) {
            state.low[key] = Math.min(state.low[key], memory[key]);
            state.high[key] = Math.max(state.high[key], memory[key]);
          }
          if (i % 50 === 0) {
            const { calls, triangles, buckets, dropped } = app.perf;
            state.calls = Math.max(state.calls, calls);
            state.triangles = Math.max(state.triangles, triangles);
            state.culled = Math.max(state.culled, buckets.culled);
            state.culledSum += buckets.culled;
            state.activeSum += buckets.active;
            state.samples++;
            state.dropped = dropped;
          }
        }
        // Let the GPU drain so work cannot pile up between chunks.
        app.engine.renderer.getContext().finish();
        return { time: state.time, distance: app.physics.distance };
      },
      [ticks, TICK],
    );

  const rows = [];
  const sample = async (label) => {
    const heap = await heapMB();
    const s = await page.evaluate(() => ({ ...window.__sakay.perf, distance: window.__sakay.physics.distance }));
    rows.push([
      label,
      (s.distance / 1000).toFixed(1),
      s.geometries,
      s.textures,
      heap,
      s.calls,
      s.triangles,
      `${s.buildings.near}/${s.buildings.mid}/${s.buildings.far}`,
      `${s.buckets.active}/${s.buckets.culled}`,
    ]);
    console.log(`  soak ${label}: ${(s.distance / 1000).toFixed(1)} km, geometries ${s.geometries}, textures ${s.textures}, heap ${heap} MB`);
    return s;
  };

  await drive(10);
  const first = await sample('start');
  const started = Date.now();
  let progress = { time: 0, distance: 0 };
  let mark = 15;
  const chunk = Math.round(60 / TICK);
  while (progress.time < MINUTES * 60 - 1 || (MINUTES >= 60 && progress.distance < loop)) {
    progress = await drive(chunk);
    if (progress.time >= mark * 60 - 1) {
      await sample(`${mark} min`);
      mark += 15;
    }
  }
  await sample(`end (${(progress.time / 60).toFixed(0)} min)`);
  const state = await page.evaluate(() => window.__soak);

  say(`## Soak: ${(state.time / 60).toFixed(0)} simulated minutes, ${(progress.distance / 1000).toFixed(1)} km driven (loop ${(loop / 1000).toFixed(2)} km)`);
  say();
  say(
    `${state.stops} stops (${state.lugar} by "Lugar!"), ${state.warps} landmark warps, ${state.moods} mood changes, ` +
      `camera sweeping ±78°. 960×600, ${(1 / TICK).toFixed(0)} frames per simulated second, ${((Date.now() - started) / 1000).toFixed(0)} s wall clock.`,
  );
  say();
  table(['sample', 'km', 'geometries', 'textures', 'JS heap MB', 'draw calls', 'triangles', 'buildings n/m/f', 'buckets on/culled'], rows);
  say(
    `Peaks: ${state.calls} draw calls, ${state.triangles.toLocaleString('en-US')} triangles, ${state.culled} buckets culled ` +
      `(mean ${(state.culledSum / state.samples).toFixed(1)} culled, ${(state.activeSum / state.samples).toFixed(1)} on).`,
  );
  say();
  const flat = (key) => state.low[key] === first[key] && state.high[key] === first[key];
  say(`- ${gate(flat('geometries'), 'geometry count changed')} geometries: start ${first.geometries}, min ${state.low.geometries}, max ${state.high.geometries} (every frame)`);
  say(`- ${gate(flat('textures'), 'texture count changed')} textures: start ${first.textures}, min ${state.low.textures}, max ${state.high.textures} (every frame)`);
  say(`- ${gate(state.dropped === 0, 'instance pool overflow')} instances dropped by full pools: ${state.dropped}`);
  say(`- ${gate(state.time >= 3599 && progress.distance >= loop, 'soak shorter than 60 min and one loop')} covers 60+ minutes and a full loop`);

  // Tear down and rebuild: nothing may survive a dispose.
  const cycles = await page.evaluate(async () => {
    const [{ App }, { Route42E }] = await Promise.all([import('/src/App.ts'), import('/src/route/Route42E.ts')]);
    const route = await Route42E.load('/data/route42e.json');
    let app = window.__sakay;
    const { assets } = app;
    const out = [];
    for (let i = 0; i < 3; i++) {
      const { info } = app.engine.renderer;
      app.dispose();
      const left = { ...info.memory };
      app = new App(document.querySelector('#app'), document.querySelector('#hud'), route, assets);
      app.engine.pause();
      app.engine.advance(0.1);
      window.__sakay = app;
      const { geometries, textures } = app.engine.renderer.info.memory;
      out.push({ left: `${left.geometries}/${left.textures}`, rebuilt: `${geometries}/${textures}` });
    }
    app.dispose();
    return out;
  });
  const clean = cycles.every((c) => c.left === '0/0' && c.rebuilt === `${first.geometries}/${first.textures}`);
  say(
    `- ${gate(clean, 'dispose left GPU resources behind')} 3× dispose and rebuild (geometries/textures): ` +
      cycles.map((c) => `left ${c.left}, rebuilt ${c.rebuilt}`).join('; '),
  );
  say();
  await page.close();
}

/** Real animation frames, as the player would see them. */
async function frameRates(browser, url) {
  say('## Rendered frame rate (headless Chrome, 60 Hz vsync)');
  say();
  for (const [width, height, dpr] of [[1280, 760, 1], [1440, 900, 2]]) {
    const page = await board(browser, url, width, height, dpr);
    const rows = [];
    let worst = Infinity;
    for (const mood of ['golden', 'rainy', 'night']) {
      for (const dial of [0, 0.3, 1.5]) {
        await page.evaluate(
          ([mood, dial]) => {
            const app = window.__sakay;
            app.atmosphere.setMood(mood);
            app.atmosphere.set('astigmatism', dial);
            app.physics.jumpTo(app.route.landmarks[4].s);
          },
          [mood, dial],
        );
        await page.waitForTimeout(1500);
        const r = await page.evaluate(
          (duration) =>
            new Promise((resolve) => {
              const times = [];
              let start = 0;
              let last = 0;
              const frame = (now) => {
                if (!start) start = now;
                else times.push(now - last);
                last = now;
                if (now - start < duration) return void requestAnimationFrame(frame);
                const mean = (now - start) / times.length;
                times.sort((a, b) => a - b);
                resolve({
                  fps: 1000 / mean,
                  mean,
                  p95: times[Math.floor(times.length * 0.95)],
                  late: (times.filter((t) => t > 20).length / times.length) * 100,
                  ...window.__sakay.perf,
                });
              };
              requestAnimationFrame(frame);
            }),
          MEASURE_MS,
        );
        worst = Math.min(worst, r.fps);
        rows.push([
          mood,
          dial,
          r.fps.toFixed(1),
          r.mean.toFixed(1),
          r.p95.toFixed(1),
          `${r.late.toFixed(1)}%`,
          r.calls,
          r.triangles,
          `${r.buckets.active}/${r.buckets.culled}`,
        ]);
        console.log(`  ${width}×${height} @${dpr} ${mood} ${dial}: ${r.fps.toFixed(1)} fps`);
      }
    }
    say(`### ${width}×${height} at DPR ${dpr}`);
    say();
    table(['mood', 'astigmatism', 'fps', 'frame ms', 'p95 ms', 'frames > 20 ms', 'draw calls', 'triangles', 'buckets on/culled'], rows);
    say(`- ${gate(worst >= MIN_FPS, `DPR ${dpr} below ${MIN_FPS} fps`)} slowest case ${worst.toFixed(1)} fps (gate ${MIN_FPS})`);
    say();
    await page.close();
  }
}

async function perfHud(browser, url) {
  const page = await board(browser, url, 1280, 760, 1);
  const hud = page.locator('.perf');
  const offAtStart = !(await hud.isVisible());
  await page.keyboard.press('p');
  await page.waitForTimeout(800);
  const values = await page.locator('.perf dd').allTextContents();
  const filled = values.length === 9 && values.every((v) => v !== '–' && !v.includes('undefined'));
  // Past the idle timeout the rest of the HUD fades; the counters must not.
  await page.waitForTimeout(4800);
  const survivesIdle = await page.evaluate(
    () => document.querySelector('#hud').classList.contains('idle') && getComputedStyle(document.querySelector('.perf')).opacity === '1',
  );
  await page.keyboard.press('p');
  const offAgain = !(await hud.isVisible());
  await page.keyboard.press('l');
  await page.locator('.perf-toggle').click();
  const fromLab = await hud.isVisible();

  say('## Perf HUD');
  say();
  say(`Counters read: ${values.join(' · ')}`);
  say();
  say(`- ${gate(offAtStart && offAgain, 'Perf HUD not off by default / on second P')} off by default and toggles with P`);
  say(`- ${gate(filled, 'Perf HUD counters missing')} all counters render`);
  say(`- ${gate(survivesIdle, 'Perf HUD fades when idle')} stays visible while the main HUD sleeps`);
  say(`- ${gate(fromLab, 'Lab Perf button broken')} Perf button in the Atmosphere Lab`);
  say();
  await page.close();
}

const root = fileURLToPath(new URL('..', import.meta.url));
// No file watching or HMR: an edit mid-run must not reload the page under test.
const server = await createServer({ root, logLevel: 'error', server: { port: 5190, hmr: false, watch: null } });
let browser;
try {
  await server.listen();
  const url = server.resolvedUrls.local[0];
  browser = await launch();
  say('# sakay perf soak');
  say();
  say(`Chrome ${browser.version()}, ${new Date().toISOString()}`);
  await soak(browser, url);
  await frameRates(browser, url);
  await perfHud(browser, url);
  say(`- ${gate(errors.length === 0, 'console or page errors')} console and page errors: ${errors.length}`);
  for (const error of errors.slice(0, 10)) say(`  - ${error}`);
  say();
  say(failures.length ? `**Result: FAIL** (${failures.join('; ')})` : '**Result: PASS**');
} finally {
  await browser?.close();
  await server.close();
  if (REPORT) writeFileSync(REPORT, `${report.join('\n')}\n`);
}
process.exitCode = failures.length ? 1 : 0;
