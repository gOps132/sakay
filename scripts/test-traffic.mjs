import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const server = await createServer({ server: { port: 0 } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    let seed = 208;
    Math.random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.__sakay);
  console.log(await page.evaluate(() => {
    const app = window.__sakay;
    app.engine.pause();
    app.atmosphere.set('cruiseSpeed', 55);
    const { street, physics } = app;
    // Independent projection of model rectangles, including wheels and lamps.
    const size = { car: [.86, 1.975], taxi: [.86, 1.975], motorbike: [.29, .98],
      jeepney: [1.1, 2.945], oldjeepney: [1.02, 2.8], truck: [1.1, 3] };
    function box(p, w, l, shift = 0) {
      const c = Math.cos(p.heading), s = Math.sin(p.heading);
      const points = [];
      for (const x of [-w, w]) for (const z of [shift - l, shift + l]) {
        points.push([p.x + c*x + s*z, p.z + s*x - c*z]);
      }
      return { points, axes: [[c,s],[s,-c]], x:p.x, z:p.z, y:p.y };
    }
    function overlaps(a,b) {
      if (Math.abs(a.x-b.x)>9 || Math.abs(a.z-b.z)>9 || Math.abs(a.y-b.y)>3.1) return false;
      return [...a.axes,...b.axes].every(([x,z]) => {
        const project = ([px,pz]) => px*x+pz*z;
        const u = a.points.map(project), v = b.points.map(project);
        return Math.min(...u)<Math.max(...v) && Math.min(...v)<Math.max(...u);
      });
    }
    let checks = 0, peak = 0, stops = 0, moving = 0;
    physics.on('doorOpen', () => stops++);
    function check(frame) {
      const boxes = [box(physics.pose,1.06,3.59,.71)];
      const names = ['player'];
      for (const v of street.vehicles.slice(0,Math.round(14*street.traffic))) {
        if (v.active === false) continue;
        const [w,l] = size[v.kind];
        const b = box(app.route.offset(v.s,v.lateral,{}),w,l);
        const name = `${v.kind}@${v.s.toFixed(2)}`;
        for (let i=0;i<boxes.length;i++) {
          checks++;
          if (overlaps(boxes[i],b)) throw Error(`${app.route.code} frame ${frame}: ${names[i]} hits ${name}`);
        }
        if (v.lane !== 'oncoming' && v.lateral-w < -2.6) throw Error(`Crossed centreline: ${name}`);
        boxes.push(b);
        names.push(name);
        if (v.pace > 1) moving++;
      }
      peak = Math.max(peak,boxes.length-1);
      if (boxes.length-1 < Math.floor(12*street.traffic)) throw Error(`Missing traffic at ${frame}`);
    }
    for (const code of ['01Kx','MI-04A']) {
      app.setRoute(code,0);
      const r = app.route;
      let sharp = 0, straight = 0;
      for (let s=0;s<r.length;s+=r.step) {
        if (Math.abs(r.kappaAt(s))>Math.abs(r.kappaAt(sharp))) sharp=s;
        if (r.sharpestAhead(s,60)<r.sharpestAhead(straight,60)) straight=s;
      }
      for (const start of [straight,sharp-15,r.length-5]) {
        physics.jumpTo(start);
        const before = physics.distance;
        for (let i=0;i<4800;i++) {
          if (i%1200===0) app.setTraffic([0,2,1,2][i/1200]);
          if (i===4) app.setTraffic(2);
          if (i===1650) physics.requestStop();
          if (i===0 || i===4 || i%1200===0) check(i);
          app.fixedUpdate(1/120);
          check(i);
        }
        if (physics.distance-before<30) {
          const nearby = street.vehicles.filter(v => v.active && Math.hypot(v.box.x-physics.pose.x,v.box.z-physics.pose.z)<15)
            .map(v => [v.kind,v.lane,r.delta(physics.s,v.s),v.pace,v.box.x-physics.pose.x,v.box.z-physics.pose.z]);
          throw Error(`Stalled on ${code} at ${start}: ${JSON.stringify({distance:physics.distance-before,pose:physics.pose,nearby})}`);
        }
      }
    }
    if (peak!==28 || !stops || moving<100000) throw Error(`Insufficient coverage: ${peak}, ${stops}, ${moving}`);
    return { checks, peak, stops, moving, collisions:0 };
  }));
} finally {
  await browser?.close();
  await server.close();
}
