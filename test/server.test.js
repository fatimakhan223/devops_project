// test/server.test.js — starts the real server and talks HTTP to it.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('events');
const { start, shutdown, bootstrap } = require('../tools/server');
const { execFileSync } = require('child_process');



let server, base;

before(async () => {
    const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
    fs.writeFileSync(path.join(siteDir, 'hello.html'), '<h1>Hello</h1>');
    // port 0: the operating system picks any free port
    server = start({ port: 0, siteDir, appEnv: 'test' });
    await once(server, 'listening');
    base = `http://localhost:${server.address().port}`;
});

after(async () => {
    shutdown(server, 'test');
    await once(server, 'close');
});

test('/health reports ok and the environment', async () => {
    const res = await fetch(`${base}/health`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.status, 'ok');
    assert.strictEqual(body.env, 'test');
});

test('a built page is served as HTML', async () => {
    const res = await fetch(`${base}/hello.html`);
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(await res.text(), /<h1>Hello<\/h1>/);
});

test('the home page links to every page', async () => {
    const res = await fetch(`${base}/`);
    assert.match(await res.text(), /<a href="\/hello.html">/);
});

test('a missing page is a 404', async () => {
    const res = await fetch(`${base}/nope.html`);
    assert.strictEqual(res.status, 404);
});

test('only .html files are served', async () => {
    const res = await fetch(`${base}/package.json`);
    assert.strictEqual(res.status, 404);
});

test('/visits without a database is a 503', async () => {
    const res = await fetch(`${base}/visits`);
    assert.strictEqual(res.status, 503);
});

test('/visits returns the count from the counter', async () => {
    const counter = { hit: async () => 5 };
    const s = start({ port: 0, siteDir: os.tmpdir(), appEnv: 'test' }, counter);
    await once(s, 'listening');
    const res = await fetch(`http://localhost:${s.address().port}/visits`);
    const body = await res.json();
    assert.strictEqual(body.visits, 5);
    assert.strictEqual(body.served_by, os.hostname());
    shutdown(s, 'test');
    await once(s, 'close');
});

test('a database error is a 500, not a crash', async () => {
    const counter = { hit: async () => { throw new Error('gone'); } };
    const s = start({ port: 0, siteDir: os.tmpdir(), appEnv: 'test' }, counter);
    await once(s, 'listening');
    const res = await fetch(`http://localhost:${s.address().port}/visits`);
    assert.strictEqual(res.status, 500);
    shutdown(s, 'test');
    await once(s, 'close');
});


test('/visits returns JSON error body on 503 and 500', async () => {
    const res503 = await fetch(`${base}/visits`);
    assert.strictEqual(res503.status, 503);
    const body503 = await res503.json();
    assert.ok(body503.error);

    const counter = {
        hit: async () => {
            throw new Error('gone');
        },
    };
    const s = start({ port: 0, siteDir: os.tmpdir(), appEnv: 'test' }, counter);
    await once(s, 'listening');
    const res500 = await fetch(`http://localhost:${s.address().port}/visits`);
    assert.strictEqual(res500.status, 500);
    const body500 = await res500.json();
    assert.ok(body500.error);
    shutdown(s, 'test');
    await once(s, 'close');
});


test('shutdown calls counter.end when provided', async () => {
    let ended = 0;
    const s = start({ port: 0, siteDir: os.tmpdir(), appEnv: 'test' });
    await once(s, 'listening');
    shutdown(s, 'SIGTERM', {
        end: () => {
            ended += 1;
        },
    });
    await once(s, 'close');
    assert.strictEqual(ended, 1);
});

test('bootstrap exits on invalid config', () => {
    const errors = [];
    const exits = [];
    bootstrap(
        { PORT: 'not-a-number' },
        {
            error: (m) => errors.push(m),
            exit: (code) => exits.push(code),
        }
    );
    assert.deepStrictEqual(exits, [1]);
    assert.match(errors[0], /PORT/);
});

test('bootstrap starts server without dbUrl', async () => {
    const signals = [];
    const server = await bootstrap(
        { PORT: '0', SITE_DIR: os.tmpdir(), APP_ENV: 'test' },
        {
            on: (sig) => signals.push(sig),
        }
    );
    assert.ok(server);
    assert.deepStrictEqual(signals, ['SIGTERM', 'SIGINT']);
    server.close();
    await once(server, 'close');
});

test('bootstrap fails fast when db init rejects with AggregateError-like errors', async () => {
    const errors = [];
    const exits = [];
    class FakePool {
        constructor() { }
    }
    await bootstrap(
        { PORT: '3000', SITE_DIR: os.tmpdir(), APP_ENV: 'test', DB_URL: 'postgres://x' },
        {
            createPool: FakePool,
            createCounter: () => ({
                init: async () => {
                    const err = new Error('connect failed');
                    err.errors = [{ message: 'ECONNREFUSED' }];
                    throw err;
                },
            }),
            error: (m) => errors.push(m),
            exit: (code) => exits.push(code),
        }
    );
    assert.deepStrictEqual(exits, [1]);
    assert.match(errors[0], /cannot reach the database: ECONNREFUSED/);
});

test('CLI entrypoint exits with 1 on invalid PORT', () => {
    assert.throws(
        () =>
            execFileSync(process.execPath, ['tools/server.js'], {
                env: { ...process.env, PORT: 'not-a-number' },
                stdio: 'pipe',
            }),
        (err) => err.status === 1
    );
});

