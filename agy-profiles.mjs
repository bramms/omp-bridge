// Local identities only. Authentication and quota requests stay inside Google's CLI.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function profiles(home = homedir()) {
  const primary = join(home, '.gemini', 'antigravity-cli');
  const file = join(home, '.config/omp-agy/profiles.json');
  let config;
  try {
    config = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    // An existing pool must not silently start using the operator's native
    // login if the configuration is temporarily missing.
    if (err.code === 'ENOENT' && !existsSync(join(home, '.local/share/omp-agy/profiles')))
      return [{ name: 'main', primary: true, state: primary }];
    throw new Error('Перевірте ' + file);
  }
  const entries = Object.entries(config.accounts ?? {});
  const seen = new Set();
  if (!entries.length || (config.primary != null && !Object.hasOwn(config.accounts, config.primary)))
    throw new Error('Перевірте accounts та primary у ' + file);
  if (
    config.allowedModels !== undefined &&
    (!Array.isArray(config.allowedModels) ||
      !config.allowedModels.length ||
      !config.allowedModels.every((m) => typeof m === 'string' && /^[a-z0-9-]+$/.test(m)))
  )
    throw new Error('Перевірте allowedModels у ' + file);
  const reserve = config.primaryReserve ?? 0.1;
  if (!Number.isFinite(reserve) || reserve < 0 || reserve > 1)
    throw new Error('primaryReserve має бути між 0 і 1.');
  return entries.map(([name, value]) => {
    if (
      !/^[a-z][a-z0-9_-]{0,31}$/.test(name) ||
      name === 'auto' ||
      typeof value !== 'string' ||
      !/^[^@\s]+@[^@\s]+$/.test(value) ||
      seen.has(value.toLowerCase())
    )
      throw new Error('Перевірте назви й унікальні адреси у ' + file);
    const email = value.toLowerCase();
    seen.add(email);
    const isPrimary = name === config.primary;
    return {
      name,
      email,
      primary: isPrimary,
      allowedModels: config.allowedModels,
      planLabel: typeof config.planLabel === 'string' ? config.planLabel : undefined,
      reserve: isPrimary ? reserve : 0,
      state: isPrimary ? primary : join(home, '.local/share/omp-agy/profiles', name),
    };
  });
}

export function cliEnv(home = homedir()) {
  return {
    HOME: home,
    USER: process.env.USER || '',
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    GIT_OPTIONAL_LOCKS: '0',
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    ...(process.env.SSH_TTY ? { SSH_TTY: process.env.SSH_TTY } : {}),
  };
}

// Use exactly the same mount for login, status, quota, models and actual work.
export function profileMounts(state, binary, home = homedir()) {
  const args = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--new-session',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind',
    '/etc',
    '/etc',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/sbin',
    '/sbin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run',
  ];
  if (existsSync('/run/systemd/resolve'))
    args.push('--ro-bind', '/run/systemd/resolve', '/run/systemd/resolve');
  return [
    ...args,
    '--dir',
    home,
    '--bind',
    state,
    join(home, '.gemini/antigravity-cli'),
    '--ro-bind',
    binary,
    binary,
  ];
}

async function command(account, args) {
  const binary = join(homedir(), '.local/bin/agy');
  if (!account.primary && (await realpath(account.state)) !== account.state)
    throw new Error('Очікується окремий каталог профілю.');
  return [...profileMounts(account.state, binary), '--chdir', '/tmp', '--', binary, ...args];
}

async function query(account, args, signal) {
  const cmd = await command(account, args);
  const { stdout, stderr } = await exec('/usr/bin/bwrap', cmd, {
    env: cliEnv(),
    timeout: 15000,
    signal,
    maxBuffer: 1024 * 1024,
  });
  return args[0] === 'login' ? stdout + '\n' + stderr : stdout;
}

export async function identity(account, signal) {
  if (!existsSync(account.state)) return { error: 'потрібен вхід' };
  try {
    const result = await query(account, ['login', '--status'], signal);
    const email = /Signed in as\s+([^\s]+@[^\s]+)/i.exec(result)?.[1].toLowerCase();
    if (!email || (account.email && account.email !== email))
      return { error: 'адреса не збігається з профілем', mismatch: true };
    return { email };
  } catch (err) {
    signal?.throwIfAborted();
    return {
      error: /not signed in/i.test(err.stderr + err.stdout) ? 'потрібен вхід' : 'помилка перевірки входу',
    };
  }
}

export function loginFailure(status, needsVerification, account) {
  if (needsVerification) {
    return (
      'Google вимагає додаткову перевірку Antigravity для ' +
      account.email +
      '. Відкрийте посилання з помилки вище, пройдіть перевірку саме для цієї адреси й повторіть ' +
      '~/.local/bin/agy-accounts login ' +
      account.name +
      '. Не пересилайте посилання чи код.'
    );
  }
  return 'agy login завершився з кодом ' + status + '. Див. помилку CLI вище для ' + account.email + '.';
}

// Interactive OAuth runs in the user's own terminal, never in a model tool.
export async function login(account) {
  if (account.primary) throw new Error('Для основного профілю користуйтеся звичайним agy.');
  await mkdir(account.state, { mode: 0o700, recursive: true });
  const prior = await identity(account);
  if (prior.email) return prior.email;
  if (!process.stdin.isTTY) throw new Error('Відкрийте термінал через ssh -t silent.');
  if (prior.mismatch) {
    const backup = account.state + '.mismatch-' + Date.now();
    await rename(account.state, backup);
    console.log('Попередній вхід з іншою адресою збережено окремо у ' + backup);
    await mkdir(account.state, { mode: 0o700 });
  }
  const args = await command(account, ['login', '--no-browser']);
  let needsVerification = false;
  const status = await new Promise((resolve, reject) => {
    // Send the verification URL directly to the terminal. Never store login output.
    const child = spawn('/usr/bin/bwrap', args, { env: cliEnv(), stdio: ['inherit', 'inherit', 'pipe'] });
    child.stderr.on('data', (chunk) => {
      if (/account verification is required|verify your account to continue/i.test(chunk.toString()))
        needsVerification = true;
      process.stderr.write(chunk);
    });
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (status !== 0) throw new Error(loginFailure(status, needsVerification, account));
  const verified = await identity(account);
  if (!verified.email) {
    if (verified.mismatch) {
      throw new Error('Вибрано іншу адресу. Повторіть agy-accounts login ' + account.name);
    }
    throw new Error(verified.error);
  }
  return verified.email;
}

export function parseUsage(json) {
  const data = JSON.parse(json).command?.data;
  const groups = {};
  for (const group of data?.groups ?? []) {
    for (const b of group.buckets ?? []) {
      const key = /^(gemini|3p)-(weekly|5h)$/.exec(b.id);
      if (!key || b.disabled || !Number.isFinite(b.remaining_fraction)) continue;
      (groups[key[1]] ??= {})[key[2]] = Math.min(1, Math.max(0, b.remaining_fraction));
    }
  }
  const plan = data?.plan_name ?? data?.plan ?? data?.tier;
  return { groups, plan: typeof plan === 'string' ? plan : undefined };
}

export async function inspectAccount(account, signal) {
  const auth = await identity(account, signal);
  if (auth.error) return { ...account, ...auth };
  const [list, quota] = await Promise.all([
    query(account, ['models'], signal).catch(() => null),
    query(account, ['usage', '--json'], signal).catch(() => null),
  ]);
  signal?.throwIfAborted();
  const models = list
    ?.split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0])
    .filter(Boolean);
  let usage;
  try {
    if (quota) usage = parseUsage(quota);
  } catch {
    /* unknown quota is not 100% */
  }
  return { ...account, ...auth, models, ...usage };
}

export function summary(row) {
  const prefix = '@' + row.name + (row.primary ? ' (основний)' : '') + ' · ' + (row.email ?? '');
  if (row.error) return prefix + ' · ' + row.error;
  const fraction = (x) => (Number.isFinite(x) ? +(x * 100).toFixed(1) + '%' : '?');
  const quota = row.groups?.gemini;
  const helium = row.models
    ?.filter((m) => m.startsWith('gemini-helium-'))
    .map((m) => m.slice('gemini-helium-'.length));
  return [
    prefix,
    row.plan || (row.planLabel ? row.planLabel + ' (налаштування)' : 'тариф не вказаний CLI'),
    'Helium ' + (helium ? helium.join('/') || 'відсутній' : '?'),
    'Gemini · залишок 5 год ' + fraction(quota?.['5h']) + ' · тиждень ' + fraction(quota?.weekly),
  ].join(' · ');
}

export function remaining(row, model) {
  const q = row.groups?.[model.startsWith('gemini-') ? 'gemini' : '3p'];
  const values = [q?.['5h'], q?.weekly].filter(Number.isFinite);
  return values.length ? Math.min(...values) : undefined;
}

// Reserve a slot outside the sandbox. Concurrent OMP sessions contend on the same
// exclusive file. Use both profiles before stacking tasks on one of them.
export async function reserveSlot(rows, model, home = homedir()) {
  const dir = join(home, '.local/state/omp-agy/active');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const sorted = [...rows].sort((a, b) => remaining(b, model) - remaining(a, model));
  for (let slot = 0; slot < 1024; slot++) {
    for (const row of sorted) {
      const path = join(dir, row.name + '-' + slot);
      try {
        await writeFile(path, String(process.pid), { flag: 'wx', mode: 0o600 });
        return {
          account: row,
          release: () => unlink(path).catch(() => {}),
        };
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        // A task is capped at 15 minutes. Reclaim crashed hosts' stale slots.
        const info = await stat(path).catch(() => null);
        if (info && Date.now() - info.mtimeMs > 20 * 60_000) await unlink(path).catch(() => {});
      }
    }
  }
  throw new Error('Не вдалося зарезервувати профіль AGY.');
}

export async function selectAccount(model, requested, signal, options = {}) {
  const configured = options.accounts ?? (await profiles(options.home));
  const accounts = configured.filter((a) => !a.allowedModels || a.allowedModels.includes(model));
  if (!accounts.length) throw new Error('Модель ' + model + ' не дозволена для профілів AGY.');
  const inspect = options.inspect ?? inspectAccount;
  const reserve = (rows) => reserveSlot(rows, model, options.home);
  if (accounts.length === 1 && !accounts[0].email && !requested)
    return { account: accounts[0], release: async () => {} };
  if (requested) {
    const account = accounts.find((a) => a.name === requested);
    if (!account) throw new Error('Невідомий профіль AGY. Див. /agy accounts.');
    const row = await inspect(account, signal);
    if (row.error) throw new Error('@' + requested + ' · ' + row.error);
    if (row.models && !row.models.includes(model))
      throw new Error('@' + requested + ' · модель ' + model + ' недоступна.');
    return reserve([row]);
  }
  for (const primary of [false, true]) {
    const rows = await Promise.all(
      accounts.filter((a) => a.primary === primary).map((a) => inspect(a, signal)),
    );
    signal?.throwIfAborted();
    const eligible = rows.filter((row) => {
      if (row.error || !row.models?.includes(model)) return false;
      const left = remaining(row, model);
      return left > 0 && (!primary || left >= (row.reserve ?? 0.1));
    });
    if (eligible.length) return reserve(eligible);
  }
  const main = accounts.find((account) => account.primary);
  if (!main) throw new Error('Немає доступного профілю для ' + model + '. Див. /agy accounts.');
  throw new Error(
    'Немає доступного профілю для ' +
      model +
      '. Див. /agy accounts. Резерв ' +
      (main.reserve ?? 0.1) * 100 +
      '% не діє при явному виборі @' +
      main.name +
      '.',
  );
}
