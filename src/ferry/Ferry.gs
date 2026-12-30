// Ferry by Massna Ijaz: moves files from links to Google Drive or OneDrive, on Google's servers.
// It runs in your own Google account and answers only to the key of your computer.
// It may use only the files that it created itself (the scope drive.file), so it cannot see the rest of your Drive.

var SHARED = SHARED || false;  // true in the script behind the Chrome extension, which has Shared.gs beside this file
var VERSION = 1;
var STEPS = { google: 256 * 1024, onedrive: 320 * 1024 };  // Every part but the last has to be a multiple of this.
var LARGEST = 48 * 1024 * 1024;  // Apps Script stops at 50 MB for one request, headers included.
var TICK = 240;  // Seconds that a run in the background works. Google stops every run after 6 minutes.
var TRIES = 30;  // Runs in the background without a new byte before Ferry gives up.
var QUICK = 15000;  // Milliseconds. After a part that took less, the next one is twice as large, up to the largest.
var WEEK = 7 * 24 * 3600 * 1000;  // After a week Drive forgets an unfinished upload.
var API = 'https://www.googleapis.com/';

function doPost(e) {
  var answer;
  try {
    var ask = JSON.parse(e.postData.contents);
    unlock_(ask, e.postData.type);
    var actions = { hello: hello_, start: start_, work: work_, list: list_, cancel: cancel_ };
    if (SHARED) actions.leave = leave_;
    if (!actions.hasOwnProperty(ask.action)) throw stop_('script', 'the script does not know the action ' + ask.action);
    answer = actions[ask.action](ask);
  } catch (error) {
    answer = { error: String(error.message || error), kind: error.kind || 'script' };
  }
  return ContentService.createTextOutput(JSON.stringify(answer)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  if (SHARED) return page_();
  return ContentService.createTextOutput('This is a Ferry script. Give its address to the command: ferry setup');
}

function hello_(ask) {
  if (ask.next) store_().setProperty('key', hash_(ask.next));
  if (SHARED) allowed_();
  return { version: VERSION, account: drive_('get', 'drive/v3/about?fields=user').user.emailAddress };
}

// The first "ferry setup" tells the script its key, and from then on no other key works. The script keeps only a hash.
// The shared script needs no key, because Google runs it as whoever is signed in. Other sites could use that login too,
// but a browser lets them send only plain text and forms.
function unlock_(ask, type) {
  if (SHARED && !/^application\/json/.test(type)) throw stop_('script', 'only the extension may use this script');
  if (SHARED) return;
  var store = store_();
  var known = store.getProperty('key');
  if (!known && ask.action === 'hello' && ask.key) store.setProperty('key', hash_(ask.key));
  else if (!known || hash_(ask.key) !== known) throw stop_('key', 'the script has another key');
}

// Begins a transfer. The same link again goes on with an unfinished one, or gives back a file that is already there.
// For OneDrive the computer opens the upload and sends only its address, so this script never gets a Microsoft login.
function start_(ask) {
  var to = ask.to || 'google';
  var folder = ['Ferry'].concat(String(ask.folder || '').split('/').filter(function (part) { return !/^\s*\.{0,2}\s*$/.test(part); })).join('/');
  var same = jobs_().filter(function (job) {
    if (Date.now() - job.started > WEEK) forget_(job);
    else return job.url === ask.url && job.to === to && job.folder === folder && (!ask.name || ask.name === job.name);
  });
  var job = same.filter(function (job) { return !job.file && !job.gone; })[0];
  if (!job) {
    var source = open_(ask.url, ask.headers);
    var name = ask.name || source.name;
    var there = same.filter(function (job) {
      return job.file && !job.error && job.name === name && job.size === source.size && job.edition === source.edition
        && (to !== 'google' || alive_(job.file));
    })[0];
    if (there) {
      want_(there, ask);
      return finish_(there, { id: there.file });
    }
    check_(source, name);
    if (ask.type && source.type.split(';')[0].trim().toLowerCase() !== ask.type.toLowerCase()) {
      throw stop_('source', 'the site gives this file only to your browser');
    }
    if (to !== 'google' && !ask.session) return { opens: { name: name, folder: folder, size: source.size } };
    job = {
      id: Utilities.getUuid().slice(0, 8), url: ask.url, to: to, name: name, folder: folder, size: source.size, at: 0,
      edition: source.edition, sha256: source.sha256, md5: source.md5, started: Date.now(),
      session: to === 'google' ? begin_(source, name, folder) : ask.session,
    };
    same.forEach(function (job) { if (job.gone) forget_(job); });
  }
  want_(job, ask);
  ['error', 'failures', 'part'].forEach(function (name) { delete job[name]; });
  if (ask.background) {
    job.background = true;
    watch_();
  }
  save_(job, true);
  return view_(job);
}

function check_(source, name) {
  if (!source.size) throw stop_('source', 'the file is empty');
  if (!source.parts && source.size > LARGEST) {
    throw stop_('source', 'the site does not send files in parts, and without that Ferry can only move files of up to 48 MB');
  }
  if (/^text\/html/i.test(source.type) && !/\.html?$/i.test(name)) {
    throw stop_('source', 'the link opens a web page and not a file. Use the link of the download button');
  }
}

// Opens an upload in Google Drive and returns its address.
function begin_(source, name, folder) {
  var room = drive_('get', 'drive/v3/about?fields=storageQuota').storageQuota;
  if (room.limit && Number(room.limit) - Number(room.usage) < source.size) {
    throw stop_('drive', 'the file has ' + source.size + ' bytes, and your Drive has only ' + Math.max(0, room.limit - room.usage) + ' left');
  }
  var begun = request_(API + 'upload/drive/v3/files?uploadType=resumable', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Upload-Content-Length': String(source.size) },
    payload: JSON.stringify({ name: name, parents: [folder_(folder)] }),
  });
  if (begun.code !== 200 || !begun.headers.location) throw refused_(begun);
  return begun.headers.location;
}

function want_(job, ask) {
  if (ask.sha256) job.sha256 = ask.sha256.trim().toLowerCase();
  if (ask.md5) job.md5 = ask.md5.trim().toLowerCase();
}

// Moves parts for some seconds, for a computer that waits.
function work_(ask) {
  var lock = lock_();
  if (!lock.tryLock(1000)) {
    var view = view_(load_(ask.id));
    view.busy = true;
    return view;
  }
  try {
    var job = load_(ask.id);
    var file = move_(job, ask.headers, ask.part, ask.seconds);
    return file ? finish_(job, file) : view_(job);
  } finally {
    lock.releaseLock();
  }
}

// Moves parts while no computer waits. A trigger starts it every minute as long as there is something to do.
function ferryTick() {
  awake_();
  var lock = lock_();
  if (!lock.tryLock(1000)) return;  // The last run is still at work.
  try {
    var began = Date.now();
    var jobs = jobs_().filter(waits_).reverse();
    for (var i = 0; i < jobs.length; i++) {
      var left = TICK - (Date.now() - began) / 1000;
      if (left < 30) return;
      var job = jobs[i];
      try {
        var file = move_(job, null, LARGEST, left);
        if (file) finish_(job, file);
      } catch (error) {
        if (!known_(job)) continue;  // Somebody cancelled it in the meantime.
        var full = error.kind === 'quota' || error.kind === 'bandwidth';  // Google allows no more for now, for any file.
        if (!full) job.failures = (job.failures || 0) + 1;
        if (!full && (error.kind !== 'retry' || job.failures > TRIES)) {
          job.error = String(error.message || error);
          delete job.waiting;
        } else {
          job.waiting = error.message;
        }
        save_(job);
        if (full) return;
      }
    }
    if (!jobs_().some(waits_)) unwatch_();
  } finally {
    lock.releaseLock();
  }
}

function waits_(job) {
  return job.background && !job.error && (!job.file || job.checked === 'pending');
}

function watched_() {
  return ScriptApp.getProjectTriggers().filter(function (trigger) { return trigger.getHandlerFunction() === 'ferryTick'; });
}

function watch_() {
  if (watched_().length) return;
  ScriptApp.newTrigger('ferryTick').timeBased().everyMinutes(1).create();
  awake_();
}

function unwatch_() {
  watched_().forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
}

function awake_() {
  store_().setProperty('awake', String(Date.now()));
}

// Once the time that Google allows in the background is used up, the trigger does nothing until the next day.
function asleep_(job) {
  if (!waits_(job)) return '';
  var minutes = Math.floor((Date.now() - store_().getProperty('awake')) / 60000);
  return minutes < 10 ? '' : 'Google has not started the script for ' + minutes + ' minutes. A free account may work in the background for 90 minutes a day';
}

function list_() {
  return { transfers: jobs_().map(view_) };
}

function cancel_(ask) {
  var job = load_(ask.id);
  if (!job.file) request_(job.session, { method: 'delete' });
  forget_(job);
  return view_(job);
}

// Moves parts until the time is up and returns the file once the drive has all of it.
// The drive says how far the file has come, so nothing is lost when a run dies.
function move_(job, headers, largest, seconds) {
  if (job.file) return { id: job.file };
  var began = Date.now();
  var longest = 0;
  var source = null;
  var step = STEPS[job.to];
  var state = put_(job, null);
  while (!state.file) {
    job.at = state.at;
    save_(job);
    if (Date.now() - began + longest > seconds * 1000) return null;
    var since = Date.now();
    if (!source) {
      source = open_(job.url, headers);
      if (source.size !== job.size || source.edition !== job.edition) throw changed_();
    }
    var part = Math.max(step, Math.floor(Math.min(LARGEST, largest, job.part || LARGEST) / step) * step);
    var last = source.parts ? Math.min(job.at + part, job.size) - 1 : job.size - 1;
    try {
      var blob = source.parts ? read_(job, source, job.at, last)
        : job.at ? Utilities.newBlob(source.blob.getBytes().slice(job.at)) : source.blob;
      state = put_(job, blob, job.at, last);
      if (!state.file && state.at <= job.at) throw stop_('retry', 'the drive did not take the last part');
    } catch (error) {
      if (error.kind === 'retry') {  // A smaller part may still get through.
        job.part = part / 2;
        save_(job);
      }
      throw error;
    }
    var took = Date.now() - since;
    if (job.part && took < QUICK) job.part = part * 2;
    delete job.failures;
    delete job.waiting;
    longest = Math.max(longest, took);
  }
  return state.file;
}

// Compares the file in the drive with what the site or the user said about it.
function finish_(job, file) {
  if (job.to === 'google') file = drive_('get', 'drive/v3/files/' + file.id + '?fields=id,name,size,webViewLink,md5Checksum,sha256Checksum');
  else if (job.file) file = { id: job.file, name: job.name, size: job.size, webUrl: job.link };
  job.file = file.id;
  job.at = job.size;
  job.checked = 'size';
  job.link = file.webViewLink || file.webUrl;
  var wrong = Number(file.size) === job.size ? '' : 'the file in the drive has ' + file.size + ' bytes and not ' + job.size;
  [['md5', file.md5Checksum], ['sha256', file.sha256Checksum]].forEach(function (pair) {
    if (!job[pair[0]] || wrong || job.to !== 'google') return;  // OneDrive has no checksum that a site gives too.
    if (!pair[1]) job.checked = 'pending';  // Drive has not worked it out yet.
    else if (pair[1] === job[pair[0]]) job.checked = pair[0];
    else wrong = 'the ' + pair[0].toUpperCase() + ' of the file in the drive is ' + pair[1] + ' and not ' + job[pair[0]];
  });
  job.ended = job.ended || Date.now();
  ['session', 'part', 'waiting', 'failures'].forEach(function (name) { delete job[name]; });
  if (wrong) job.error = wrong + ': ' + job.link;
  save_(job);
  if (wrong) throw stop_('checksum', job.error);
  var view = view_(job);
  view.file = { id: file.id, name: file.name, sha256: file.sha256Checksum || null, md5: file.md5Checksum || null };
  return view;
}

// ---- The site that has the file

// Follows the redirects itself, so that a password for one site is never sent to another.
function open_(url, headers) {
  var found = {};
  headers = headers || {};
  for (var hop = 0; hop < 10; hop++) {
    if (!/^https?:\/\//i.test(url)) throw stop_('source', 'Ferry needs a link that starts with http:// or https://');
    var response = get_(url, headers, 'bytes=0-0');
    // Hugging Face tells the SHA-256 of a large file here, Google Cloud Storage the MD5 below.
    var linked = /^"?([0-9a-f]{64})"?$/.exec(response.headers['x-linked-etag'] || '');
    if (linked) found.sha256 = linked[1];
    if (response.code >= 300 && response.code < 400 && response.headers.location) {
      var next = absolute_(response.headers.location, url);
      if (origin_(next) !== origin_(url)) headers = {};
      found.first = found.first || url;
      url = next;
      continue;
    }
    if (response.code !== 200 && response.code !== 206) throw missing_(response.code);
    var range = /^bytes 0-0\/(\d+)$/.exec(response.headers['content-range'] || '');
    var md5 = /(?:^|[ ,])md5=([\w+\/]+=*)/.exec(response.headers['x-goog-hash'] || '');
    found.url = url;
    found.headers = headers;
    found.type = response.headers['content-type'] || '';
    found.edition = edition_(response);
    found.name = name_(response.headers['content-disposition'], found.first || url, url);
    if (md5) found.md5 = hex_(Utilities.base64Decode(md5[1]));
    if (response.code === 206 && range && !packed_(response)) {
      found.parts = true;
      found.size = Number(range[1]);
    } else if (response.code === 200) {
      found.blob = response.blob();
      // A packed answer has the length of the packed file, and some sites send no length at all.
      found.size = packed_(response) || !response.headers['content-length']
        ? found.blob.getBytes().length : Number(response.headers['content-length']);
    } else {
      throw stop_('source', 'the site does not say how large the file is');
    }
    return found;
  }
  throw stop_('source', 'the link leads from one address to the next without an end');
}

function read_(job, source, first, last) {
  var response = get_(source.url, source.headers, 'bytes=' + first + '-' + last);
  if (response.code !== 206) throw response.code === 200 ? stop_('retry', 'the site sent the whole file and not a part') : missing_(response.code);
  if (response.headers['content-range'] !== 'bytes ' + first + '-' + last + '/' + job.size || edition_(response) !== job.edition) {
    throw changed_();
  }
  return response.blob();
}

function get_(url, headers, range) {
  var all = { Range: range, 'Accept-Encoding': 'identity' };
  for (var name in headers) all[name] = headers[name];
  return request_(url, { method: 'get', headers: all });
}

function changed_() {
  return stop_('source', 'the file on the site is not the same as when the transfer began. Cancel it and send the link again');
}

function missing_(code) {
  if (code === 429 || code >= 500) return stop_('retry', 'the site answers with the error ' + code);
  if (code === 401 || code === 403) return stop_('source', 'the site refuses the link (error ' + code + '). It may need a login, or the link is too old');
  return stop_('source', 'the site has no file at this link (error ' + code + ')');
}

function edition_(response) {
  return response.headers.etag || response.headers['last-modified'] || '';
}

function packed_(response) {
  return !/^(identity)?$/i.test(response.headers['content-encoding'] || '');
}

function name_(disposition, first, last) {
  var star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition || '');
  var plain = /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(disposition || '');
  var tail = function (url) { return url.split(/[?#]/)[0].replace(/^https?:\/\/[^\/]+/i, '').split('/').pop(); };
  var name = star ? star[1] : plain ? plain[1] || plain[2] : tail(first) || tail(last) || 'download';
  try {
    if (star || !plain) name = decodeURIComponent(name);
  } catch (error) { /* a stray % is part of the name */ }
  return name.replace(/[\/\\\x00-\x1f]/g, '_');
}

function origin_(url) {
  return /^https?:\/\/[^\/?#]+/i.exec(url)[0].toLowerCase();
}

function absolute_(link, base) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(link)) return link;
  if (link.indexOf('//') === 0) return base.split('//')[0] + link;
  if (link[0] === '/') return origin_(base) + link;
  var path = base.split(/[?#]/)[0];
  return (path === origin_(base) ? path + '/' : path.slice(0, path.lastIndexOf('/') + 1)) + link;
}

// ---- The drives

// Sends one part, or asks without one how far the file has come. Google answers 308 with a header, OneDrive 202 or 200 with text.
function put_(job, blob, first, last) {
  var options = {
    method: 'put',
    contentType: 'application/octet-stream',
    headers: { 'Content-Range': 'bytes ' + (blob ? first + '-' + last : '*') + '/' + job.size },
  };
  if (blob) options.payload = blob;
  else if (job.to === 'onedrive') options = { method: 'get' };
  var response = request_(job.session, options);
  if (response.code === 308) {
    var range = /-(\d+)$/.exec(response.headers.range || '');
    return { at: range ? Number(range[1]) + 1 : 0 };
  }
  if (response.code === 200 || response.code === 201 || response.code === 202) {
    var answer = JSON.parse(response.text());
    return answer.id ? { file: answer } : { at: parseInt(answer.nextExpectedRanges[0], 10) };
  }
  if (response.code === 416) throw stop_('retry', 'the drive has this part already');
  var error = response.code === 404 || response.code === 410 ? stop_('drive', 'the drive has forgotten this upload') : refused_(response);
  if (error.kind === 'drive') {  // Google and Microsoft ask for a new upload after such an error.
    error.message += '. Send the link again to begin from the start';
    job.gone = true;
    save_(job);
  }
  throw error;
}

// The id of a folder such as Ferry/models. The script made it, so the scope drive.file is enough to use it.
function folder_(path) {
  var store = store_();
  var id = store.getProperty('folder:' + path);
  if (id && alive_(id)) return id;
  var cut = path.lastIndexOf('/');
  var folder = { name: path.slice(cut + 1), mimeType: 'application/vnd.google-apps.folder' };
  if (cut > 0) folder.parents = [folder_(path.slice(0, cut))];
  id = drive_('post', 'drive/v3/files?fields=id', folder).id;
  store.setProperty('folder:' + path, id);
  return id;
}

function alive_(id) {
  var response = request_(API + 'drive/v3/files/' + id + '?fields=trashed', { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
  if (response.code === 404) return false;
  if (response.code !== 200) throw refused_(response);
  return !JSON.parse(response.text()).trashed;
}

function drive_(method, path, body) {
  var options = { method: method, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } };
  if (body) {
    options.contentType = 'application/json; charset=UTF-8';
    options.payload = JSON.stringify(body);
  }
  var response = request_(API + path, options);
  if (response.code !== 200) throw refused_(response);
  return JSON.parse(response.text());
}

function refused_(response) {
  var text = response.text();
  var message = text.slice(0, 200);
  try {
    message = JSON.parse(text).error.message;
  } catch (error) { /* not JSON, so show it as it is */ }
  var again = response.code === 429 || response.code >= 500 || (response.code === 403 && /rate ?limit/i.test(text));
  return stop_(again ? 'retry' : 'drive', 'the drive says: ' + message + ' (error ' + response.code + ')');
}

// ---- Tools

// The shared script keeps apart what it knows about each user.
function store_() {
  return SHARED ? PropertiesService.getUserProperties() : PropertiesService.getScriptProperties();
}

function lock_() {
  return SHARED ? LockService.getUserLock() : LockService.getScriptLock();
}

function request_(url, options) {
  options.muteHttpExceptions = true;
  options.followRedirects = false;
  var response;
  try {
    response = UrlFetchApp.fetch(url, options);
  } catch (error) {
    var message = String(error.message || error);
    if (/bandwidth/i.test(message)) throw stop_('bandwidth', 'Google allows no more speed right now');
    throw stop_(/for one day/i.test(message) ? 'quota' : 'retry', 'Google says: ' + message.split(url).join('the link'));
  }
  var headers = {};
  var raw = response.getAllHeaders();
  for (var name in raw) headers[name.toLowerCase()] = [].concat(raw[name]).join(', ');
  return {
    code: response.getResponseCode(),
    headers: headers,
    text: function () { return response.getContentText(); },
    blob: function () { return response.getBlob(); },
  };
}

function stop_(kind, message) {
  var error = new Error(message);
  error.kind = kind;
  return error;
}

function hash_(text) {
  return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text)));
}

function hex_(bytes) {
  return bytes.map(function (byte) { return ('0' + (byte & 255).toString(16)).slice(-2); }).join('');
}

function jobs_() {
  var all = store_().getProperties();
  return Object.keys(all)
    .filter(function (key) { return key.indexOf('job:') === 0; })
    .map(function (key) { return JSON.parse(all[key]); })
    .sort(function (a, b) { return b.started - a.started; });
}

function load_(id) {
  var text = store_().getProperty('job:' + id);
  if (!text) throw stop_('unknown', 'there is no transfer ' + id);
  return JSON.parse(text);
}

function known_(job) {
  return !!store_().getProperty('job:' + job.id);
}

// A transfer that somebody cancels while a run is at work must not come back.
function save_(job, fresh) {
  if (!fresh && !known_(job)) throw stop_('unknown', 'somebody cancelled this transfer');
  store_().setProperty('job:' + job.id, JSON.stringify(job));
}

function forget_(job) {
  store_().deleteProperty('job:' + job.id);
}

function view_(job) {
  return {
    id: job.id, url: job.url, to: job.to, name: job.name, folder: job.folder, size: job.size, sent: job.at, done: !!job.file,
    checked: job.checked || null, link: job.link || null, started: job.started, seconds: Math.round(((job.ended || Date.now()) - job.started) / 1000),
    background: !!job.background, waiting: asleep_(job) || job.waiting || null, error: job.error || null,
  };
}
