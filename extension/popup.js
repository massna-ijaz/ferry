import { NAMES, change, drives, settings, size } from './ferry.js';

const [rule, where, form, url, to, say, files, saved, connect, none] = ['rule', 'where', 'new', 'url', 'to', 'say', 'files', 'saved', 'connect', 'none'].map((id) => document.getElementById(id));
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

// Fills a list. Each action is a link, or a function behind a button. The rows are made anew only if there are other files or actions,
// because a button that is made anew under the mouse loses its click.
function fill(list, rows) {
  const shape = JSON.stringify(rows.map(({ id, name, part, actions }) => [id, name, part >= 0, Object.keys(actions)]));
  if (list.dataset.shape !== shape) {
    list.dataset.shape = shape;
    list.previousElementSibling.hidden = !rows.length;
    list.replaceChildren(...rows.map(({ name, part, actions }) => make('li', {},
      make('p', { className: 'name', textContent: name }),
      part >= 0 && make('progress', { max: 100 }),
      make('p', { className: 'state' }, make('span'), ...Object.entries(actions).map(([textContent, act]) => (typeof act === 'string'
        ? make('a', { href: act, target: '_blank', textContent })
        : make('button', { type: 'button', onclick: act, textContent })))))));
    if (rows.length) none.hidden = true;
  }
  rows.forEach(({ part, state }, i) => {
    list.children[i].querySelector('span').textContent = state;
    if (part >= 0) Object.assign(list.children[i].querySelector('progress'), { value: part, ariaLabel: `${part}%` });
  });
}

const partOf = (some, all) => Math.floor((100 * some) / all);

function show(transfers = []) {
  fill(files, transfers.map(({ id, name, to: drive, size: all, sent, done, error, link, waiting }) => {
    const part = done || error ? -1 : partOf(sent, all);
    return {
      id, name, part,
      state: error || (done ? `${size(all)} in ${NAMES[drive]}` : `${part}% of ${size(all)} to ${NAMES[drive]}${waiting ? `. ${waiting}` : ''}`),
      actions: link ? { Open: link } : { [error ? 'Remove' : 'Cancel']: async () => show(await send({ do: 'cancel', id })) },
    };
  }));
  none.hidden = !say.hidden || !!document.querySelector('.lists li');
}

// What Chrome saves on this computer. A file without a name still waits for the answer where it should go.
async function showSaved() {
  const week = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const all = await chrome.downloads.search({ startedAfter: week, orderBy: ['-startTime'], limit: 30 });
  const act = (what, id) => () => chrome.downloads[what](id).catch(() => {}).then(showSaved);
  fill(saved, all.filter(({ filename, state, exists, canResume }) => filename && (state === 'complete' ? exists : state === 'in_progress' || canResume)).map((item) => {
    const { id, filename, state, totalBytes, bytesReceived } = item, done = state === 'complete', stopped = !done && (item.paused || state === 'interrupted');
    const part = done || totalBytes <= 0 ? -1 : partOf(bytesReceived, totalBytes), far = part < 0 ? size(bytesReceived) : `${part}% of ${size(totalBytes)}`;
    return {
      id, part, name: filename.split(/[\\/]/).pop(), state: stopped ? `Paused at ${far}` : far,
      actions: done ? { 'Show in folder': () => chrome.downloads.show(id) } : { [stopped ? 'Resume' : 'Pause']: act(stopped ? 'resume' : 'pause', id), Cancel: act('cancel', id) },
    };
  }));
}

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
await showSaved();
setInterval(showSaved, 1000);
if (ready.google) {
  const refresh = async () => show(await send({ do: 'list' }));
  await refresh();
  setInterval(refresh, 10000);
}
