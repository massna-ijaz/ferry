import { NAMES, change, drives, parts, settings, size } from './ferry.js';

const [rule, where, form, url, to, say, files, more, connect, none] = ['rule', 'where', 'new', 'url', 'to', 'say', 'files', 'more', 'connect', 'none'].map((id) => document.getElementById(id));
const make = (tag, props = {}, ...inside) => {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...inside.filter(Boolean));
  return element;
};

async function send(message) {
  const { error, value } = await chrome.runtime.sendMessage(message);
  say.hidden = !error;
  say.classList.toggle('bad', !!error);
  say.textContent = error || '';
  return value;
}

// ---- The list: what goes to the drives, which the script knows, and what Chrome saves on this computer
let sent = [], pieces = [], saved = [], all = false;

// The newest two, or all of them. The rows are made anew only if there are other files or buttons, because a button that is made anew under the mouse loses its click.
function draw() {
  const rows = [...sent, ...pieces, ...saved].sort((a, b) => b.open - a.open || b.time - a.time), shown = all ? rows : rows.slice(0, 2);
  const shape = JSON.stringify(shown.map(({ id, name, open, actions }) => [id, name, open, Object.keys(actions)]));
  if (files.dataset.shape !== shape) {
    files.dataset.shape = shape;
    files.replaceChildren(...shown.map(({ name, open, actions }) => make('li', {},
      make('p', { className: 'name', textContent: name }),
      open && make('progress', { max: 100 }),
      make('p', { className: 'state' }, make('span'), ...Object.entries(actions).map(([textContent, act]) => (typeof act === 'string'
        ? make('a', { href: act, target: '_blank', textContent })
        : make('button', { type: 'button', onclick: act, textContent })))))));
  }
  shown.forEach(({ open, part, state }, i) => {
    files.children[i].querySelector('span').textContent = state;
    if (open) Object.assign(files.children[i].querySelector('progress'), { value: part, ariaLabel: `${part}%` });
  });
  document.body.classList.toggle('all', all);
  more.textContent = all ? 'Back' : `View all ${rows.length} downloads`;
  more.hidden = !all && rows.length <= shown.length;
  if (rows.length) none.hidden = true;
}

const partOf = (some, whole) => (whole > 0 ? Math.floor((100 * some) / whole) : 0);

function show(transfers = []) {
  sent = transfers.map((one) => {
    const { id, name, done, error, link } = one, open = !done && !error, part = partOf(one.sent, one.size), drive = NAMES[one.to];
    return {
      id, name, open, part, time: one.started ?? Date.now(),
      state: error || (done ? `${size(one.size)} in ${drive}` : `${part}% of ${size(one.size)} to ${drive}${one.waiting ? `. ${one.waiting}` : ''}`),
      actions: link ? { Open: link } : { [error ? 'Remove' : 'Cancel']: async () => show(await send({ do: 'cancel', id })) },
    };
  });
  draw();
  none.hidden = !say.hidden || !!files.children.length;
}

// Large files that come in several parts at once. Their page writes down how far they are.
const STATES = { running: (far, { speed }) => `${far} to this computer, ${size(Math.round(speed))} a second`, paused: (far) => `Paused at ${far}`, stopped: (far, { error }) => `Stopped at ${far}: ${error}`, complete: () => 'Chrome puts it into your folder' };
function lookAtParts() {
  pieces = Object.entries(localStorage).filter(([key]) => key.startsWith('part:')).map(([, text]) => {
    const job = JSON.parse(text), { id, name, state } = job, part = partOf(job.got, job.size), act = (what) => () => parts({ part: what, id }).then(look);
    return {
      id, name, open: true, part, time: job.time, state: STATES[state](`${part}% of ${size(job.size)}`, job),
      actions: state === 'complete' ? {} : { ...(state === 'running' ? { Pause: act('pause') } : { Resume: act('resume') }), Cancel: act('cancel') },
    };
  });
}

async function look() {
  lookAtParts();
  const week = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const items = await chrome.downloads.search({ startedAfter: week, orderBy: ['-startTime'], limit: 100 });
  const act = (what, id) => () => chrome.downloads[what](id).catch(() => {}).then(look);
  // A file without a name still waits for the answer where it should go, and one from a blob has just come in parts.
  saved = items.filter(({ url: from, filename, state, exists, canResume }) => filename && (state === 'complete' ? exists : !from.startsWith('blob:') && (state === 'in_progress' || canResume))).map((one) => {
    const { id, state, paused, bytesReceived, totalBytes } = one, open = state !== 'complete', stopped = paused || state === 'interrupted', part = partOf(bytesReceived, totalBytes);
    const far = totalBytes > 0 ? `${part}% of ${size(totalBytes)}` : size(bytesReceived);
    return {
      id, name: one.filename.split(/[\\/]/).pop(), open, part, time: Date.parse(one.startTime),
      state: !open ? `${size(bytesReceived)} on this computer` : stopped ? `Paused at ${far}` : `${far} to this computer`,
      actions: !open ? { 'Show in folder': () => chrome.downloads.show(id) } : { [stopped ? 'Resume' : 'Pause']: act(stopped ? 'resume' : 'pause', id), Cancel: act('cancel', id) },
    };
  });
  draw();
}

more.addEventListener('click', () => {
  all = !all;
  draw();
});

const ready = await drives();
rule.hidden = form.hidden = !ready.google;
connect.hidden = ready.google;
if (ready.google) {
  const places = [...Object.keys(ready).filter((drive) => ready[drive]), 'computer'];
  for (const list of [where, to]) list.append(...places.map((place) => make('option', { value: place, textContent: NAMES[place] })));
  where.value = (await settings()).where;
  where.addEventListener('change', () => change({ where: where.value }));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const press = form.querySelector('button');
    press.disabled = true;
    if (await send({ do: 'link', to: to.value, url: url.value })) {
      url.value = '';
      show(await send({ do: 'list' }));
    }
    press.disabled = false;
  });
}
await look();
setInterval(look, 1000);
if (pieces.length) await parts({ part: 'look' });
if (ready.google) {
  const refresh = async () => show(await send({ do: 'list' }));
  await refresh();
  setInterval(refresh, 10000);
}
