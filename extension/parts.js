// A page that nobody sees. It brings large files to this computer in several parts at once, with a worker for each file.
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
      if (data.state === 'complete') save(data);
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

// Joins the parts. Chrome puts the file into the folder for downloads, and the background script says when that is done.
async function save({ id, name, size, parts }) {
  const folder = await (await files()).getDirectoryHandle(id);
  const all = await Promise.all(parts.toSorted((a, b) => a.from - b.from).map(async ({ from, end }) => (await (await folder.getFileHandle(String(from))).getFile()).slice(0, end - from)));
  const file = new Blob(all, { type: 'application/octet-stream' }), url = URL.createObjectURL(file);
  links.set(url, id);
  if (file.size !== size) return actions.saved({ url, error: 'a part is missing' });
  const { error } = await chrome.runtime.sendMessage({ do: 'save', url, name });
  if (error) await actions.saved({ url, error });
}

let ending = 0; // how many files are being deleted
async function forget(id) {
  ending += 1;
  halt(id);
  localStorage.removeItem(`part:${id}`);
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

const jobs = () => Object.entries(localStorage).filter(([key]) => key.startsWith('part:')).map(([, job]) => JSON.parse(job));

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
    // The parts and then the joined file need it at the same time, unless the folder for downloads is on another drive.
    const { quota, usage } = await navigator.storage.estimate(), copies = /^[^c]:/i.test(folder) ? 1 : 2;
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
  if (job.state === 'running' || job.state === 'complete') run(job);
}
// Deletes what is left of a file if the browser was closed in the middle of that.
for await (const id of (await files()).keys()) if (!read(id)) forget(id);
