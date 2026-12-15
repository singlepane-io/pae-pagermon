//
// spool.js - durable spool for pages that the PagerMon server did not take
//
// A page that fails to POST goes to <dir>/<identifier>.jsonl, one JSON form per line.
// A drain sends the spool oldest first, with no retry cap, and keeps the form as it was
// (the server stores `datetime` as the row timestamp). <dir>/<identifier>.offset holds the
// byte offset of the first line not yet delivered. A crash between a POST and the offset
// write sends that one page again; the server's duplicate filter drops it.
//
// While the spool holds pages, new pages go to the end of it, so the server gets every page
// oldest first: its duplicate filter needs that order.
//
// Log lines here must not start with a date: log readers take such a line for a decoded page.
//
var fs = require('fs');
var path = require('path');

// post(form) returns a promise. It resolves on a 2xx answer and rejects with an error
// that has `statusCode` on an HTTP error answer.
exports.createSpool = function (opts) {
  var file = path.join(opts.dir, opts.identifier + '.jsonl');
  var offsetFile = path.join(opts.dir, opts.identifier + '.offset');
  var retryMs = opts.retryMs || 30000;
  var log = opts.log || console.log;
  var draining = false;
  var timer = null;

  fs.mkdirSync(opts.dir, { recursive: true });

  function size() {
    try { return fs.statSync(file).size; } catch (e) { return 0; }
  }

  function readOffset() {
    try { return parseInt(fs.readFileSync(offsetFile, 'utf8'), 10) || 0; } catch (e) { return 0; }
  }

  function writeSynced(target, data, flag) {
    var fd = fs.openSync(target, flag);
    try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  function writeOffset(n) {
    writeSynced(offsetFile + '.tmp', String(n), 'w');
    fs.renameSync(offsetFile + '.tmp', offsetFile);
  }

  function pending() {
    return size() > readOffset();
  }

  // A power cut can leave a line without its newline. Cut it off, or the next line joins it.
  (function repair() {
    var n = size();
    if (readOffset() > n) {
      // The spool was removed or cut by hand: an offset past its end would hide new pages.
      fs.unlinkSync(offsetFile);
      log('Spool: removed an offset past the end of ' + file);
    }
    if (n === 0) return;
    var data = fs.readFileSync(file);
    var end = data.lastIndexOf(0x0a) + 1;
    if (end < n) {
      fs.truncateSync(file, end);
      log('Spool: removed a cut line of ' + (n - end) + ' bytes from ' + file);
    }
  })();

  // A page the server will never take: 400 (empty message).
  function rejected(err) {
    return err && err.statusCode === 400;
  }

  function append(form) {
    writeSynced(file, JSON.stringify(form) + '\n', 'a');
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(function () { timer = null; drain(); }, retryMs);
    // The pages are on disk, so the retry must not keep the process alive. When the radio
    // input ends, reader.js must exit, so that systemd restarts the whole pipeline.
    timer.unref();
  }

  function drain() {
    if (draining) return Promise.resolve();
    draining = true;
    var sent = 0;
    var offset = readOffset();
    var data = Buffer.alloc(0);   // the spool as last read; appends only add to its end
    function done(stop) {
      offset = stop + 1;
      writeOffset(offset);
      return next();
    }
    function next() {
      var stop = data.indexOf(0x0a, offset);
      if (stop < 0) {
        try { data = fs.readFileSync(file); } catch (e) { data = Buffer.alloc(0); }   // removed by hand
        stop = data.indexOf(0x0a, offset);
      }
      if (stop < 0) {
        // Delivered all. The read, the check and the truncate run with no await between
        // them, so no page can be appended in between.
        fs.writeFileSync(file, '');
        try { fs.unlinkSync(offsetFile); } catch (e) { /* none yet */ }
        if (sent > 0) log('Spool: delivered ' + sent + ' pages, spool is empty');
        return Promise.resolve(true);
      }
      var form;
      try {
        form = JSON.parse(data.slice(offset, stop).toString('utf8'));
      } catch (e) {
        log('Spool: skipped a line that is not JSON at byte ' + offset);
        return done(stop);
      }
      return opts.post(form).then(function () {
        sent++;
        return done(stop);
      }, function (err) {
        if (rejected(err)) {
          log('Ignored 400 Bad Request');
          return done(stop);
        }
        log('Spool: delivery failed, ' + (size() - offset) + ' bytes pending, retry in ' + retryMs + ' ms. ' + err);
        return false;
      });
    }
    return next().then(function (empty) {
      draining = false;
      if (!empty) schedule();
    }, function (err) {
      draining = false;
      log('Spool: drain error. ' + err);
      schedule();
    });
  }

  // Send one page now, or spool it when the server does not take it.
  function send(form) {
    if (draining || pending()) {
      append(form);
      return drain();
    }
    return opts.post(form).then(function () {}, function (err) {
      if (rejected(err)) { log('Ignored 400 Bad Request'); return; }
      log('Message failed to deliver, spooled. ' + err);
      append(form);
      schedule();
    });
  }

  if (pending()) drain();

  return { send: send, drain: drain, file: file, pending: pending };
};
