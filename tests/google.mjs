// Runs Ferry.gs the way Apps Script does, with its limits, and answers like a deployed web app.
// Usage: node google.mjs Ferry.gs http://address-of-the-fake-drive
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

const [file, drive] = process.argv.slice(2);
const folder = mkdtempSync(join(tmpdir(), 'ferry-'));
const LIMIT = 50 * 1024 * 1024;
const store = new Map();
let busy = 0;
let triggers = [];
let calls = 0;

const signed = (buffer) => Array.from(new Int8Array(buffer.buffer, buffer.byteOffset, buffer.length));
const blobOf = (buffer) => ({ buffer, getBytes: () => signed(buffer) });

function fetch(url, options = {}) {
  calls++;
  const { method = 'get', headers = {}, contentType, payload, followRedirects = true, muteHttpExceptions = false } = options;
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
  getProperty: (key) => store.get(key) ?? null,
  setProperty(key, value) {
    if (Buffer.byteLength(value) > 9 * 1024) throw new Error('Argument too large: value');
    store.set(key, String(value));
  },
  deleteProperty: (key) => store.delete(key),
  getProperties: () => Object.fromEntries(store),
};

const context = vm.createContext({
  UrlFetchApp: { fetch },
  PropertiesService: { getScriptProperties: () => properties },
  LockService: { getScriptLock: () => ({ tryLock: () => !(busy > 0 && busy--), releaseLock() {} }) },
  ScriptApp: {
    getOAuthToken: () => 'token-of-the-owner',
    getProjectTriggers: () => [...triggers],
    deleteTrigger: (trigger) => { triggers = triggers.filter((one) => one !== trigger); },
    newTrigger: (name) => ({ timeBased: () => ({ everyMinutes: (minutes) => ({ create: () => {
      if (![1, 5, 10, 15, 30].includes(minutes)) throw new Error('The value you passed to everyMinutes was invalid.');
      triggers.push({ getHandlerFunction: () => name });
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
vm.runInContext(readFileSync(file, 'utf8'), context, { filename: file });
context.later = 0;
vm.runInContext('{ const now = Date.now; Date.now = () => now() + later * 60000; }', context);

const answers = new Map();
const server = createServer(async (request, response) => {
  const parts = [];
  for await (const part of request) parts.push(part);
  const text = Buffer.concat(parts).toString('utf8');
  if (request.url === '/exec') {
    // Google sends the answer of a web app from a second address.
    const id = randomUUID();
    answers.set(id, context.doPost({ postData: { contents: text } }));
    response.writeHead(302, { Location: `/echo?${id}` }).end();
  } else if (request.url.startsWith('/echo?')) {
    response.end(answers.get(request.url.slice(6)));
  } else if (request.url === '/busy') {
    busy = Number(text);
    response.end();
  } else if (request.url === '/minute') {
    // A minute goes by, and Google starts what the triggers ask for.
    for (const trigger of [...triggers]) context[trigger.getHandlerFunction()]();
    response.end(String(triggers.length));
  } else if (request.url === '/later') {
    context.later += Number(text);
    response.end();
  } else if (request.url === '/store') {
    response.end(JSON.stringify({ calls, store: Object.fromEntries(store) }));
  } else if (request.url === '/login') {
    response.end('<html>Sign in</html>');
  } else {
    response.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
