import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'sakay-'));
const blender = process.env.BLENDER ?? '/Applications/Blender.app/Contents/MacOS/Blender';
const run = promisify(execFile);
async function bake(script, ...args) {
  const result = await run(blender, ['-b', '--factory-startup', '--python-exit-code', '1',
    '-P', `assets/src/blender/${script}.py`, '--', ...args], { cwd: root, maxBuffer: 16777216 });
  console.log(result.stdout.split('\n').filter(line => /^(\||Checked|Saved:)/.test(line)).join('\n'));
}

try {
  const dir = join(root, 'assets/src/forma');
  const files = (await readdir(dir)).filter(name => name.endsWith('.forma')).sort();
  for (const group of ['npc', 'props']) await mkdir(join(root, 'public/assets', group), { recursive: true });
  for (let i = 0; i < files.length; i += 4) {
    const jobs = files.slice(i, i + 4).map(file => run('npx', ['-y', 'forma-3d@0.4.6', 'eval', '--scene',
      '--out', join(scratch, file.replace(/\.forma$/, '.glb')), join(dir, file)], { cwd: root }));
    const failed = (await Promise.allSettled(jobs)).find(job => job.status === 'rejected');
    if (failed) throw failed.reason;
  }
  await bake('props', scratch);
  for (const shape of ['slim', 'average', 'stocky', 'heavy']) await bake('commuter', shape);
  await bake('verify', ...(process.argv.includes('--previews') ? ['--previews'] : []));
} catch (error) {
  console.error(error.stdout?.slice(-2000), error.stderr?.slice(-1000));
  throw new Error(error.message);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
