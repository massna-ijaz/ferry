import { change, connect, drives, settings, signIn } from './ferry.js';

const at = (id) => document.getElementById(id);

async function show() {
  const ready = await drives();
  at('google').hidden = at('share').hidden = !ready.google;
  at('onedrive').hidden = !ready.onedrive;
  at('other').hidden = !(await settings()).microsoft.app; // not before Ferry is registered at Microsoft
}

async function run(button, say, work, done) {
  button.disabled = true;
  say.classList.remove('bad');
  say.textContent = 'One moment…';
  try {
    await work();
    say.textContent = done;
  } catch (error) {
    say.classList.add('bad');
    say.textContent = error.message;
  }
  button.disabled = false;
  await show();
}

async function copy(button, text) {
  const name = button.textContent;
  await navigator.clipboard.writeText(text);
  button.textContent = 'Copied';
  setTimeout(() => { button.textContent = name; }, 2000);
}

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => copy(button, await (await fetch(button.dataset.copy)).text()));
}
at('line').addEventListener('click', async () => {
  const { url, key } = await settings();
  copy(at('line'), `${url}#${key}`);
});
at('connect').addEventListener('submit', (event) => {
  event.preventDefault();
  run(event.submitter, at('said'), () => connect(at('url').value), 'It works. Start a download, and Ferry asks where it should go.');
});
at('microsoft').addEventListener('click', () => run(at('microsoft'), at('told'), () => signIn(), 'You are signed in.'));
at('smallest').value = (await settings()).smallest;
at('smallest').addEventListener('change', () => change({ smallest: Number(at('smallest').value) }));
chrome.storage.onChanged.addListener(show);
await show();
