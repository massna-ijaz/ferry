// A page that nobody sees. It fetches files, large ones in several parts at once, with a worker for each file. Then the browser saves the file,
// or Ferry hands it over to OneDrive.
// localStorage says how far each one is, so that the list can show it, and so that it goes on after Chrome was closed.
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

const PIECE = 16 * 320 * 1024; // OneDrive takes only multiples of 320 KB

// Hands the file over to OneDrive piece by piece. OneDrive says what it has, so this goes on there after a break.
async function send(job) {
  const { id, name, size } = job, stop = new AbortController(), file = await join(job);
  const put = (from, end) => fetch(job.session, { method: 'PUT', headers: { 'Content-Range': `bytes ${from}-${end - 1}/${size}` }, body: file.slice(from, end), credentials: 'omit', signal: stop.signal });
  const note = (more) => keep(Object.assign(job, more));
  workers.set(id, { terminate: () => stop.abort() });
  note({ state: 'sending', up: job.up ?? 0 });
  for (let failed = 0, sure = false; ;) {
    let end, answer, said;
    try {
      if (!job.session) {
        const { value, error, kind } = await chrome.runtime.sendMessage({ do: 'session', name, size });
        if (kind) return give(error);
        if (error) throw new Error(error);
        note({ session: value, up: 0 });
        sure = true;
      }
      end = Math.min(job.up + PIECE, size);
      answer = sure ? await put(job.up, end) : await fetch(job.session, { credentials: 'omit', signal: stop.signal });
      said = await answer.json().catch(() => ({}));
    } catch {
      if (stop.signal.aborted) return;
    }
    if (stop.signal.aborted) return;
    sure = !!answer?.ok;
    if (said?.id) return arrive(said);
    if (sure) {
      failed = 0;
      note({ up: Number.parseInt(said.nextExpectedRanges?.[0] ?? end, 10) });
    } else if (answer?.status === 404) { // the way that OneDrive opened has ended
      note({ session: null });
      if ((failed += 1) > 3) return give('OneDrive does not take the file');
    } else if (answer?.status === 507) {
      return give('your OneDrive is full');
    } else if (!navigator.onLine) {
      await new Promise((done) => { addEventListener('online', done, { once: true }); });
    } else if ((failed += 1) > 6) {
      return give(answer ? `OneDrive answers with the error ${answer.status}` : 'there is no connection to OneDrive');
    } else {
      await new Promise((done) => { setTimeout(done, 500 * 2 ** failed); });
    }
  }

  function give(error) {
    workers.delete(id);
    note({ state: 'stopped', error });
    chrome.runtime.sendMessage({ do: 'arrived', name, error });
  }

  async function arrive({ webUrl: link, size: there }) {
    if (there !== size) return give(`OneDrive has ${there} bytes of ${size}`);
    await forget(id, { id, name, size, to: job.to, time: job.time, state: 'sent', link });
    chrome.runtime.sendMessage({ do: 'arrived', name, link });
  }
}

// Deletes the parts. What is in OneDrive now stays in the list, the newest 20.
let ending = 0; // how many files are being deleted
async function forget(id, sent) {
  ending += 1;
  halt(id);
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
    // The parts and then the joined file need it at the same time, unless the folder for downloads is on another drive or the file goes to OneDrive.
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
