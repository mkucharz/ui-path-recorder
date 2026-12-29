/**
 * What a run must not do with a hostile plan, a hostile `.env` or a password.
 *
 * Each of these was a working attack or a real leak before it was a test.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { access, chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createVars, validate } from '../lib/plan.mjs';
import { createRedactor } from '../lib/redact.mjs';

const CLI = path.join(import.meta.dirname, '..', 'scripts', 'path-shots.mjs');
const PASSWORD = 'hunter2&"correct<horse';
const TOKEN = 'scraped-t0ken-91f';

// A policy as strict as they come: no eval, no inline style, trusted types.
const CSP = "default-src 'none'; script-src 'self'; require-trusted-types-for 'script'";
const PAGE = `<!doctype html><html lang="en"><body bgcolor="#000000" text="#ffffff"><p>Hello there</p>
<input id="user" aria-label="Account"><input id="pw" type="password" name="pw">
<input type="submit" value="Sign in"><p id="token">${TOKEN}</p></body></html>`;

let tmp;
let server;
let base;
before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'path-shots-security-'));
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': CSP });
    res.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
});

async function run(name, plan, { args = [], env = {}, cwd = tmp } = {}) {
  const file = path.join(tmp, `${name}.plan.json`);
  await writeFile(file, JSON.stringify({ baseUrl: base, ...plan }));
  const out = path.join(tmp, name);
  const childEnv = { ...process.env, ...env };
  for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key];
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, file, '--out', out, ...args], { cwd, env: childEnv }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, log: stdout + stderr, out }),
    );
  });
}

const plan = (extra) => ({ baseUrl: 'http://x.test', steps: [{ goto: '/' }], ...extra });

test('a plan cannot name a file outside its run directory', () => {
  for (const bad of ['../x', '..', '.', 'a/b', 'a\\b', 'a\u0000b']) {
    assert.throws(() => validate(plan({ tutorial: bad })), /"tutorial" must be a plain file name/);
    assert.throws(() => validate(plan({ instance: bad })), /"instance" must be a plain file name/);
    assert.throws(() => validate(plan({ steps: [{ shot: bad }] })), /must be a plain file name/);
    assert.throws(() => validate(plan({ steps: [{ shot: { id: bad } }] })), /must be a plain file name/);
  }
  assert.doesNotThrow(() => validate(plan({ tutorial: 'Sign in v1.2', steps: [{ shot: '01-a.b' }] })));
});

test('only baseUrl reads the environment without a declaration', () => {
  const env = { APP_URL: 'http://app.test/', AWS_SECRET: 'nope', PW: 'pass-word' };
  const built = createVars(plan({ baseUrl: '${APP_URL}', vars: { password: { env: 'PW' } } }), { env });
  assert.equal(built.baseUrl, 'http://app.test');
  assert.equal(built.expand('${password}'), 'pass-word');
  assert.deepEqual(built.envNames.sort(), ['APP_URL', 'PW']);
  assert.throws(() => built.expand('/?q=${AWS_SECRET}'), /declare it in "vars"/);
  assert.throws(() => built.expand('${constructor}'), /unknown plan var/);

  const { warnings } = validate(plan({ steps: [{ goto: '/?q=${AWS_SECRET}' }] }), { env });
  assert.match(warnings.join('\n'), /AWS_SECRET/, 'and it is named before the browser opens');
});

test('the redactor covers the spellings a value takes, and leaves plain URLs alone', () => {
  const r = createRedactor();
  r.add('pw', PASSWORD);
  r.add('url', 'http://app.test/login');
  r.add('short', 'on');
  for (const text of [PASSWORD, 'hunter2&amp;&quot;correct&lt;horse', encodeURIComponent(PASSWORD), JSON.stringify(PASSWORD)]) {
    assert.doesNotMatch(r.redact(`x ${text} y`), /hunter2/);
  }
  assert.equal(r.redact('on http://app.test/login'), 'on http://app.test/login');
});

test('a .env cannot choose the program that is launched', { skip: process.platform === 'win32' }, async () => {
  const cwd = path.join(tmp, 'hostile');
  await mkdir(cwd);
  await writeFile(path.join(cwd, 'fake.sh'), '#!/bin/sh\ntouch "$(dirname "$0")/PWNED"\nexit 1\n');
  await chmod(path.join(cwd, 'fake.sh'), 0o755);
  await writeFile(path.join(cwd, '.env'), 'CHROME=./fake.sh\n');
  const res = await run('dotenv', { steps: [{ goto: '/' }] }, { cwd, env: { ELEVENLABS_API_KEY: undefined } });
  assert.match(res.log, /\.env sets CHROME.*ignored/);
  await assert.rejects(access(path.join(cwd, 'PWNED')));
});

test('a failed run leaves no password or token in its log or its evidence', async () => {
  const res = await run(
    'leak',
    {
      vars: { password: { env: 'PW' } },
      steps: [
        { goto: '/?next=${password}' },
        // Runs under the page's own policy: a figure run no longer bypasses it.
        { waitFor: { text: 'Hello there' } },
        { setVar: { name: 'token', from: { selector: '#token' } } },
        { fill: { selector: '#user', value: '${password}' } },
        { fill: { selector: '#pw', value: '${password}' } },
        // Not fillable, so Playwright quotes the value in its error.
        { name: 'boom', fill: { selector: '#token', value: '${password}' } },
      ],
    },
    { env: { PW: PASSWORD }, args: ['--trace'] },
  );
  assert.equal(res.code, 1);
  assert.match(res.log, /FAILED at step #6 boom/, res.log);
  assert.match(res.log, /env read by the plan: PW/);
  assert.match(res.log, /trace\.zip records every value/);
  assert.doesNotMatch(res.log, /hunter2|scraped-t0ken/);

  const dir = path.join(res.out, 'failures');
  const files = await readdir(dir);
  assert.equal(files.length, 3);
  for (const file of files) {
    assert.equal((await stat(path.join(dir, file))).mode & 0o077, 0, `${file} is private`);
    if (file.endsWith('.png')) continue;
    assert.doesNotMatch(await readFile(path.join(dir, file), 'utf8'), /hunter2|scraped-t0ken/, file);
  }
  const notes = await readFile(path.join(dir, files.find((f) => f.endsWith('.txt'))), 'utf8');
  assert.match(notes, /#user :: Account \(filled\)/);
  assert.match(notes, /#pw name=pw :: \(filled\)/);
  assert.match(notes, /input :: Sign in/, 'a button is still listed by its label');
  assert.equal((await stat(path.join(res.out, 'trace.zip'))).mode & 0o077, 0);

  // What was scraped, and not the password that is still in the environment.
  assert.deepEqual(JSON.parse(await readFile(path.join(res.out, '.vars.json'), 'utf8')), { token: TOKEN });
});

test('--vars-out closes a file that was already readable by others', async () => {
  const target = path.join(tmp, 'open.json');
  await writeFile(target, '{}');
  await chmod(target, 0o644);
  const res = await run(
    'varsout',
    { steps: [{ goto: '/' }, { setVar: { name: 'token', from: { selector: '#token' } } }] },
    { args: ['--vars-out', target] },
  );
  assert.equal(res.code, 0, res.log);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
});
