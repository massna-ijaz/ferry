import { LARGE, NAMES, change, drives, isFast, size } from './ferry.js';

const id = Number(location.hash.slice(1)), say = document.getElementById('say'), always = document.getElementById('always'), buttons = [...document.querySelectorAll('[data-to]')];
const { [`ask:${id}`]: question } = await chrome.storage.session.get(`ask:${id}`), ready = { computer: true, ...(await drives()) };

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

if (question?.size >= LARGE && await isFast()) buttons[0].querySelector('small').textContent = 'In eight parts at once, over your internet connection';
if (!ready.google) buttons[2].querySelector('small').textContent = 'This computer hands it over, so leave the browser open';
for (const button of buttons) {
  const { to } = button.dataset;
  button.disabled = !question;
  if (!ready[to]) button.querySelector('small').textContent = 'Not connected yet. Click to open the settings';
  button.addEventListener('click', () => choose(to));
}

async function choose(to) {
  if (!ready[to]) return chrome.runtime.openOptionsPage();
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
  tell(value.done ? `It is in ${NAMES[to]} already.` : `On its way to ${NAMES[to]}. You can close this window, ${value.here ? 'but leave the browser open' : 'and even turn the computer off'}.${always.checked ? ' The next downloads go there too. To change that, click the icon of Ferry.' : ''}`);
  setTimeout(close, 5000);
}

addEventListener('keydown', ({ key }) => {
  if (key === 'Escape') close();
  buttons[Number(key) - 1]?.click();
});
setInterval(() => chrome.runtime.sendMessage({ do: 'alive' }), 20000); // Chrome stops the background script after 30 quiet seconds
