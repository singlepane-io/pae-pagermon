// Tests for spool.js with a fake PagerMon server. Run: cd client && node --test test/
// Node built-ins only, so no npm install is needed.
var test = require('node:test');
var assert = require('node:assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var http = require('http');
var querystring = require('querystring');
var createSpool = require('../spool.js').createSpool;

// A fake server. `mode` is 'up', 'down' (answers 503) or a function(form) -> status.
function fakeServer() {
  var s = { got: [], mode: 'up' };
  s.server = http.createServer(function (req, res) {
    var body = '';
    req.on('data', function (c) { body += c; });
    req.on('end', function () {
      var form = querystring.parse(body);
      var status = typeof s.mode === 'function' ? s.mode(form) : (s.mode === 'up' ? 200 : 503);
      if (status === 200) s.got.push(form);
      res.statusCode = status;
      res.end(status === 200 ? String(s.got.length) : 'no');
    });
  });
  return new Promise(function (resolve) {
    s.server.listen(0, '127.0.0.1', function () { s.port = s.server.address().port; resolve(s); });
  });
}

// post() like reader.js: form-encoded POST, resolve on 2xx, reject with statusCode otherwise.
function poster(s) {
  return function (form) {
    return new Promise(function (resolve, reject) {
      var body = querystring.stringify(form);
      var req = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/api/messages',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } },
        function (res) {
          res.resume();
          res.on('end', function () {
            if (res.statusCode >= 200 && res.statusCode < 300) return resolve();
            var err = new Error('StatusCodeError: ' + res.statusCode);
            err.statusCode = res.statusCode;
            reject(err);
          });
        });
      req.on('error', reject);
      req.end(body);
    });
  };
}

function page(n) {
  return { address: String(1310000 + n), message: 'page ' + n, datetime: 1797280000 + n, source: 'TEST' };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'spool-test-'));
}

function make(s, dir, logs) {
  return createSpool({ dir: dir, identifier: 'TEST', post: poster(s), retryMs: 50,
    log: function (t) { if (logs) logs.push(t); } });
}

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function until(check, ms) {
  var end = Date.now() + (ms || 5000);
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(10);
  }
}

function sent(s) {
  return s.got.map(function (f) { return f.message + '@' + f.datetime; });
}

test('server up: a page is posted at once and nothing is spooled', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  var sp = make(s, dir);
  await sp.send(page(1));
  assert.deepStrictEqual(sent(s), ['page 1@1797280001']);
  assert.strictEqual(sp.pending(), false);
  s.server.close();
});

test('server down: pages are spooled, then delivered oldest first with the original datetime', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  s.mode = 'down';
  var sp = make(s, dir);
  for (var i = 1; i <= 5; i++) await sp.send(page(i));
  assert.strictEqual(s.got.length, 0);
  assert.strictEqual(fs.readFileSync(sp.file, 'utf8').trim().split('\n').length, 5);
  s.mode = 'up';
  await until(function () { return s.got.length === 5 && !sp.pending(); });
  assert.deepStrictEqual(sent(s), [1, 2, 3, 4, 5].map(function (i) { return 'page ' + i + '@' + (1797280000 + i); }));
  assert.strictEqual(fs.statSync(sp.file).size, 0);
  assert.strictEqual(fs.existsSync(path.join(dir, 'TEST.offset')), false);
  s.server.close();
});

test('a new page while the spool holds pages goes after them', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  s.mode = 'down';
  var sp = make(s, dir);
  await sp.send(page(1));
  await sp.send(page(2));
  s.mode = 'up';
  await sp.send(page(3));   // must not overtake 1 and 2
  await until(function () { return s.got.length === 3; });
  assert.deepStrictEqual(s.got.map(function (f) { return f.message; }), ['page 1', 'page 2', 'page 3']);
  s.server.close();
});

test('no retry cap: the spool keeps its pages through many failed drains', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  var tries = 0;
  s.mode = function () { tries++; return tries < 40 ? 503 : 200; };
  var sp = make(s, dir);
  await sp.send(page(1));
  await until(function () { return s.got.length === 1; }, 10000);
  assert.ok(tries >= 40);
  s.server.close();
});

test('a restart drains the spool that the last process left', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  s.mode = 'down';
  var first = make(s, dir);
  await first.send(page(1));
  await first.send(page(2));
  // The process dies here. Its timer must not deliver, so keep the server down until it is replaced.
  s.mode = 'up';
  var second = make(s, dir);
  await until(function () { return s.got.length >= 2 && !second.pending(); });
  assert.deepStrictEqual(s.got.slice(0, 2).map(function (f) { return f.message; }), ['page 1', 'page 2']);
  s.server.close();
});

test('the offset survives a restart in the middle of a drain', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  // Write a spool of 4 pages with page 1 and 2 delivered, as a process killed mid-drain leaves it.
  var lines = [1, 2, 3, 4].map(function (i) { return JSON.stringify(page(i)) + '\n'; });
  fs.writeFileSync(path.join(dir, 'TEST.jsonl'), lines.join(''));
  fs.writeFileSync(path.join(dir, 'TEST.offset'), String(Buffer.byteLength(lines[0] + lines[1])));
  var sp = make(s, dir);
  await until(function () { return s.got.length === 2 && !sp.pending(); });
  assert.deepStrictEqual(s.got.map(function (f) { return f.message; }), ['page 3', 'page 4']);
  s.server.close();
});

test('a line cut by a power cut is removed, the whole lines are delivered', async function () {
  var s = await fakeServer(); var dir = tmpDir(); var logs = [];
  fs.writeFileSync(path.join(dir, 'TEST.jsonl'), JSON.stringify(page(1)) + '\n{"address":"131');
  var sp = make(s, dir, logs);
  await until(function () { return s.got.length === 1 && !sp.pending(); });
  assert.deepStrictEqual(s.got.map(function (f) { return f.message; }), ['page 1']);
  assert.ok(logs.some(function (t) { return /removed a cut line/.test(t); }));
  await sp.send(page(2));
  assert.deepStrictEqual(s.got.map(function (f) { return f.message; }), ['page 1', 'page 2']);
  s.server.close();
});

test('a 400 answer drops the page, with no retry, and the drain goes on', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  s.mode = 'down';
  var sp = make(s, dir);
  await sp.send(page(1));
  await sp.send(page(2));
  await sp.send(page(3));
  s.mode = function (form) { return form.message === 'page 2' ? 400 : 200; };
  await until(function () { return s.got.length === 2 && !sp.pending(); });
  assert.deepStrictEqual(s.got.map(function (f) { return f.message; }), ['page 1', 'page 3']);
  s.server.close();
});

test('a connection error spools the page like an HTTP error', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  var port = s.port;
  await new Promise(function (r) { s.server.close(r); });   // nothing listens: ECONNREFUSED
  var sp = make({ port: port }, dir);
  await sp.send(page(1));
  assert.strictEqual(sp.pending(), true);
  var s2 = await fakeServer();
  var sp2 = createSpool({ dir: dir, identifier: 'TEST', post: poster(s2), retryMs: 50, log: function () {} });
  await until(function () { return s2.got.length === 1 && !sp2.pending(); });
  s2.server.close();
});

test('a backlog of 3,000 pages drains in order', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  var N = 3000;
  var lines = [];
  for (var i = 1; i <= N; i++) lines.push(JSON.stringify(page(i)) + '\n');
  fs.writeFileSync(path.join(dir, 'TEST.jsonl'), lines.join(''));
  var sp = make(s, dir);
  await until(function () { return s.got.length === N && !sp.pending(); }, 120000);
  for (var j = 0; j < N; j++) assert.strictEqual(s.got[j].message, 'page ' + (j + 1));
  s.server.close();
});

test('a pending retry does not keep the process alive (reader.js must exit when its input ends)', async function () {
  var dir = tmpDir();
  var child = require('child_process').spawn(process.execPath, ['-e',
    "var s = require(" + JSON.stringify(path.join(__dirname, '..', 'spool.js')) + ").createSpool({dir: " +
    JSON.stringify(dir) + ", identifier: 'TEST', retryMs: 60000, log: function () {}, " +
    "post: function () { var e = new Error('down'); return Promise.reject(e); }});" +
    "s.send({address: '1310001', message: 'x', datetime: 1, source: 'TEST'});"]);
  var started = Date.now();
  var code = await new Promise(function (resolve) { child.on('exit', resolve); });
  assert.strictEqual(code, 0);
  assert.ok(Date.now() - started < 10000, 'the process waited for the retry timer');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'TEST.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('a spool file removed by hand, with its offset file left, does not stop new pages', async function () {
  var s = await fakeServer(); var dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'TEST.offset'), '500');
  var sp = make(s, dir);
  await sp.send(page(1));
  await until(function () { return s.got.length === 1 && !sp.pending(); });
  assert.strictEqual(fs.existsSync(path.join(dir, 'TEST.offset')), false);
  s.server.close();
});
