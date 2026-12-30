import { NAMES, change, drives, settings, size } from './ferry.js';

const [rule, where, form, url, to, say, files] = ['rule', 'where', 'new', 'url', 'to', 'say', 'files'].map((id) => document.getElementById(id));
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

function show(transfers = []) {
  files.replaceChildren(...transfers.map((one) => {
    const part = Math.floor((100 * one.sent) / one.size);
    const state = one.error || (one.done ? `${size(one.size)} in ${NAMES[one.to]}` : `${part}% of ${size(one.size)} to ${NAMES[one.to]}${one.waiting ? `. ${one.waiting}` : ''}`);
    return make('li', {},
      make('p', { className: 'name', textContent: one.name }),
      !one.done && !one.error && make('progress', { max: 100, value: part, ariaLabel: `${part}%` }),
      make('p', { className: 'state' }, make('span', { textContent: state }), one.link
        ? make('a', { href: one.link, target: '_blank', textContent: 'Open' })
        : make('button', { type: 'button', textContent: one.error ? 'Remove' : 'Cancel', onclick: async () => show(await send({ do: 'cancel', id: one.id })) })));
  }));
  if (!transfers.length && say.hidden) files.append(make('li', { textContent: 'The files of the last week will be here. Ferry asks you when a download begins.' }));
}

const ready = await drives();
if (ready.google) {
  const places = [...Object.keys(ready).filter((drive) => ready[drive]), 'computer'];
  for (const list of [where, to]) list.append(...places.map((place) => make('option', { value: place, textContent: NAMES[place] })));
  where.value = (await settings()).where;
  where.addEventListener('change', () => change({ where: where.value }));
  rule.hidden = form.hidden = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    if (await send({ do: 'link', to: to.value, url: url.value })) {
      url.value = '';
      show(await send({ do: 'list' }));
    }
    button.disabled = false;
  });
  const refresh = async () => show(await send({ do: 'list' }));
  await refresh();
  setInterval(refresh, 10000);
} else {
  files.append(make('li', {}, make('p', { textContent: 'Connect your Google account first. It takes a minute.' }), make('a', { href: 'setup.html', target: '_blank', textContent: 'Connect Google' })));
}
