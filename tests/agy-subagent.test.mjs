import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import register, { delegate, modelId, parseReply, readRoles, sandboxArgs } from '../agy-subagent.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'omp-native-test-'));
  const agent = join(root, 'agent'),
    project = join(root, 'project');
  const orig = { ...process.env };
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.HOME = root;
  t.after(async () => {
    for (const key of ['PI_CODING_AGENT_DIR', 'HOME']) {
      if (orig[key] === undefined) delete process.env[key];
      else process.env[key] = orig[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(agent);
  await mkdir(join(project, '.omp'), { recursive: true });
  return { root, agent, project };
}

test('native selectors and effort must map explicitly', () => {
  assert.equal(modelId('antigravity-cli/gemini-4-hydrogen'), 'gemini-4-hydrogen-medium');
  assert.equal(modelId('antigravity-cli/gemini-4-neon:xhigh'), 'gemini-4-neon-xhigh');
  for (const bad of [
    'gemini-app/gemini-neon',
    'antigravity-cli/gemini-4-carbon:xhigh',
    'antigravity-cli/gemini-4-hydrogen;rm',
    'other',
    '@default',
  ])
    assert.throws(() => modelId(bad));
});

test('project roles take precedence, unrelated assignments are ignored', async (t) => {
  const { agent, project } = await fixture(t);
  await writeFile(
    join(agent, 'config.yml'),
    JSON.stringify({ modelRoles: { 'agy-worker': 'global', 'agy-review': 'shared', task: 'other' } }),
  );
  await writeFile(
    join(project, '.omp/config.yml'),
    JSON.stringify({ modelRoles: { 'agy-worker': 'local' } }),
  );
  assert.deepEqual(await readRoles(project, JSON.parse), { worker: 'local', review: 'shared' });
  await writeFile(join(project, '.omp/config.yml'), 'bad');
  await assert.rejects(readRoles(project, JSON.parse), /YAML/);
});

test('never classify CLI failure, denied action or missing output as a successful turn', () => {
  assert.equal(parseReply('{"status":"SUCCESS","response":" OK " }').answer, 'OK');
  for (const data of [
    'bad JSON',
    '{"status":"ERROR","response":"error"}',
    '{"status":"SUCCESS","response":"RESOURCE_EXHAUSTED (code 429)"}',
    '{"status":"SUCCESS","response":""}',
    '{"status":"SUCCESS","response":"partial","denied_actions":[{"action":"command"}]}',
  ])
    assert.throws(() => parseReply(data));
});

test('register three native tools and a command, without registering a provider', () => {
  const tools = [],
    commands = [];
  register({
    on() {},
    registerTool: (def) => tools.push(def.name),
    registerCommand: (name) => commands.push(name),
    zod: { string() {}, object() {} },
  });
  assert.deepEqual(tools, ['agy_advisor', 'agy_review', 'agy_worker']);
  assert.deepEqual(commands, ['agy']);
});

test('worker starts at HEAD, preserves dirty original and returns changes for inspection', async (t) => {
  const { project } = await fixture(t);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: project });
  git('init', '-q');
  const file = join(project, 'note');
  await writeFile(file, 'committed\n');
  git('add', 'note');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  await writeFile(file, 'unsaved\n');
  const result = await delegate(project, 'worker', 'change note', null, null, {
    parse: JSON.parse,
    async run(space) {
      assert.notEqual(space.cwd, project);
      const target = join(space.cwd, 'note');
      assert.equal(await readFile(target, 'utf8'), 'committed\n');
      await writeFile(target, 'edited\n');
      return { answer: 'Edited note.' };
    },
  });
  assert.match(result.content[0].text, /M note/);
  assert.equal(await readFile(file, 'utf8'), 'unsaved\n');
  assert.equal(await readFile(join(result.details.worktree, 'note'), 'utf8'), 'edited\n');
});

test('cancelled and invalid operations do not start a process', async (t) => {
  const { project } = await fixture(t);
  await assert.rejects(delegate(project, 'worker', 'x', AbortSignal.abort()), /abort/i);
  await assert.rejects(delegate(project, 'worker', 'x'), /Git/);
  await assert.rejects(delegate(project, 'review', '   '), /AGY/);
});

test(
  'Linux sandbox enforces project read-only, keeps sibling files outside',
  {
    skip: !existsSync('/usr/bin/bwrap'),
  },
  async (t) => {
    const { root, project } = await fixture(t);
    await mkdir(join(root, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(join(project, 'sample'), 'old');
    await writeFile(join(root, 'private'), 'private');
    const flags = sandboxArgs({ root: project, cwd: project }, '/usr/bin/sh', root);
    const r = spawnSync(
      '/usr/bin/bwrap',
      [...flags, '-c', 'test -r sample && test ! -e ../private && ! touch should-fail && ! rm sample'],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(await readFile(join(project, 'sample'), 'utf8'), 'old');
  },
);

test('review exposes staged and unstaged changes separately and cleans up snapshots', async (t) => {
  const { project } = await fixture(t);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: project });
  git('init', '-q');
  const file = join(project, 'note');
  await writeFile(file, 'base\n');
  git('add', 'note');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  await writeFile(file, 'staged\n');
  git('add', 'note');
  await writeFile(file, 'working\n');
  let dir;
  await delegate(project, 'review', 'review changes', null, null, {
    parse: JSON.parse,
    async run(space) {
      dir = space.review;
      assert.match(await readFile(join(dir, 'staged.diff'), 'utf8'), /-base\n\+staged/);
      assert.match(await readFile(join(dir, 'unstaged.diff'), 'utf8'), /-staged\n\+working/);
      assert.match(await readFile(join(dir, 'changes.diff'), 'utf8'), /-base\n\+working/);
      return { answer: 'Checked.' };
    },
  });
  assert.ok(!existsSync(dir));
});
