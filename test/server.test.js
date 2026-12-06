const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { loadConfig } = require('../tools/config');
const { createServer, start, shutdown } = require('../tools/server');

function request(server, pathname) {
  return new Promise((resolve, reject) => {
    http.get({
      host: '127.0.0.1',
      port: server.address().port,
      path: pathname,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({
        status: response.statusCode,
        contentType: response.headers['content-type'],
        body,
      }));
    }).on('error', reject);
  });
}

async function withServer(config, callback) {
  const server = createServer(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await callback(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('loadConfig applies defaults and environment values', () => {
  assert.deepEqual(loadConfig(), {
    port: 3000,
    siteDir: 'out',
    appEnv: 'development',
  });
  assert.deepEqual(loadConfig({
    PORT: '8080',
    SITE_DIR: '/srv/site',
    APP_ENV: 'production',
  }), {
    port: 8080,
    siteDir: '/srv/site',
    appEnv: 'production',
  });
  assert.equal(loadConfig({ PORT: '0' }).port, 0);
});

test('loadConfig rejects invalid ports', () => {
  for (const port of ['not-a-port', '1.5', '-1', '65536']) {
    assert.throws(() => loadConfig({ PORT: port }), /PORT must be a whole number/);
  }
});

test('server responds to health checks and serves HTML pages', async (t) => {
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
  t.after(() => fs.rmSync(siteDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(siteDir, 'index.html'), '<h1>Home</h1>');
  fs.writeFileSync(path.join(siteDir, 'readme.txt'), 'not a page');

  await withServer({ siteDir, appEnv: 'test' }, async (server) => {
    const health = await request(server, '/health');
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), {
      status: 'ok',
      version: require('../package.json').version,
      env: 'test',
    });

    const index = await request(server, '/');
    assert.equal(index.status, 200);
    assert.match(index.body, /href="\/index\.html"/);
    assert.doesNotMatch(index.body, /readme\.txt/);

    const page = await request(server, '/index.html');
    assert.equal(page.status, 200);
    assert.match(page.contentType, /text\/html/);
    assert.equal(page.body, '<h1>Home</h1>');

    const missing = await request(server, '/missing.html');
    assert.equal(missing.status, 404);
    assert.equal(missing.body, 'not found\n');

    const nonHtml = await request(server, '/readme.txt');
    assert.equal(nonHtml.status, 404);
  });
});

test('server returns an empty page when the site directory is unavailable', async (t) => {
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'missing-site-'));
  fs.rmSync(siteDir, { recursive: true });
  t.after(() => fs.rmSync(siteDir, { recursive: true, force: true }));
  await withServer({ siteDir }, async (server) => {
    const response = await request(server, '/');
    assert.equal(response.status, 200);
    assert.equal(response.body, '');
  });
});

test('start binds an ephemeral port and shutdown closes the server', async () => {
  const server = start({ port: 0, appEnv: 'test' });
  await once(server, 'listening');
  assert.ok(server.address().port > 0);
  const closed = once(server, 'close');
  shutdown(server, 'test');
  await closed;
});
