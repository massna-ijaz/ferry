// Drives a real Chrome with the extension, against the same stand-ins as the other tests.
// Usage: node extension.mjs CHROME EXTENSION ORIGIN-OF-THE-SITE [everywhere], then one step as JSON on each line of stdin. test_extension.py does that.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [chrome, source, origin, everywhere] = process.argv.slice(2); // Chrome holds back a zip file from an origin without https
const folder = mkdtempSync(join(tmpdir(), 'ferry-chrome-')), extension = join(folder, 'extension'), downloads = join(folder, 'downloads');
cpSync(source, extension, { recursive: true });
const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json')));
manifest.host_permissions.push('http://127.0.0.1/*'); // the stand-ins
manifest.permissions.push(...manifest.optional_permissions); // nobody is there to press Allow
if (everywhere) manifest.host_permissions.push(...manifest.optional_host_permissions);
writeFileSync(join(extension, 'manifest.json'), JSON.stringify(manifest));
const rival = join(folder, 'rival'); // another download manager
mkdirSync(rival);
writeFileSync(join(rival, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Free Download Manager', version: '1', permissions: ['downloads'] }));
const profile = join(folder, 'profile');
const id = [...createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');
mkdirSync(join(profile, 'Default'), { recursive: true });
writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false }, profile: { default_content_setting_values: { automatic_downloads: 1 } } }));

const browser = spawn(chrome, [
  '--headless=new', '--no-sandbox', '--no-proxy-server', '--disable-component-update', '--disable-background-networking', `--unsafely-treat-insecure-origin-as-secure=${origin}`, '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen', '--remote-debugging-pipe', '--window-size=1300,900',
  `--user-data-dir=${profile}`, `--disable-extensions-except=${extension},${rival}`, `--load-extension=${extension},${rival}`, '--host-resolver-rules=MAP *.example 127.0.0.1', 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
process.on('exit', () => browser.kill());

// ---- The protocol of the developer tools, over a pipe
let number = 0, rest = '';
const complaints = []; // what Chrome shows behind the button “Errors” of an extension
const open = new Map(), targets = new Map();
browser.stdio[4].setEncoding('utf8').on('data', (text) => {
  const lines = (rest + text).split('\0');
  rest = lines.pop();
  for (const line of lines) {
    const message = JSON.parse(line);
    if (message.id) {
      const { good, bad } = open.get(message.id);
      open.delete(message.id);
      if (message.error) bad(new Error(message.error.message)); else good(message.result);
    } else if (message.method === 'Log.entryAdded' || message.method === 'Runtime.exceptionThrown') {
      const text = message.params.entry?.text ?? message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text;
      if (!/Failed to load resource|blocked by CORS policy/.test(text)) complaints.push(text); // so it looks when somebody is signed out of Google
    } else if (message.method === 'Runtime.consoleAPICalled') {
      if (message.params.type === 'error') complaints.push(message.params.args.map((one) => one.value ?? one.description).join(' '));
    } else if (message.method === 'Target.targetInfoChanged' || message.method === 'Target.targetCreated') {
      targets.set(message.params.targetInfo.targetId, message.params.targetInfo);
    } else if (message.method === 'Target.targetDestroyed') {
      targets.delete(message.params.targetId);
    }
  }
});
const call = (method, params = {}, sessionId) => new Promise((good, bad) => {
  open.set(++number, { good, bad });
  browser.stdio[3].write(`${JSON.stringify({ id: number, method, params, sessionId })}\0`);
});
const sleep = (time) => new Promise((done) => { setTimeout(done, time); });
async function until(what, name, time = 30000) {
  for (const end = Date.now() + time; Date.now() < end; await sleep(80)) {
    const value = await what();
    if (value) return value;
  }
  throw new Error(`waited in vain for ${name}`);
}

const sessions = new Map();
// Finds a page or worker by a part of its address and runs code in it.
async function run(part, code, time) {
  if (part === 'background.js') part = `${id}/background.js`; // Chrome has some of its own with the same name
  const { targetId } = await until(() => [...targets.values()].find(({ url, type }) => url.includes(part) && ['page', 'service_worker', 'background_page'].includes(type)), part, time);
  if (!sessions.has(targetId)) {
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    sessions.set(targetId, sessionId);
    if (part.includes(id) || !/^https?:/.test(part)) await Promise.all(['Log.enable', 'Runtime.enable'].map((method) => call(method, {}, sessionId)));
  }
  const { result, exceptionDetails } = await call('Runtime.evaluate', { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true, userGesture: true }, sessions.get(targetId));
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}
const steps = {
  open: ({ url }) => call('Target.createTarget', { url }).then(() => null),
  run: ({ part, code }) => run(part, code),
  // Waits until code gives something that counts as true.
  wait: ({ part, code, time }) => until(() => run(part, code, time).catch((error) => { if (/closed|destroyed|vain|navigated|not found|properties of null/i.test(error.message)) return false; throw error; }), `${part}: ${code}`, time),
  there: ({ part }) => until(() => [...targets.values()].some(({ url }) => url.includes(part)), part),
  gone: ({ part }) => until(() => ![...targets.values()].some(({ url }) => url.includes(part)), `the end of ${part}`),
  picture: async ({ part, file, width, height, dark }) => {
    await run(part, 'return 1');
    const session = sessions.get([...targets.values()].find(({ url }) => url.includes(part)).targetId);
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }, session);
    if (width) await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1.5, mobile: false }, session);
    await sleep(150);
    writeFileSync(file, Buffer.from((await call('Page.captureScreenshot', { format: 'png' }, session)).data, 'base64'));
  },
  files: () => { try { return readdirSync(downloads); } catch { return []; } },
  downloads: () => downloads,
  complaints: () => complaints,
};
await call('Target.setDiscoverTargets', { discover: true });
await until(() => run('background.js', "return typeof chrome === 'object' && !!chrome.storage", 90000), 'the background script', 90000); // Windows at GitHub sometimes needs more than 15 seconds to start Chrome
console.log('ready');
for await (const line of createInterface({ input: process.stdin })) {
  const { step, ...more } = JSON.parse(line);
  try {
    console.log(JSON.stringify({ value: (await steps[step](more)) ?? null }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
  }
}
process.exit();
