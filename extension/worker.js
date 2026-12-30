// Brings one file to this computer in several parts at once. Each part is a file of its own among the private files of the extension,
// so its length says how much of it is there, also after a break.
const LINES = 8, MB = 1024 ** 2, QUIET = 30000; // a connection without news for 30 seconds is dead

class Refused extends Error {}

const sleep = (time) => new Promise((done) => { setTimeout(done, time); });
const left = ({ from, end, got }) => end - from - got;

onmessage = async ({ data: job }) => {
  const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle(job.id, { create: true });
  const busy = new Set();
  let lines = 0, renewed = 0, good;
  const sure = new Promise((done) => { good = done; });
  const tell = (more) => postMessage({ ...job, got: job.parts.reduce((sum, { got }) => sum + got, 0), lines, ...more });

  // A part that nobody brings now, or else the second half of what is left of the largest one. So all connections work until the end.
  function next() {
    const open = job.parts.filter((part) => left(part)), free = open.find((part) => !busy.has(part));
    if (free || !open.length) return free;
    const slow = open.reduce((a, b) => (left(b) > left(a) ? b : a)), { end } = slow;
    if (left(slow) < MB) return null;
    slow.end -= Math.floor(left(slow) / 2);
    return job.parts[job.parts.push({ from: slow.end, end, got: 0 }) - 1];
  }

  // Asks for a range, and makes sure that it belongs to the file that Chrome was about to download.
  async function ask(url, from, end, more) {
    const answer = await fetch(url, { cache: 'no-store', credentials: 'include', ...more, headers: { Range: `bytes=${from}-${end - 1}` } });
    const tag = answer.headers.get('ETag') || answer.headers.get('Last-Modified');
    if (answer.status !== 206 || !tag || tag !== (job.tag ?? tag) || answer.headers.has('Content-Encoding') || answer.headers.get('Content-Range') !== `bytes ${from}-${end - 1}/${job.size}`) {
      throw new Refused(answer.ok ? 'the site does not send parts of the same file' : `the site answers with the error ${answer.status}`);
    }
    job.tag = tag;
    return answer;
  }

  async function bring(part, credentials) {
    const file = await open(folder, part), stop = new AbortController();
    let clock;
    const wait = () => { clearTimeout(clock); clock = setTimeout(() => stop.abort(), QUIET); };
    try {
      part.got = Math.min(file.getSize(), part.end - part.from);
      if (!left(part)) return;
      wait();
      const answer = await ask(job.url, part.from + part.got, part.end, { credentials, signal: stop.signal });
      good();
      for (const reader = answer.body.getReader(); left(part);) { // another connection may take over the rest in the meantime
        const { done, value } = await reader.read();
        if (done) throw new Error('the connection broke');
        const bytes = value.subarray(0, left(part));
        file.write(bytes, { at: part.got });
        part.got += bytes.length;
        wait();
      }
    } finally {
      clearTimeout(clock);
      stop.abort();
      file.close();
    }
  }

  // One connection. It takes one part after another.
  async function line(credentials) {
    lines += 1;
    try {
      for (let part, failed = 0; (part = next());) {
        const { url } = job, before = part.got;
        busy.add(part);
        try {
          await bring(part, credentials);
          failed = 0;
        } catch (error) {
          if (!job.tag || error.name === 'QuotaExceededError') throw error; // the first answer decides whether Ferry or Chrome brings the file
          if (part.got > before) failed = 0;
          if (!navigator.onLine) await new Promise((done) => { addEventListener('online', done, { once: true }); });
          else if (error instanceof Refused && credentials === 'omit') credentials = 'include';
          else if (error instanceof Refused && await renew(url)) failed += 1;
          else if (error instanceof Refused && lines > 1) return; // the site allows fewer connections
          else if ((failed += 1) > 6) throw error;
          else await sleep(500 * 2 ** failed);
        } finally {
          busy.delete(part);
        }
      }
    } finally {
      lines -= 1;
    }
  }

  // Some links end after a while. The one that was clicked leads to a new one.
  async function renew(old) {
    if (job.url !== old) return true;
    if (Date.now() - renewed < 60000) return false;
    renewed = Date.now();
    const answer = await ask(job.source, 0, 1).catch(() => null);
    if (answer) job.url = answer.url;
    return job.url !== old;
  }

  job.parts ??= Array.from({ length: LINES }, (_, i) => ({ from: Math.floor((job.size * i) / LINES), end: Math.floor((job.size * (i + 1)) / LINES), got: 0 }));
  const clock = setInterval(tell, 1000);
  try {
    // Two kinds of connections, with the cookies of the site and without, because Chrome opens at most six of a kind to one site, and only one with HTTP/2.
    const first = line('include');
    await Promise.race([sure, first]);
    tell();
    await Promise.all([first, ...Array.from({ length: LINES - 1 }, (_, i) => line(i % 2 ? 'include' : 'omit'))]);
    tell({ state: 'complete' });
  } catch (error) {
    tell({ state: 'stopped', error: error.name === 'QuotaExceededError' ? 'this computer has too little space left' : error instanceof Refused ? error.message : 'the connection broke' });
  }
  clearInterval(clock);
};

// The worker before this one may still hold the file for a moment.
async function open(folder, { from }) {
  const handle = await folder.getFileHandle(String(from), { create: true });
  for (let tries = 0; ; tries += 1) {
    try {
      return await handle.createSyncAccessHandle();
    } catch (error) {
      if (tries > 20) throw error;
      await sleep(100);
    }
  }
}
