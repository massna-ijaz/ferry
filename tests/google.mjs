// Runs Ferry.gs the way Apps Script does, with its limits, and answers like a deployed web app.
// Usage: node google.mjs Ferry.gs http://address-of-the-fake-drive [Shared.gs]
// With Shared.gs it runs as whoever is signed in (a cookie says who), and only after they have given their permission.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

const [file, drive, shared] = process.argv.slice(2);
const folder = mkdtempSync(join(tmpdir(), 'ferry-'));
const LIMIT = 50 * 1024 * 1024;
const people = new Map();
const person = (name) => people.get(name) ?? people.set(name, { name, store: new Map(), triggers: [], allowed: false, partly: false }).get(name);
let me = person('the-owner');
let busy = 0;
let calls = 0;
let meanwhile = null; // what the user asks for while the next part is on its way

const signed = (buffer) => Array.from(new Int8Array(buffer.buffer, buffer.byteOffset, buffer.length));
const blobOf = (buffer) => ({ buffer, getBytes: () => signed(buffer) });

function fetch(url, options = {}) {
  calls++;
  const { method = 'get', headers = {}, contentType, payload, followRedirects = true, muteHttpExceptions = false } = options;
  if (payload && method === 'put' && meanwhile) [meanwhile, context.answer] = [null, context.doPost({ postData: { contents: meanwhile, type: 'application/json' } })];
  if (!['get', 'delete', 'patch', 'post', 'put'].includes(method)) throw new Error(`Attribute provided with invalid value: method`);
  if (followRedirects || !muteHttpExceptions) throw new Error('the tests expect Ferry to look at every answer itself');
  if (url.length > 2048) throw new Error('Limit Exceeded: URLFetch URL Length.');
  for (const [name, value] of Object.entries(headers)) {
    if (/^(content-length|host)$/i.test(name)) throw new Error(`Attribute provided with invalid value: Header:${name}`);
    if (typeof value !== 'string') throw new Error(`Attribute provided with invalid value: Header:${name}`);
  }
  const head = join(folder, 'head');
  const body = join(folder, 'body');
  const sent = join(folder, 'sent');
  const args = ['-sS', '--noproxy', '*', '--connect-to', '::127.0.0.1:', '-X', method.toUpperCase(), '-D', head, '-o', body, '--max-time', '60', '-H', 'Expect:'];
  for (const [name, value] of Object.entries(headers)) args.push('-H', `${name}: ${value}`);
  const bytes = payload === undefined ? Buffer.alloc(0) : typeof payload === 'string' ? Buffer.from(payload) : payload.buffer;
  if (bytes.length > LIMIT) throw new Error('Limit Exceeded: URLFetch POST Size.');
  if (method !== 'get' && method !== 'delete') {
    writeFileSync(sent, bytes);
    args.push('-H', `Content-Type: ${contentType}`, '--data-binary', `@${sent}`);
  }
  writeFileSync(body, '');
  const target = url.replace('https://www.googleapis.com', drive);
  const run = spawnSync('curl', [...args, target], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`Address unavailable: ${url}`);
  const lines = readFileSync(head, 'latin1').trim().split('\r\n');
  const code = Number(lines.shift().split(' ')[1]);
  const all = {};
  for (const line of lines) {
    const at = line.indexOf(':');
    const name = line.slice(0, at);
    const value = Buffer.from(line.slice(at + 1).trim(), 'latin1').toString('utf8');
    all[name] = name in all ? [].concat(all[name], value) : value;
  }
  if (all['X-Emulate-Throw']) throw new Error(all['X-Emulate-Throw'].replace('URL', url));
  const answer = readFileSync(body);
  if (answer.length > LIMIT) throw new Error('Limit Exceeded: URLFetch Response Size.');
  return {
    getResponseCode: () => code,
    getAllHeaders: () => all,
    getContentText: () => answer.toString('utf8'),
    getBlob: () => blobOf(answer),
  };
}

const properties = {
  getProperty: (key) => me.store.get(key) ?? null,
  setProperty(key, value) {
    if (Buffer.byteLength(value) > 9 * 1024) throw new Error('Argument too large: value');
    me.store.set(key, String(value));
  },
  deleteProperty: (key) => me.store.delete(key),
  deleteAllProperties: () => me.store.clear(),
  getProperties: () => Object.fromEntries(me.store),
};
const only = (right, what) => () => { if (right) return what; throw new Error('this would mix up the users'); };
const lock = { tryLock: () => !(busy > 0 && busy--), releaseLock() {} };

const context = vm.createContext({
  UrlFetchApp: { fetch },
  PropertiesService: { getScriptProperties: only(!shared, properties), getUserProperties: only(shared, properties) },
  LockService: { getScriptLock: only(!shared, lock), getUserLock: only(shared, lock) },
  HtmlService: { createHtmlOutput: (html) => ({ setTitle: (title) => `<title>${title}</title>${html}` }) },
  ScriptApp: {
    AuthMode: { FULL: 'FULL' },
    AuthorizationStatus: { REQUIRED: 'REQUIRED', NOT_REQUIRED: 'NOT_REQUIRED' },
    getAuthorizationInfo: () => ({ getAuthorizationStatus: () => (me.partly ? 'REQUIRED' : 'NOT_REQUIRED') }),
    requireAllScopes: () => { if (me.partly) throw new Error('Google asks again'); },
    invalidateAuth: () => { me.allowed = false; },
    getOAuthToken: () => `token-of-${me.name}`,
    getProjectTriggers: () => [...me.triggers],
    deleteTrigger: (trigger) => { me.triggers = me.triggers.filter((one) => one !== trigger); },
    newTrigger: (name) => ({ timeBased: () => ({ everyMinutes: (minutes) => ({ create: () => {
      if (![1, 5, 10, 15, 30].includes(minutes)) throw new Error('The value you passed to everyMinutes was invalid.');
      me.triggers.push({ getHandlerFunction: () => name });
    } }) }) }),
  },
  ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text) => ({ setMimeType: () => text }) },
  Utilities: {
    DigestAlgorithm: { SHA_256: 'sha256' },
    computeDigest: (kind, text) => signed(createHash(kind).update(text).digest()),
    base64Decode: (text) => signed(Buffer.from(text, 'base64')),
    getUuid: randomUUID,
    newBlob: (bytes) => blobOf(Buffer.from(Int8Array.from(bytes).buffer)),
  },
});
for (const one of [file, shared].filter(Boolean)) vm.runInContext(readFileSync(one, 'utf8'), context, { filename: one });
context.later = 0;
vm.runInContext('{ const now = Date.now; Date.now = () => now() + later * 60000; }', context);

const answers = new Map();
const page = (response, html) => response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>${html}`);
const PERMISSION = '<title>Authorization needed</title><form method="post" action="/allow"><button name="all" value="yes">Allow</button><button name="all" value="no">Allow a part</button></form>';

// What Google does before it runs a script as somebody. Returns true if it answers instead of the script.
function asks(request, response, text) {
  const name = /google=([\w-]+)/.exec(request.headers.cookie)?.[1];
  if (request.url === '/signin' && text) response.writeHead(302, { 'Set-Cookie': `google=${text.split('=')[1]}; SameSite=Strict; HttpOnly; Path=/`, Location: '/exec' }).end();
  else if (request.url === '/signin') page(response, '<title>Sign in</title><form method="post"><input name="who"><button>Next</button></form>');
  else if (request.url === '/exec' && request.method === 'OPTIONS') response.writeHead(405).end();
  else if (request.url === '/exec' && !name) response.writeHead(302, { Location: request.method === 'GET' ? '/signin' : `http://accounts.example:${server.address().port}/signin` }).end();
  else if (request.url === '/allow') Object.assign(person(name), { allowed: true, partly: text === 'all=no' }), response.writeHead(302, { Location: '/exec' }).end();
  else if (request.url !== '/exec' || person(name).allowed) return (me = person(name ?? 'the-owner')) && false;
  else page(response, PERMISSION);
  return true;
}

const server = createServer(async (request, response) => {
  const parts = [];
  for await (const part of request) parts.push(part);
  const text = Buffer.concat(parts).toString('utf8');
  if (shared && asks(request, response, text)) return;
  if (request.url === '/exec' && request.method === 'GET') {
    let html = PERMISSION;
    try { html = context.doGet(); } catch { /* requireAllScopes ends the script, and Google asks again */ }
    page(response, html);
  } else if (request.url === '/exec') {
    // Google sends the answer of a web app from a second address.
    const id = randomUUID();
    answers.set(id, context.doPost({ postData: { contents: text, type: request.headers['content-type'] } }));
    response.writeHead(302, { Location: `/echo?${id}` }).end();
  } else if (request.url.startsWith('/echo?')) {
    response.end(answers.get(request.url.slice(6)));
  } else if (request.url === '/busy') {
    busy = Number(text);
    response.end();
  } else if (request.url === '/meanwhile') {
    meanwhile = text;
    response.end();
  } else if (request.url === '/minute') {
    // A minute goes by, and Google starts what the triggers ask for.
    for (me of people.values()) for (const trigger of [...me.triggers]) context[trigger.getHandlerFunction()]();
    response.end(String([...people.values()].reduce((sum, { triggers }) => sum + triggers.length, 0)));
  } else if (request.url === '/later') {
    context.later += Number(text);
    response.end();
  } else if (request.url === '/store') {
    response.end(JSON.stringify({ calls, store: Object.fromEntries(me.store), people: Object.fromEntries([...people].map(([name, one]) => [name, [...one.store.keys()]])) }));
  } else if (request.url === '/forget') {
    person(text).allowed = false;
    response.end();
  } else if (request.url === '/login') {
    response.end('<html>Sign in</html>');
  } else {
    response.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
