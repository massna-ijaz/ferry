// A page that nobody sees. It fetches files, large ones in several parts at once, with a worker for each file. Then the browser saves the file,
// or Ferry hands it over to Google Drive or OneDrive.
// localStorage says how far each one is, so that the list can show it, and so that it goes on after Chrome was closed.
import { NAMES } from './ferry.js';

const workers = new Map(), links = new Map();
const files = () => navigator.storage.getDirectory();
const read = (id) => JSON.parse(localStorage.getItem(`part:${id}`));
const keep = (job) => localStorage.setItem(`part:${job.id}`, JSON.stringify(job));

// Resolves with what the worker says after the first answer of the site.
function run(job) {
  return new Promise((answer) => {
    const worker = new Worker('worker.js', { type: 'module' });
    workers.set(job.id, worker);
    worker.onmessage = ({ data }) => {
      if (workers.get(data.id) !== worker) return; // it was stopped in the meantime
      keep(data);
      if (data.state !== 'running') halt(data.id);
      if (data.state === 'complete') (data.to ? send : save)(data).catch(({ message }) => keep({ ...data, state: 'stopped', error: message }));
      answer(data);
    };
    keep({ ...job, state: 'running', error: null });
    worker.postMessage(read(job.id));
  });
}

function halt(id) {
  workers.get(id)?.terminate();
  workers.delete(id);
}

async function join({ id, parts }) {
  const folder = await (await files()).getDirectoryHandle(id);
  const all = await Promise.all(parts.toSorted((a, b) => a.from - b.from).map(async ({ from, end }) => (await (await folder.getFileHandle(String(from))).getFile()).slice(0, end - from)));
  return new Blob(all, { type: 'application/octet-stream' });
}

// Chrome puts the file into the folder for downloads, and the background script says when that is done.
async function save(job) {
  const file = await join(job), url = URL.createObjectURL(file);
  links.set(url, job.id);
  if (file.size !== job.size) return actions.saved({ url, error: 'a part is missing' });
  const { error } = await chrome.runtime.sendMessage({ do: 'save', url, name: job.name });
  if (error) await actions.saved({ url, error });
}

const PIECE = 16 * 320 * 1024; // OneDrive takes only multiples of 320 KB, and Google Drive only those of 256 KB

// Hands the file over to the drive piece by piece. The drive says what it has, so this goes on there after a break.
async function send(job) {
  const { id, name, size, type, to } = job, stop = new AbortController(), file = await join(job);
  const put = (range, body) => fetch(job.session, { method: 'PUT', headers: { 'Content-Range': `bytes ${range}/${size}` }, body, credentials: 'omit', signal: stop.signal });
  const look = () => (to === 'google' ? put('*') : fetch(job.session, { credentials: 'omit', signal: stop.signal }));
  const next = (answer, said) => (to === 'google' ? Number(/\d+$/.exec(answer.headers.get('Range'))?.[0] ?? -1) + 1 : Number.parseInt(said.nextExpectedRanges?.[0] ?? job.up, 10));
  const note = (more) => keep(Object.assign(job, more));
  workers.set(id, { terminate: () => stop.abort() });
  note({ state: 'sending', up: job.up ?? 0 });
  for (let failed = 0, sure = false; ;) {
    const before = job.up;
    let answer, said;
    try {
      if (!job.session) {
        const { value, error, kind } = await chrome.runtime.sendMessage({ do: 'session', to, name, size, type });
        if (kind && kind !== 'retry') return give(error);
        if (error) throw new Error(error);
        note({ session: value, up: 0 });
        sure = true;
      }
      const end = Math.min(job.up + PIECE, size);
      answer = sure ? await put(`${job.up}-${end - 1}`, file.slice(job.up, end)) : await look();
      said = await answer.json().catch(() => ({}));
    } catch {
      if (stop.signal.aborted) return;
    }
    if (stop.signal.aborted) return;
    const asked = !sure;
    sure = !!answer?.ok || answer?.status === 308; // with 308, Google says: go on
    if (said?.id) return arrive(said);
    if (sure) note({ up: next(answer, said) });
    if (sure && (asked || job.up > before)) {
      failed = 0;
    } else if ([404, 410].includes(answer?.status)) { // the address that the drive gave has ended
      note({ session: null });
      if ((failed += 1) > 3) return give(`${NAMES[to]} does not take the file`);
    } else if (answer?.status === 507 || said?.error?.errors?.[0]?.reason === 'storageQuotaExceeded') {
      return give(`your ${NAMES[to]} is full`);
    } else if (!navigator.onLine) {
      await new Promise((done) => { addEventListener('online', done, { once: true }); });
    } else if ((failed += 1) > 6) {
      return give(answer ? `${NAMES[to]} answers with the error ${answer.status}` : `there is no connection to ${NAMES[to]}`);
    } else {
      await new Promise((done) => { setTimeout(done, 500 * 2 ** failed); });
    }
  }

  function give(error) {
    workers.delete(id);
    note({ state: 'stopped', error });
    chrome.runtime.sendMessage({ do: 'arrived', to, name, error });
  }

  async function arrive({ webUrl, webViewLink, size: there }) {
    if (Number(there) !== size) return give(`${NAMES[to]} has ${there} bytes of ${size}`);
    const link = webUrl ?? webViewLink;
    await forget(id, { id, name, size, to, time: job.time, state: 'sent', link });
    chrome.runtime.sendMessage({ do: 'arrived', to, name, link });
  }
}

// Deletes the parts. What is in a drive now stays in the list, the newest 20.
let ending = 0; // how many files are being deleted
async function forget(id, sent) {
  ending += 1;
  halt(id);
  const { session } = (!sent && read(id)) || {};
  if (session) fetch(session, { method: 'DELETE', credentials: 'omit' }).catch(() => {}); // the drive forgets what it has of the file
  if (sent) keep(sent);
  else localStorage.removeItem(`part:${id}`);
  for (const old of all().filter(({ state }) => state === 'sent').sort((a, b) => b.time - a.time).slice(20)) localStorage.removeItem(`part:${old.id}`);
  for (let tries = 0; tries < 20; tries += 1) {
    try {
      await (await files()).removeEntry(id, { recursive: true });
      break;
    } catch (error) {
      if (error.name === 'NotFoundError') break;
      await new Promise((done) => { setTimeout(done, 200); }); // a worker that was stopped holds its files for a moment
    }
  }
  ending -= 1;
  rest();
}

const all = () => Object.entries(localStorage).filter(([key]) => key.startsWith('part:')).map(([, job]) => JSON.parse(job));
const jobs = () => all().filter(({ state }) => state !== 'sent');

// Closes this page once there is nothing left to do.
function rest() {
  setTimeout(() => {
    if (!ending && !jobs().length) close();
  }, 1000);
}

const actions = {
  look: rest,
  // Gives the id of the new job, or the reason why there is none.
  async begin({ folder, ...file }) {
    // With the permission “unlimitedStorage”, the browser says how much space there is on its drive, which is nearly always C:.
    // The parts and then the joined file need it at the same time, unless the folder for downloads is on another drive or the file leaves this computer.
    const { quota, usage } = await navigator.storage.estimate(), copies = file.to || /^[^c]:/i.test(folder) ? 1 : 2;
    if (quota - usage < jobs().reduce((sum, { size, got }) => sum + copies * size - got, copies * file.size)) return { why: 'the drive of the browser has too little space left for the parts' };
    const id = crypto.randomUUID();
    const clock = new Promise((done) => { setTimeout(done, 8000, { error: 'the site did not answer in time' }); }); // Chrome waits 15 seconds for an answer
    const { state, error } = await Promise.race([run({ id, ...file, time: Date.now(), got: 0 }), clock]);
    if (state === 'running' || state === 'complete') return { id };
    await forget(id);
    return { why: error };
  },
  pause({ id }) {
    halt(id);
    keep({ ...read(id), state: 'paused' });
  },
  resume: ({ id }) => run(read(id)),
  cancel: ({ id }) => forget(id),
  async saved({ url, error }) {
    const id = links.get(url);
    if (!id) return;
    links.delete(url);
    URL.revokeObjectURL(url);
    if (error && error !== 'USER_CANCELED') keep({ ...read(id), state: 'stopped', error: `the browser could not save it (${error})` });
    else await forget(id);
  },
};

chrome.runtime.onMessage.addListener((message, sender, answer) => {
  if (sender.id !== chrome.runtime.id || !Object.hasOwn(actions, message.part)) return false;
  Promise.resolve(actions[message.part](message)).then(answer);
  return true;
});

for (const job of jobs()) {
  if (['running', 'complete', 'sending'].includes(job.state)) run(job);
}
// Deletes what is left of a file if the browser was closed in the middle of that.
for await (const id of (await files()).keys()) {
  const job = read(id);
  if (!job || job.state === 'sent') forget(id, job);
}
