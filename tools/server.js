#!/usr/bin/env node
// tools/server.js - serves the built pages over HTTP, the twelve-factor way:
//   III  config from the environment      VII  binds the port it is given
//   VI   keeps nothing between requests   IX   starts fast, stops cleanly
//   XI   logs are one line per event, on standard output
const http = require('http');
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./config');
const { version } = require('../package.json');
const os = require('os');
const { visitCounter } = require('./db');

function log(fields) {
    console.log(JSON.stringify({ time: new Date().toISOString(), ...fields }));
}

function sendHtml(res, body) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
}

function sendJson(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}

function createServer(config, counter) {
    return http.createServer((req, res) => {
        const started = Date.now();
        res.on('finish', () => log({
            method: req.method,
            path: req.url,
            status: res.statusCode,
            ms: Date.now() - started,
        }));

        const { pathname } = new URL(req.url, 'http://localhost');

        if (pathname === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', version, env: config.appEnv }));
            return;
        }

        if (pathname === '/visits') {
            if (!counter) return sendJson(res, 503, { error: 'no database configured' });
            // served_by is the container's hostname: which copy answered.
            counter.hit().then(
                (visits) => sendJson(res, 200, { visits, served_by: os.hostname() }),
                (err) => {
                    log({ msg: 'database error', error: err.message });
                    sendJson(res, 500, { error: 'database unavailable' });
                });
            return;
        }



        if (pathname === '/') {
            fs.readdir(config.siteDir, (err, names) => {
                const pages = (names || []).filter((n) => n.endsWith('.html'));
                const links = pages.map((p) => `<p><a href="/${p}">${p}</a></p>`);
                sendHtml(res, links.join('\n'));
            });
            return;
        }

        // basename() keeps only the file name: "/../x" cannot leave siteDir.
        const name = path.basename(pathname);
        fs.readFile(path.join(config.siteDir, name), (err, body) => {
            if (err || !name.endsWith('.html')) {
                res.writeHead(404, { 'content-type': 'text/plain' });
                res.end('not found\n');
                return;
            }
            sendHtml(res, body);
        });
    });
}

function start(config, counter) {
    const server = createServer(config, counter);
    server.listen(config.port, () => log({
        msg: 'listening',
        port: server.address().port,
        env: config.appEnv,
        startup_ms: Math.round(process.uptime() * 1000),
    }));
    return server;
}

// Stop taking new connections, let requests in flight finish, then exit.
// Stop taking new connections, let requests in flight finish, then exit.
function shutdown(server, signal, counter) {
    log({ msg: 'shutting down', signal });
    server.close(() => {
        log({ msg: 'stopped' });
        if (counter && typeof counter.end === 'function') counter.end();
    });
}

function formatDbError(err) {
    if (err && Array.isArray(err.errors)) {
        return err.errors.map((e) => e.message).join(', ');
    }
    return err && err.message ? err.message : String(err);
}

function bootstrap(env = process.env, deps = {}) {
    const load = deps.loadConfig || loadConfig;
    const createPool = deps.createPool;
    const createCounter = deps.createCounter || visitCounter;
    const startFn = deps.start || start;
    const shutdownFn = deps.shutdown || shutdown;
    const exitFn = deps.exit || process.exit;
    const errorFn = deps.error || console.error;
    const onSignal = deps.on || process.on.bind(process);

    let config;
    try {
        config = load(env);
    } catch (err) {
        errorFn(err.message);
        exitFn(1);
        return null;
    }


    let counter = null;
    if (config.dbUrl) {
        const Pool = createPool || require('pg').Pool;
        const pool = new Pool({ connectionString: config.dbUrl });
        // Without this handler, losing an idle connection crashes the process.
        // The pool opens a new connection on the next query, so only log it.
        if (typeof pool.on === 'function') {
            pool.on('error', (err) => log({
                msg: 'database connection lost', error: err.message
            }));
        }
        counter = createCounter(pool);
    }
    

    return Promise.resolve(counter ? counter.init() : null).then(
        () => {
            const server = startFn(config, counter);
            onSignal('SIGTERM', () => shutdownFn(server, 'SIGTERM', counter));
            onSignal('SIGINT', () => shutdownFn(server, 'SIGINT', counter));
            return server;
        },
        (err) => {
            errorFn(`cannot reach the database: ${formatDbError(err)}`);
            exitFn(1);
            return null;
        }
    );
}

module.exports = { createServer, start, shutdown, bootstrap, formatDbError };

if (require.main === module) {
    void bootstrap();
}
