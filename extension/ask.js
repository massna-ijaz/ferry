import { LARGE, NAMES, change, drives, isFast, settings, size } from './ferry.js';

const id = Number(location.hash.slice(1)), say = document.getElementById('say'), always = document.getElementById('always');
const { [`ask:${id}`]: question } = await chrome.storage.session.get(`ask:${id}`), { url: script, google, account, onedrive } = await settings();
const ready = { computer: true, ...(await drives()) }, all = [...document.querySelectorAll('[data-to]')], buttons = all.filter((button) => ready[button.dataset.to]);

function tell(text, bad = false) {
  say.textContent = text;
  say.classList.toggle('bad', bad);
}

if (question) {
  document.getElementById('file').textContent = [question.name, new URL(question.urls[0]).hostname].join(' from ');
  document.getElementById('crate').textContent = size(question.size) || 'file';
} else {
  tell('This download has ended already.');
}

const way = script ? 'Google fetches it, so your connection stays free' : 'This computer hands it over, so leave the browser open';
const about = {
  computer: [question?.size >= LARGE && await isFast() ? 'In eight parts at once, over your internet connection' : 'Uses your internet connection, as always'],
  google: [google || account, way],
  onedrive: [onedrive, way],
};
for (const button of all) button.hidden = !buttons.includes(button); // a drive that is not connected does not show up
buttons.forEach((button, i) => {
  const { to } = button.dataset;
  button.disabled = !question;
  button.querySelector('kbd').textContent = i + 1;
  button.querySelector('small').textContent = about[to].filter((text) => text && text !== true).join('. ');
  button.addEventListener('click', () => choose(to));
});

async function choose(to) {
  buttons.forEach((button) => { button.disabled = true; });
  if (always.checked) await change({ where: to });
  if (to === 'computer') {
    chrome.runtime.sendMessage({ do: 'computer', id });
    return close();
  }
  document.body.dataset.state = 'away';
  tell('Looking at the link…');
  const { error, value } = await chrome.runtime.sendMessage({ do: 'drive', id, to });
  if (error) {
    delete document.body.dataset.state;
    buttons.forEach((button) => { button.disabled = false; });
    tell(`This did not work: ${error}. You can still save it on this computer.`, true);
    return buttons[0].focus();
  }
  document.body.dataset.state = 'there';
  tell(value.done ? `It is in ${NAMES[to]} already.` : `On its way to ${NAMES[to]}. You can close this window, ${value.mine ? 'but leave the browser open' : 'and even turn the computer off'}.${always.checked ? ' The next downloads go there too. To change that, click the icon of Ferry.' : ''}`);
  setTimeout(close, 5000);
}

addEventListener('keydown', ({ key }) => {
  if (key === 'Escape') close();
  buttons[Number(key) - 1]?.click();
});
setInterval(() => chrome.runtime.sendMessage({ do: 'alive' }), 20000); // Chrome stops the background script after 30 quiet seconds
