/**
 * How `goto` settles: it recovers from a page that is not ready yet, and costs
 * nothing when the page is.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CLI = path.join(import.meta.dirname, '..', 'scripts', 'path-shots.mjs');
const html = (body) => `<!doctype html><html lang="en"><body style="background:#000;color:#fff">${body}</body></html>`;

let tmp;
let server;
let base;
const hits = {};
before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'path-shots-nav-'));
  server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    hits[pathname] = (hits[pathname] ?? 0) + 1;
    res.setHeader('content-type', 'text/html');
    // The first visit has text on screen at once, and is sent to the login page
    // only when its slow session check answers.
    if (pathname === '/me') return setTimeout(() => res.end('no'), 800);
    if (pathname === '/app' && hits[pathname] === 1) {
      return res.end(html(`Loading<script>fetch('/me').then(() => location.replace('/login'))</script>`));
    }
    res.end(html(pathname === '/login' ? 'Sign in' : 'Dashboard'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
});

async function run(name, steps) {
  const file = path.join(tmp, `${name}.plan.json`);
  await writeFile(file, JSON.stringify({ baseUrl: base, steps }));
  const out = path.join(tmp, name);
  const res = await new Promise((resolve) => {
    execFile(process.execPath, [CLI, file, '--out', out, '--humanize', '--speed', '50'], { cwd: tmp }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, log: stdout + stderr }),
    );
  });
  return { ...res, timeline: JSON.parse(await readFile(path.join(out, '.timeline.json'), 'utf8')) };
}

test('a plan that opens the login page loads it once, without waiting out the boot time', async () => {
  const res = await run('login', [{ goto: '/login' }, { expect: 'Sign in' }]);
  assert.equal(res.code, 0, res.log);
  assert.doesNotMatch(res.log, /retry/);
  assert.equal(hits['/login'], 1);
  const [step] = res.timeline.steps;
  assert.ok(step.endMs - step.startMs < 3_000, `the goto took ${step.endMs - step.startMs}ms`);
});

test('a page that bounces to auth after its session check is retried', async () => {
  const res = await run('bounce', [{ goto: '/app' }, { expect: 'Dashboard' }]);
  assert.equal(res.code, 0, res.log);
  assert.match(res.log, /goto bounced to auth .* retry 1\/4/);
  assert.equal(hits['/app'], 2);
});
