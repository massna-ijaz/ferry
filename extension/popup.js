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
let sent = null, pieces = [], saved = [], all = false; // `sent` is null until somebody knows it

// The newest two, or all of them. The rows are made anew only if there are other files or buttons, because a button that is made anew under the mouse loses its click.
function draw() {
  const rows = [...(sent ?? []), ...pieces, ...saved].sort((a, b) => b.open - a.open || b.time - a.time), shown = all ? rows : rows.slice(0, 2);
  const shape = JSON.stringify(shown.map(({ id, name, open, why, actions }) => [id, name, open, why, Object.keys(actions)]));
  if (files.dataset.shape !== shape) {
    files.dataset.shape = shape;
    files.replaceChildren(...shown.map(({ name, open, why, actions }) => make('li', {},
      make('p', { className: 'name', textContent: name }),
      open && make('progress', { max: 100 }),
      make('p', { className: 'state' }, make('span'), ...Object.entries(actions).map(([textContent, act]) => (typeof act === 'string'
        ? make('a', { href: act, target: '_blank', textContent })
        : make('button', { type: 'button', onclick: act, textContent })))),
      why === 'off' ? make('p', { className: 'why' }, 'In one part. ', make('a', { href: 'setup.html#faster', target: '_blank', textContent: 'Turn on faster downloads' }))
        : why && make('p', { className: 'why', textContent: `In one part: ${why}.` }))));
  }
  shown.forEach(({ open, part, state, bits }, i) => {
    const bar = files.children[i].querySelector('progress');
    files.children[i].querySelector('span').textContent = state;
    if (open) Object.assign(bar, { value: part, ariaLabel: `${part}%`, className: bits ? 'bits' : '' });
    bar?.style.setProperty('--bits', bits ?? '');
  });
  document.body.classList.toggle('all', all);
  more.textContent = all ? 'Back' : sent ? `View all ${rows.length} downloads` : 'View all downloads';
  more.hidden = !all && rows.length <= shown.length;
  if (rows.length) none.hidden = true;
}

const partOf = (some, whole) => (whole > 0 ? Math.floor((100 * some) / whole) : 0);

const rowsOf = (transfers) => transfers.map((one) => {
  const { id, name, done, error, link } = one, open = !done && !error, part = partOf(one.sent, one.size), drive = NAMES[one.to];
  return {
    id, name, open, part, time: one.started ?? Date.now(),
    state: error || (done ? `${size(one.size)} in ${drive}` : `${part}% of ${size(one.size)} to ${drive}${one.waiting ? `. ${one.waiting}` : ''}`),
    actions: link ? { Open: link } : { [error ? 'Remove' : 'Cancel']: async () => show(await send({ do: 'cancel', id })) },
  };
});

function show(transfers) {
  if (transfers) sent = rowsOf(transfers); // otherwise something went wrong, and the old list stays
  draw();
  none.hidden = !say.hidden || !!files.children.length;
}

// ---- What comes to this computer
const counts = new Map(); // how many bytes of each file were there in the last seconds

function speedOf(id, bytes) {
  const all = [...(counts.get(id) ?? []), [Date.now(), bytes]].slice(-6), [[time, before]] = all, passed = Date.now() - time;
  counts.set(id, all);
  return passed > 900 ? `, ${size(Math.round((1000 * (bytes - before)) / passed))} a second` : '';
}

// One that is not complete. `act` gives the function behind a button, and `way` says where the file goes if not to this computer.
function onItsWay({ id, name, time, got, all, state, error, lines, way = '' }, act) {
  const far = (all > 0 ? `${partOf(got, all)}% of ${size(all)}` : size(got)) + way, going = state === 'running';
  return {
    id, name, open: true, time, part: partOf(got, all),
    state: going ? far + (lines > 1 ? ` in ${lines} parts` : '') + speedOf(id + way, got) : error ? `Stopped at ${far}: ${error}` : `Paused at ${far}`,
    actions: { [going ? 'Pause' : 'Resume']: act(going ? 'pause' : 'resume', id), Cancel: act('cancel', id) },
  };
}

// The bar shows what is there of each part, so you can see that they come at the same time.
function draft({ size: all, parts: some = [] }) {
  const colors = [];
  let end = 0;
  for (const { from, got } of some.toSorted((a, b) => a.from - b.from)) {
    colors.push(`var(--line) ${end}% ${(100 * from) / all}%`, `var(--yellow) ${(100 * from) / all}% ${end = (100 * (from + got)) / all}%`);
  }
  return `linear-gradient(90deg, ${colors.join(', ')}, var(--line) ${end}%)`;
}

// The page that fetches files writes down how far they are. On the way to a drive, each file is fetched first and then handed over.
function readPieces() {
  const act = (part, id) => () => parts({ part, id }).then(look);
  return Object.entries(localStorage).filter(([key]) => key.startsWith('part:')).map(([, text]) => {
    const job = JSON.parse(text), { id, name, time, to, state, up, size: all } = job;
    if (state === 'sent') return { id, name, open: false, time, state: `${size(all)} in ${NAMES[to]}`, actions: { Open: job.link } };
    if (state === 'complete' && !to) return { ...onItsWay({ ...job, all }, act), state: 'The browser puts it into your folder', actions: {} };
    if (up >= 0) return onItsWay({ ...job, all, got: up, state: state === 'sending' ? 'running' : state, lines: 0, way: ` handed over to ${NAMES[to]}` }, act);
    return { ...onItsWay({ ...job, all, way: to ? ` fetched for ${NAMES[to]}` : '' }, act), bits: draft(job) };
  });
}

async function look() {
  pieces = readPieces();
  const week = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const items = await chrome.downloads.search({ startedAfter: week, orderBy: ['-startTime'], limit: 100 });
  const act = (what, id) => () => chrome.downloads[what](id).catch(() => {}).then(look), reasons = await chrome.storage.session.get(items.map(({ id }) => `alone:${id}`));
  // A file without a name still waits for the answer where it should go, and one from a blob has just come in parts.
  saved = items.filter(({ url: from, filename, state, exists, canResume }) => filename && (state === 'complete' ? exists : !from.startsWith('blob:') && (state === 'in_progress' || canResume))).map((one) => {
    const { id, state, bytesReceived: got } = one, name = one.filename.split(/[\\/]/).pop(), time = Date.parse(one.startTime);
    if (state !== 'complete') return { ...onItsWay({ id, name, time, got, all: one.totalBytes, state: state === 'in_progress' && !one.paused ? 'running' : 'paused' }, act), why: reasons[`alone:${id}`] };
    return { id, name, open: false, time, state: `${size(got)} on this computer`, actions: { 'Show in folder': () => chrome.downloads.show(id) } };
  });
  draw();
}

more.addEventListener('click', () => {
  all = !all;
  draw();
});

const ready = await drives(), any = ready.google || ready.onedrive, { url: script, where: chosen } = await settings();
rule.hidden = form.hidden = !any;
connect.hidden = any;
if (any) {
  const places = [...Object.keys(ready).filter((drive) => ready[drive]), 'computer'];
  for (const list of [where, to]) list.append(...places.map((place) => make('option', { value: place, textContent: NAMES[place] })));
  where.value = ready[chosen] === false ? 'ask' : chosen;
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
// First what was known the last time, so that nothing jumps. Google needs some seconds for the answer.
const known = script ? (await chrome.storage.session.get('sent')).sent : [];
if (known) sent = rowsOf(known);
await look();
setInterval(look, 1000);
if (pieces.length) await parts({ part: 'look' });
if (script) {
  const refresh = async () => show(await send({ do: 'list' }));
  await refresh();
  setInterval(refresh, 10000);
}
