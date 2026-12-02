import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MUTANTS } from './mutants.mjs';

const run = promisify(execFile);
const root = process.cwd();
const only = process.argv.slice(2);
const CONCURRENCY = 6;

async function workTree() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'invariants-'));

  for (const entry of ['src', 'test', 'package.json', 'tsconfig.json']) await cp(path.join(root, entry), path.join(dir, entry), { recursive: true });
  await symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));

  return dir;
}

async function build(dir) {
  await run(process.execPath, [path.join(dir, 'node_modules/typescript/bin/tsc')], { cwd: dir });
}

async function execute(dir, ids) {
  const env = { ...process.env, INVARIANT_ONLY: ids.join(',') };

  try {
    const { stderr } = await run(process.execPath, [path.join(dir, 'dist/test/invariantTest.js')], { cwd: dir, env, maxBuffer: 1 << 26 });

    return { code: 0, output: stderr };
  } catch (error) {
    return { code: error.code ?? 1, output: `${error.stderr ?? ''}${error.stdout ?? ''}${error.message}` };
  }
}

async function applyEdits(dir, edits) {
  for (const { file, find, replace, count } of edits) {
    const target = path.join(dir, file);
    const source = await readFile(target, 'utf8');
    const found = source.split(find).length - 1;

    if (found !== count) throw new Error(`stale mutant: expected ${count} match(es) of ${JSON.stringify(find.slice(0, 60))} in ${file}, found ${found}`);
    await writeFile(target, source.split(find).join(replace));
  }
}

async function tryMutant(mutant) {
  const dir = await workTree();

  try {
    await applyEdits(dir, mutant.edits);

    try {
      await build(dir);
    } catch (error) {
      return { mutant, verdict: 'does not compile', detail: String(error.stdout ?? error.message).split('\n').slice(0, 3).join(' ') };
    }

    const { output } = await execute(dir, mutant.catches);
    const failed = new Set([...output.matchAll(/^ {2}FAIL {5}(\S+)/gm)].map((match) => match[1]));
    const missed = mutant.catches.filter((id) => !failed.has(id));

    return { mutant, verdict: missed.length === 0 ? 'caught' : 'MISSED', detail: missed.length === 0 ? mutant.catches.join(', ') : `${missed.join(', ')} still passed` };
  } catch (error) {
    return { mutant, verdict: 'ERROR', detail: error.message };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  const started = Date.now();
  const base = await workTree();
  let status = 0;

  try {
    await build(base);
    const { code, output } = await execute(base, []);
    const summary = output.trim().split('\n').at(-1);
    console.log(`${code === 0 ? 'ok' : 'FAIL'}  unmodified code: ${summary}`);

    if (code !== 0) {
      console.log(output);
      process.exit(1);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }

  const selected = MUTANTS.filter((mutant) => only.length === 0 || only.includes(mutant.name));
  const results = [];
  let cursor = 0;

  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (cursor < selected.length) {
      const mutant = selected[cursor];
      cursor += 1;
      results.push(await tryMutant(mutant));
    }
  }));

  for (const { mutant, verdict, detail } of selected.map((entry) => results.find((result) => result.mutant === entry))) {
    const label = mutant.kind === 'fix' ? 'finding fixed' : 'code broken';

    if (verdict !== 'caught') status = 1;
    console.log(`${verdict.padEnd(7)}  ${mutant.name}  (${label}) -> ${detail}`);
  }

  const covered = new Set(selected.flatMap((mutant) => mutant.catches));
  console.log(`\n${selected.length} variants, ${covered.size} checks exercised, ${((Date.now() - started) / 1000).toFixed(0)}s`);
  process.exit(status);
}

await main();
