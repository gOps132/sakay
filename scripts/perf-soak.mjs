/**
 * Perf and leak gate. Starts its own Vite server and headless Chrome (Metal), then:
 *   1. soaks the ride for 60+ simulated minutes, a full 01Kx loop, and live route switches (01Kx → MI-04A → 01Kx),
 *   2. tears the app down and rebuilds it, looking for leaked GPU resources,
 *   3. times real rendered frames at DPR 1 and 2 across the moods, capped at 60 fps,
 *   4. checks the default 24 fps cadence, and that the simulation keeps wall time at every cap,
 *   5. checks the Perf HUD.
 * Exits non-zero if any gate fails.
 *
 *   npm run perf:soak                      full run
 *   npm run perf:soak -- --painterly 1     the same gates with the paint on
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
/** `--painterly 1` runs every check with the paint on. */
const PAINTERLY = argument('painterly');
/** Simulated seconds per drawn frame during the soak. */
const TICK = 0.1;
const MEASURE_MS = 5000;
const MIN_FPS = 58;
/** Accepted render rate with no `?fps=`, and how far simulated time may stray from wall time. */
const DEFAULT_FPS_RANGE = [21, 26];
const MAX_DRIFT = 0.02;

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
  const ride = new URL(url);
  if (PAINTERLY !== undefined) ride.searchParams.set('painterly', PAINTERLY);
  await page.goto(ride.href);
  await page.waitForFunction(() => window.__sakay);
  if (PAINTERLY !== undefined) {
    const strength = await page.evaluate(() => window.__sakay.painterly.strength);
    if (strength !== Number(PAINTERLY)) throw new Error(`Painterly is ${strength}, wanted ${PAINTERLY}`);
  }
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
      scheduledStops: 0,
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
          if (every(95) && app.physics.requestStop()) state.scheduledStops++;
          // Warp to a stop along the active route.
          if (every(430) && app.route.stops.length > 0) {
            app.physics.jumpTo(app.route.stops[(state.warps * 7 + 3) % app.route.stops.length].s);
          }
          // Exercise live route switching mid-soak (01Kx -> MI-04A -> 01Kx) and traffic/crowd dials.
          if (every(1100)) {
            const nextCode = app.route.code === '01Kx' ? 'MI-04A' : '01Kx';
            app.setRoute(nextCode);
            app.setTraffic(nextCode === 'MI-04A' ? 1.5 : 1.0);
            app.setCrowd(nextCode === 'MI-04A' ? 1.4 : 1.0);
          }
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
    `${state.stops} stops (${state.scheduledStops} scheduled by test), ${state.warps} landmark warps, ${state.moods} mood changes, ` +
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

  // Explicitly verify live route switching (01Kx -> MI-04A -> 01Kx) keeps GPU memory flat.
  const switchCheck = await page.evaluate(() => {
    const app = window.__sakay;
    const mem = () => ({ ...app.engine.renderer.info.memory });
    app.setRoute('01Kx', 0);
    app.engine.advance(0.1);
    const m0 = mem();
    app.setRoute('MI-04A');
    app.engine.advance(0.1);
    const m1 = mem();
    app.setRoute('01Kx', 0);
    app.engine.advance(0.1);
    const m2 = mem();
    return {
      routeCount: app.routes.length,
      flat: m0.geometries === m1.geometries && m1.geometries === m2.geometries && m0.textures === m1.textures && m1.textures === m2.textures,
      m0: `${m0.geometries}/${m0.textures}`,
      m1: `${m1.geometries}/${m1.textures}`,
      m2: `${m2.geometries}/${m2.textures}`,
    };
  });
  say(
    `- ${gate(switchCheck.flat && switchCheck.routeCount === 53, 'route switch leaked GPU resources or missing routes')} ` +
      `route switch 01Kx→MI-04A→01Kx (${switchCheck.routeCount} routes): ${switchCheck.m0} → ${switchCheck.m1} → ${switchCheck.m2}`,
  );

  // Tear down and rebuild: nothing may survive a dispose.
  const cycles = await page.evaluate(async () => {
    const [{ App }, { CebuRouteEngine }] = await Promise.all([
      import('/src/App.ts'),
      import('/src/route/CebuRouteEngine.ts'),
    ]);
    const routeEngine = await CebuRouteEngine.load('/', '01Kx');
    let app = window.__sakay;
    const { assets } = app;
    const out = [];
    for (let i = 0; i < 3; i++) {
      const { info } = app.engine.renderer;
      app.dispose();
      const left = { ...info.memory };
      app = new App(document.querySelector('#app'), document.querySelector('#hud'), routeEngine, assets);
      app.engine.pause();
      app.engine.advance(0.1);
      window.__sakay = app;
      const { geometries, textures } = app.engine.renderer.info.memory;
      out.push({ left: `${left.geometries}/${left.textures}`, rebuilt: `${geometries}/${textures}` });
    }
    app.dispose();
    routeEngine.dispose();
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

/** Real drawn frames, as the player would see them. */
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
            // Measure right on the 01Kx SRP coastal seafront (water + sky + city + cabin).
            app.physics.jumpTo(app.route.length * 0.01);
          },
          [mood, dial],
        );
        await page.waitForTimeout(1500);
        const r = await page.evaluate(
          (duration) =>
            new Promise((resolve) => {
              const app = window.__sakay;
              const times = [];
              let start = 0;
              let last = 0;
              // Count frames the app draws, not animation-frame callbacks.
              app.render = () => {
                Object.getPrototypeOf(app).render.call(app);
                const now = performance.now();
                if (!start) start = now;
                else times.push(now - last);
                last = now;
                if (now - start < duration) return;
                delete app.render;
                const mean = (now - start) / times.length;
                times.sort((a, b) => a - b);
                resolve({
                  fps: 1000 / mean,
                  mean,
                  p95: times[Math.floor(times.length * 0.95)],
                  late: (times.filter((t) => t > 20).length / times.length) * 100,
                  ...app.perf,
                });
              };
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

/** Drawn frames and fixed steps per wall second, under whatever cap the URL asks for. */
async function cadence(browser, url) {
  say('## Render cadence and simulation rate');
  say();
  const rows = [];
  const results = {};
  for (const query of ['', '?fps=30', '?fps=60']) {
    const page = await board(browser, `${url}${query}`, 1280, 760, 1);
    await page.waitForTimeout(1500);
    const r = await page.evaluate(
      (duration) =>
        new Promise((resolve) => {
          const app = window.__sakay;
          const proto = Object.getPrototypeOf(app);
          let start = 0;
          let frames = 0;
          let steps = 0;
          app.fixedUpdate = (dt) => {
            steps++;
            proto.fixedUpdate.call(app, dt);
          };
          app.render = () => {
            proto.render.call(app);
            const now = performance.now();
            // Steps run before their frame is drawn, so count from the first frame on.
            if (!start) {
              start = now;
              steps = 0;
              return;
            }
            frames++;
            const wall = (now - start) / 1000;
            if (wall * 1000 < duration) return;
            delete app.render;
            delete app.fixedUpdate;
            // FIXED_DT is 1/120 s.
            resolve({ cap: app.targetFps, fps: frames / wall, steps: steps / wall, drift: steps / 120 / wall - 1 });
          };
        }),
      MEASURE_MS,
    );
    results[query] = r;
    rows.push([query || '(default)', r.cap, r.fps.toFixed(1), r.steps.toFixed(1), `${(r.drift * 100).toFixed(2)}%`]);
    console.log(`  cadence ${query || 'default'}: ${r.fps.toFixed(1)} fps, ${r.steps.toFixed(1)} steps/s`);
    await page.close();
  }

  const page = await board(browser, `${url}?fps=bogus`, 960, 600, 1);
  const fallback = await page.evaluate(() => window.__sakay.targetFps);
  await page.keyboard.press('l');
  await page.locator('button[data-fps="30"]').click();
  const picked = await page.evaluate(() => window.__sakay.targetFps);
  const synced = await page.evaluate(() => {
    window.__sakay.setTargetFps(60);
    return document.querySelector('button[data-fps="60"]').getAttribute('aria-pressed');
  });
  await page.goto(`${url}?fps=uncapped`);
  await page.waitForFunction(() => window.__sakay);
  const uncapped = await page.evaluate(() => window.__sakay.targetFps);
  await page.close();

  const [low, high] = DEFAULT_FPS_RANGE;
  const standard = results[''];
  table(['URL', 'cap', 'drawn fps', 'sim steps/s', 'sim vs wall'], rows);
  say(`- ${gate(standard.cap === 24 && standard.fps >= low && standard.fps <= high, 'default cadence off 24 fps')} default draws ${standard.fps.toFixed(1)} fps (gate ${low}–${high})`);
  const steady = Object.values(results).every((r) => Math.abs(r.drift) <= MAX_DRIFT);
  say(`- ${gate(steady, 'simulation drifted from wall time')} simulation keeps wall time within ${MAX_DRIFT * 100}% at 24, 30 and 60 fps`);
  say(`- ${gate(fallback === 24 && picked === 30 && synced === 'true' && uncapped === 0, 'fps controls broken')} ?fps= fallback and uncapped, Lab picker and setTargetFps`);
  say();
}

async function perfHud(browser, url) {
  const page = await board(browser, url, 1280, 760, 1);
  const hud = page.locator('.perf');
  const offAtStart = !(await hud.isVisible());
  await page.keyboard.press('p');
  await page.waitForTimeout(800);
  const values = await page.locator('.perf dd').allTextContents();
  const filled = values.length === 9 && values.every((v) => v !== '–' && !v.includes('undefined'));
  const capShown = values[0]?.endsWith('· cap 24');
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
  say(`- ${gate(capShown, 'Perf HUD hides the frame cap')} FPS row shows the cap: ${values[0]}`);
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
  say(`Chrome ${browser.version()}, ${new Date().toISOString()}, painterly ${PAINTERLY ?? 'default'}`);
  // Headroom and leaks are judged at 60 fps; the 24 fps default has its own check.
  await soak(browser, `${url}?fps=60`);
  await frameRates(browser, `${url}?fps=60`);
  await cadence(browser, url);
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
