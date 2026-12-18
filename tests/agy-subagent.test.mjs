import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import register, {
  parseAssignment,
  delegate,
  modelId,
  parseReply,
  readRoles,
  sandboxArgs,
} from '../agy-subagent.mjs';

import {
  profiles,
  selectAccount,
  parseUsage,
  remaining,
  summary,
  inspectAccount,
  loginFailure,
} from '../agy-profiles.mjs';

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

test('the sandbox never takes the profiles folder or a profile state as the project', () => {
  const home = '/home/u';
  const profiles = home + '/.local/share/omp-agy/profiles';
  const primary = home + '/.gemini/antigravity-cli';
  const cases = [
    { root: profiles, account: { state: primary } },
    { root: profiles + '/a/work', account: { state: primary } },
    { root: home + '/.local/share', account: { state: primary } },
    { root: profiles + '/a', account: { state: profiles + '/a' } },
    { root: primary, account: undefined },
  ];
  for (const space of cases)
    assert.throws(() => sandboxArgs({ ...space, cwd: space.root }, '/usr/bin/sh', home), /Каталог профілів/, space.root);
});

test('native selectors and effort must map explicitly', () => {
  assert.equal(modelId('antigravity-cli/gemini-4-hydrogen'), 'gemini-4-hydrogen-medium');
  assert.equal(modelId('antigravity-cli/gemini-helium'), 'gemini-helium-medium');
  assert.equal(modelId('antigravity-cli/gemini-helium:xhigh'), 'gemini-helium-xhigh');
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

const hydrogen = 'gemini-helium-high';
function candidate(name, weekly, hours, primary = false) {
  return {
    name,
    primary,
    email: name + '@example.invalid',
    models: [hydrogen],
    groups: { gemini: { weekly, '5h': hours } },
  };
}

test('profile mapping is local, rejects ambiguous identities and unsafe names', async (t) => {
  const { root } = await fixture(t);
  const dir = join(root, '.config/omp-agy');
  await mkdir(dir, { recursive: true });
  const save = (accounts) =>
    writeFile(join(dir, 'profiles.json'), JSON.stringify({ primary: 'mine', accounts }));
  await save({ foo: 'First@example.invalid', mine: 'me@example.invalid' });
  const [extra, main] = await profiles(root);
  assert.equal(main.state, join(root, '.gemini/antigravity-cli'));
  assert.equal(extra.state, join(root, '.local/share/omp-agy/profiles/foo'));
  assert.equal(extra.email, 'first@example.invalid');
  for (const invalid of [
    { mine: 'a@example.invalid', foo: 'A@example.invalid' },
    { mine: 'a@example.invalid', '../bar': 'b@example.invalid' },
    { whatever: 'a@example.invalid' },
  ]) {
    await save(invalid);
    await assert.rejects(profiles(root));
  }
});

test('explicit pool without primary never uses the native login or a different model', async (t) => {
  const { root } = await fixture(t);
  const dir = join(root, '.config/omp-agy');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'profiles.json');
  const config = {
    accounts: { first: 'one@example.invalid', second: 'two@example.invalid' },
    allowedModels: [hydrogen],
    planLabel: 'Test plan',
  };
  await writeFile(file, JSON.stringify(config));
  const seen = [];
  const options = {
    home: root,
    inspect: async (a) => {
      seen.push(a.name);
      assert.equal(a.primary, false);
      assert.equal(a.state, join(root, '.local/share/omp-agy/profiles', a.name));
      return { ...a, groups: { gemini: { weekly: 0, '5h': 1 } }, models: [hydrogen] };
    },
  };
  await assert.rejects(selectAccount(hydrogen, 'main', null, options), /Невідомий/);
  for (const requested of [undefined, 'first'])
    await assert.rejects(selectAccount('gemini-4-neon-high', requested, null, options), /не дозволена/);
  assert.deepEqual(seen, []);
  await assert.rejects(selectAccount(hydrogen, undefined, null, options), /Немає доступного/);
  assert.deepEqual(seen, ['first', 'second']);
  const rows = await profiles(root);
  assert.match(summary(rows[0]), /Test plan/);
  const ok = await selectAccount(hydrogen, undefined, null, {
    home: root,
    inspect: async (a) => candidate(a.name, a.name === 'first' ? 0.1 : 0.6, 1),
  });
  assert.equal(ok.account.name, 'second');
  await ok.release();
  for (const invalid of [{ accounts: {} }, { ...config, allowedModels: [] }]) {
    await writeFile(file, JSON.stringify(invalid));
    await assert.rejects(profiles(root));
  }
  await mkdir(rows[0].state, { recursive: true });
  await rm(file);
  await assert.rejects(selectAccount(hydrogen, undefined, null, options), /profiles.json/);
});

test('CLI quota uses the tighter model window and ignores disabled buckets', () => {
  const usage = parseUsage(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              buckets: [
                { id: 'gemini-5h', remaining_fraction: 0.5 },
                { id: 'gemini-weekly', remaining_fraction: 0.15 },
                { id: '3p-5h', disabled: true, remaining_fraction: 0 },
                { id: '3p-weekly', remaining_fraction: 0.8 },
              ],
            },
          ],
        },
      },
    }),
  );
  assert.equal(remaining(usage, hydrogen), 0.15);
  assert.equal(remaining(usage, 'claude-sonnet-5-5-medium'), 0.8);
  assert.equal(remaining({}, hydrogen), undefined);
  assert.match(summary({ ...candidate('a', 1, 1), ...usage }), /Helium high.*50%.*15%/);
});

test('parallel reservations spread jobs and spare primary, even if primary has more quota', async (t) => {
  const { root } = await fixture(t);
  const accessed = [];
  const options = {
    home: root,
    accounts: [candidate('one', 0.9, 0.1), candidate('two', 0.65, 0.5), candidate('mine', 1, 1, true)],
    inspect: async (row) => {
      accessed.push(row.name);
      return row;
    },
  };
  const reserve = () => selectAccount(hydrogen, undefined, null, options);
  const first = await reserve();
  assert.equal(first.account.name, 'two');
  const second = await reserve();
  assert.equal(second.account.name, 'one');
  assert.ok(!accessed.includes('mine'));
  await first.release();
  await second.release();
  const concurrent = await Promise.all([reserve(), reserve()]);
  assert.equal(new Set(concurrent.map((r) => r.account.name)).size, 2);
  await Promise.all(concurrent.map((r) => r.release()));
});

test('unknown quota, wrong identity, absent models and empty windows do not trigger automatic use', async (t) => {
  const { root } = await fixture(t);
  const mine = candidate('mine', 0.03, 0.7, true);
  const options = {
    home: root,
    inspect: async (x) => x,
    accounts: [
      { ...candidate('wrong', 1, 1), error: 'mismatch' },
      { ...candidate('nomodel', 1, 1), models: [] },
      candidate('empty', 0, 1),
      { ...candidate('unknown', 1, 1), groups: {} },
      mine,
    ],
  };
  await assert.rejects(selectAccount(hydrogen, undefined, null, options), /10%/);
  await assert.rejects(selectAccount(hydrogen, 'wrong', null, options), /mismatch/);
  await assert.rejects(selectAccount(hydrogen, 'missing', null, options), /Невідомий/);
  const selected = await selectAccount(hydrogen, 'mine', null, options);
  assert.equal(selected.account, mine);
  await selected.release();
  mine.groups.gemini.weekly = 0.42;
  const backup = await selectAccount(hydrogen, undefined, null, options);
  assert.equal(backup.account, mine);
  await backup.release();
});

test('manual direct write and profile selection require specific syntax', () => {
  assert.deepEqual(parseAssignment('worker', '@one --here fix the bug'), {
    account: 'one',
    direct: true,
    task: 'fix the bug',
  });
  assert.deepEqual(parseAssignment('worker', 'ordinary --here text'), {
    account: undefined,
    direct: false,
    task: 'ordinary --here text',
  });
  assert.throws(() => parseAssignment('review', '--here x'));
  assert.throws(() => parseAssignment('worker', '@one @two x'));
  assert.throws(() => parseAssignment('worker', '@one --here'));
});

test('a failed delegated task frees its slot and never resends work to another account', async (t) => {
  const { project } = await fixture(t);
  let selected = 0,
    runs = 0,
    releases = 0;
  await assert.rejects(
    delegate(project, 'advisor', 'question', null, null, {
      parse: JSON.parse,
      async select() {
        selected++;
        return {
          account: { name: 'one' },
          release: async () => {
            releases++;
          },
        };
      },
      async run(space) {
        runs++;
        assert.equal(space.account.name, 'one');
        throw new Error('429');
      },
    }),
    /429.*@one/,
  );
  assert.deepEqual([selected, runs, releases], [1, 1, 1]);
});

test(
  'Linux: manual --here edits current checkout, protects Git metadata and isolates identity',
  { skip: !existsSync('/usr/bin/bwrap') },
  async (t) => {
    const { project, root } = await fixture(t);
    const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: project });
    git('init', '-q');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'base',
    );
    await writeFile(join(project, 'note'), 'unsaved');
    const state = join(root, '.local/share/omp-agy/profiles/one');
    const main = join(root, '.gemini/antigravity-cli');
    for (const path of [state, main]) await mkdir(path, { recursive: true });
    await writeFile(join(state, 'name'), 'one');
    await writeFile(join(main, 'name'), 'main');
    const result = await delegate(project, 'worker', 'add line', null, null, {
      parse: JSON.parse,
      direct: true,
      async select() {
        return { account: { name: 'one', state }, release: async () => {} };
      },
      async run(space) {
        assert.equal(space.cwd, project);
        const flags = sandboxArgs(space, '/usr/bin/sh', root);
        const r = spawnSync(
          '/usr/bin/bwrap',
          [
            ...flags,
            '-c',
            'test "$(cat "$HOME/.gemini/antigravity-cli/name")" = one && ! touch .git/new && ! test -e "$HOME/.local/share/omp-agy/profiles/one" && printf edited >> note',
          ],
          { env: { HOME: root, PATH: '/usr/bin:/bin' }, encoding: 'utf8' },
        );
        assert.equal(r.status, 0, r.stderr);
        return { answer: 'Edited.' };
      },
    });
    assert.equal(await readFile(join(project, 'note'), 'utf8'), 'unsavededited');
    assert.equal(result.details.direct, true);
    assert.equal(result.details.worktree, undefined);
    assert.equal(await readFile(join(main, 'name'), 'utf8'), 'main');
  },
);

test(
  'Linux: login, models and quota use the selected mount, never the main login',
  { skip: !existsSync('/usr/bin/bwrap') },
  async (t) => {
    const { root } = await fixture(t);
    const bin = join(root, '.local/bin');
    const state = join(root, '.local/share/omp-agy/profiles/other');
    await mkdir(bin, { recursive: true });
    await mkdir(state, { recursive: true });
    await writeFile(join(state, 'email'), 'other@example.invalid');
    await writeFile(
      join(bin, 'agy'),
      [
        '#!/bin/sh',
        'case "$1" in',
        'login) echo "Signed in as $(cat "$HOME/.gemini/antigravity-cli/email") (Google OAuth)." ;;',
        'models) echo gemini-helium-high ;;',
        'usage) echo \'{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":0.4}]}]}}}\' ;;',
        'esac',
      ].join('\n'),
      { mode: 0o700 },
    );
    const acc = { state, name: 'other', email: 'other@example.invalid' };
    const row = await inspectAccount(acc);
    assert.equal(row.email, acc.email);
    assert.deepEqual(row.models, [hydrogen]);
    assert.equal(remaining(row, hydrogen), 0.4);
    assert.equal((await inspectAccount({ ...acc, email: 'bad@example.invalid' })).mismatch, true);
  },
);

test('sign-in diagnostics distinguish an extra Google verification step from other CLI failures', () => {
  const acc = { name: 'secondary', email: 'other@example.invalid' };
  assert.match(loginFailure(1, true, acc), /перевірку Antigravity.*other@example.invalid.*login secondary/);
  assert.match(loginFailure(2, false, acc), /кодом 2/);
});

test('manual commands show safe login instructions and keep --here out of autonomous tool inputs', async (t) => {
  const { root } = await fixture(t);
  const config = join(root, '.config/omp-agy');
  await mkdir(config, { recursive: true });
  await writeFile(
    join(config, 'profiles.json'),
    JSON.stringify({
      primary: 'main',
      accounts: { other: 'other@example.invalid', main: 'me@example.invalid' },
    }),
  );
  let cmd, output;
  register({
    on() {},
    registerTool(def) {
      assert.deepEqual(Object.keys(def.parameters), ['task']);
    },
    registerCommand(name, def) {
      cmd = def;
    },
    sendMessage(msg, opts) {
      output = msg.content;
      assert.equal(opts.triggerTurn, false);
    },
    zod: {
      string() {
        return 'string';
      },
      object(obj) {
        return obj;
      },
    },
  });
  await cmd.handler('login other', {});
  assert.match(output, /agy-accounts login other/);
  await cmd.handler('login main', {});
  assert.doesNotMatch(output, /login main/);
  await cmd.handler('accounts', {});
  assert.match(output, /@other.*потрібен вхід/);
});
