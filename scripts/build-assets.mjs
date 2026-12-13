import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'sakay-'));
const blender = process.env.BLENDER ?? '/Applications/Blender.app/Contents/MacOS/Blender';
const run = promisify(execFile);
const tiers = ['landmarks', 'kitbash', 'street'];
const queue = JSON.parse(await readFile(join(root, 'assets/exteriors/queue.json'), 'utf8'));

// --only exteriors and --batch <id> leave commuters and props untouched.
const args = process.argv.slice(2);
const options = [];
let batch, exteriorsOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--previews') options.push('--previews');
  else if (args[i] === '--only' && args[i + 1] === 'exteriors') { exteriorsOnly = true; i++; }
  else if (args[i] === '--batch' && args[i + 1]) { exteriorsOnly = true; batch = args[++i]; }
  else throw new Error(`Unknown argument ${args[i]}; use --previews, --only exteriors or --batch <id>`);
}
const wanted = queue.batches.find(item => item.id === batch);
if (batch && !wanted) throw new Error(`Unknown batch ${batch}: ${queue.batches.map(item => item.id).join(', ')}`);
if (exteriorsOnly) options.push('--only', 'exteriors');
if (batch) options.push('--batch', batch);
async function bake(script, ...args) {
  const result = await run(blender, ['-b', '--factory-startup', '--python-exit-code', '1',
    '-P', `assets/src/blender/${script}.py`, '--', ...args], { cwd: root, maxBuffer: 16777216 });
  console.log(result.stdout.split('\n').filter(line => /^(\||Checked|Contact|Saved:)/.test(line)).join('\n'));
}

// Returns the .forma files under assets/src/forma/exteriors/<tier>/, if any.
async function exteriorSources() {
  const base = join(root, 'assets/src/forma/exteriors');
  const entries = await readdir(base, { recursive: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const owners = new Map(queue.batches.flatMap(item => item.assets.map(asset => [asset.id, item])));
  return entries.filter(name => name.endsWith('.forma')).sort().flatMap(name => {
    const [tier, file, ...rest] = name.split('/');
    const id = file?.replace(/\.forma$/, '');
    const owner = owners.get(id);
    if (rest.length || !tiers.includes(tier) || owner?.tier !== tier) {
      throw new Error(`exteriors/${name}: ${owner ? `belongs in ${owner.tier}/${id}.forma`
        : 'not <tier>/<id>.forma for an asset in assets/exteriors/queue.json'}`);
    }
    return !batch || owner.id === batch ? [{ tier, id, path: join(base, name) }] : [];
  });
}

async function evaluate(jobs) {
  for (let i = 0; i < jobs.length; i += 4) {
    const running = jobs.slice(i, i + 4).map(([source, out]) =>
      run('npx', ['-y', 'forma-3d@0.4.6', 'eval', '--scene', '--out', out, source], { cwd: root }));
    const failed = (await Promise.allSettled(running)).find(job => job.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

// Blender's Closest uses NEAREST_MIPMAP_NEAREST. A mip would blend
// unrelated palette regions. Both GL constants occupy four ASCII bytes.
async function nearestOnly(path) {
  const glb = await readFile(path);
  const json = glb.subarray(20, 20 + glb.readUInt32LE(12));
  const sampler = json.indexOf('"minFilter":9984');
  if (sampler >= 0) {
    json.write('"minFilter":9728', sampler);
    await writeFile(path, glb);
  }
}

async function buildProps() {
  const dir = join(root, 'assets/src/forma');
  const files = (await readdir(dir)).filter(name => name.endsWith('.forma')).sort();
  for (const group of ['npc', 'props']) await mkdir(join(root, 'public/assets', group), { recursive: true });
  await evaluate(files.map(file => [join(dir, file), join(scratch, file.replace(/\.forma$/, '.glb'))]));
  await bake('props', scratch);
  for (const shape of ['slim', 'average', 'stocky', 'heavy', 'student']) {
    await bake('commuter', shape);
    await nearestOnly(join(root, `public/assets/npc/commuter_${shape}.glb`));
  }
}

async function buildExteriors() {
  const sources = await exteriorSources();
  const missing = wanted?.assets.filter(asset => !sources.some(source => source.id === asset.id));
  if (wanted) console.log(`${batch}: ${sources.length}/${wanted.assets.length} sources`
    + (missing.length ? `, missing ${missing.map(asset => `${wanted.tier}/${asset.id}.forma`).join(', ')}` : ''));
  if (!sources.length) return console.log('No exterior sources to build.');
  const staged = join(scratch, 'exteriors');
  for (const tier of tiers) await mkdir(join(staged, tier), { recursive: true });
  await evaluate(sources.map(({ tier, id, path }) => [path, join(staged, tier, `${id}.glb`)]));
  await bake('exteriors', staged);
  for (const { tier, id } of sources) {
    const path = join(root, 'public/assets/exteriors', tier, `${id}.glb`);
    await nearestOnly(path);
    console.log(`Built ${relative(root, path)}`);
  }
}

try {
  // Reads and validates the exterior sources first, so a misplaced file fails fast.
  await exteriorSources();
  if (!exteriorsOnly) await buildProps();
  await buildExteriors();
  await bake('verify', ...options);
} catch (error) {
  console.error(error.stdout?.slice(-2000), error.stderr?.slice(-1000));
  throw new Error(error.message);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
