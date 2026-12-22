import { readFile, mkdir, mkdtemp, unlink, rmdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = fileURLToPath(new URL('../', import.meta.url));
const values = {};
for (const filename of ['.env', '.dev.vars']) {
  try {
    const parsed = dotenv.parse(await readFile(path.join(root, filename)));
    for (const key of ['GEMINI_API_KEY', 'TURNSTILE_SECRET_KEY']) {
      if (parsed[key]?.trim()) values[key] = parsed[key].trim();
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
for (const key of ['GEMINI_API_KEY', 'TURNSTILE_SECRET_KEY']) {
  if (process.env[key]?.trim()) values[key] = process.env[key].trim();
  if (!values[key]) throw new Error(`Configure ${key} no .dev.vars antes de publicar.`);
}
if (/^[123]x0/.test(values.TURNSTILE_SECRET_KEY)) {
  throw new Error('A publicação exige a Secret Key real do Turnstile, correspondente ao widget público.');
}

await mkdir(path.join(root, '.cache'), { recursive: true });
const directory = await mkdtemp(path.join(root, '.cache', 'deploy-'));
const secretsFile = path.join(directory, 'secrets.json');
try {
  await writeFile(secretsFile, JSON.stringify(values), { mode: 0o600, flag: 'wx' });
  const wrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const child = spawn(process.execPath, [wrangler, 'deploy', '--config', 'wrangler.jsonc', '--secrets-file', secretsFile, ...process.argv.slice(2)], {
    cwd: root, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }
  });
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
  process.exitCode = status;
} finally {
  await unlink(secretsFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
  await rmdir(directory);
}
