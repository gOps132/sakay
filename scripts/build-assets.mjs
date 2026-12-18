import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'sakay-'));
const blender = process.env.BLENDER ?? '/Applications/Blender.app/Contents/MacOS/Blender';
const run = promisify(execFile);

const args = process.argv.slice(2);
const options = [];
for (const arg of args) {
  if (arg === '--previews') options.push('--previews');
  else throw new Error(`Unknown argument ${arg}; use --previews`);
}

async function bake(script, ...scriptArgs) {
  const result = await run(
    blender,
    ['-b', '--factory-startup', '--python-exit-code', '1', '-P', `assets/src/blender/${script}.py`, '--', ...scriptArgs],
    { cwd: root, maxBuffer: 16777216 },
  );
  console.log(result.stdout.split('\n').filter((line) => /^(\||Checked|Contact|Saved:)/.test(line)).join('\n'));
}

async function evaluate(jobs) {
  for (let i = 0; i < jobs.length; i += 4) {
    const running = jobs.slice(i, i + 4).map(([source, out]) =>
      run('npx', ['-y', 'forma-3d@0.4.6', 'eval', '--scene', '--out', out, source], { cwd: root }),
    );
    const failed = (await Promise.allSettled(running)).find((job) => job.status === 'rejected');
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
  const files = (await readdir(dir)).filter((name) => name.endsWith('.forma')).sort();
  for (const group of ['npc', 'props']) await mkdir(join(root, 'public/assets', group), { recursive: true });
  await evaluate(files.map((file) => [join(dir, file), join(scratch, file.replace(/\.forma$/, '.glb'))]));
  await bake('props', scratch);
  for (const shape of ['slim', 'average', 'stocky', 'heavy', 'student', 'kid', 'lola', 'lolo', 'businessman', 'dress']) {
    await bake('commuter', shape);
    await nearestOnly(join(root, `public/assets/npc/commuter_${shape}.glb`));
  }
}

try {
  await buildProps();
  await bake('verify', ...options);
} catch (error) {
  console.error(error.stdout?.slice(-2000), error.stderr?.slice(-1000));
  throw new Error(error.message);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
