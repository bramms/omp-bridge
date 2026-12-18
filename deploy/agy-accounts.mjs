#!/usr/bin/env node
import { inspectAccount, login, profiles, summary } from '../agy-profiles.mjs';

try {
  const [action = 'status', name] = process.argv.slice(2);
  const accounts = (await profiles()).filter((row) => !name || row.name === name);
  if (!accounts.length || !['login', 'status'].includes(action))
    throw new Error('agy-accounts status [профіль] | agy-accounts login [профіль]');
  if (action === 'login') {
    for (const account of accounts.filter((row) => !row.primary)) {
      console.log('\nВиберіть ' + account.email + ' у браузері. Код вставляйте лише в термінал.');
      try {
        console.log('✓ ' + (await login(account)));
      } catch (err) {
        console.error('@' + account.name + ' · ' + err.message);
        process.exitCode = 1;
      }
    }
  }
  for (const row of await Promise.all(accounts.map((a) => inspectAccount(a)))) console.log(summary(row));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
