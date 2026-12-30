import { EVERYWHERE, change, connect, connectGoogle, drives, isFast, leaveGoogle, settings, signIn, signOut } from './ferry.js';

const WORKS = 'It works. Start a download, and Ferry asks where it should go.';
const at = (id) => document.getElementById(id);

async function show() {
  const ready = await drives(), { url, shared, account, onedrive, where, smallest } = await settings();
  at('google').hidden = !ready.google;
  at('hint').hidden = url === shared;
  at('allow').textContent = url === shared ? 'Connect again' : 'Connect Google';
  at('allow').className = url === shared ? 'plain' : 'main';
  at('leave').hidden = !ready.google;
  at('who').textContent = ready.google ? `Your files go to the folder “Ferry” in the Drive ${account ? `of ${account}` : 'of your script'}.`
    : 'Google fetches your files, so Ferry needs your permission there. When you choose a drive for a download, Ferry gives its link and its name to a script in your Google account. The script sees only the files that it puts into your Drive itself.';
  at('onedrive').hidden = !ready.onedrive;
  at('where').textContent = ready.onedrive ? 'Files can also go to the folder “Apps/Ferry” in your OneDrive.'
    : 'Only if you want files there too. Google fetches them and hands them over, so connect Google first. Ferry may use only its own folder.';
  at('microsoft').disabled = !ready.google;
  at('microsoft').textContent = ready.onedrive ? 'Sign in again' : 'Sign in to Microsoft';
  at('microsoft').className = ready.onedrive ? 'plain' : 'main';
  at('out').hidden = !onedrive;
  at('share').hidden = !url || url === shared;
  for (const place of at('places').querySelectorAll('input')) {
    place.checked = place.value === where;
    place.disabled = !(place.value === 'onedrive' ? ready.onedrive : ready.google);
  }
  at('sizes').hidden = where === 'computer';
  const fast = await isFast();
  at('fast').hidden = !fast;
  at('faster').textContent = fast ? 'Turn off' : 'Turn on';
  at('faster').className = fast ? 'plain' : 'main';
  at('smallest').value = smallest;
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
  run(event.submitter, at('tried'), () => connect(at('url').value), WORKS);
});
at('allow').addEventListener('click', () => run(at('allow'), at('said'), connectGoogle, WORKS));
at('leave').addEventListener('click', () => run(at('leave'), at('said'), leaveGoogle, 'Ferry is disconnected. Your files stay in your Drive.'));
at('microsoft').addEventListener('click', () => run(at('microsoft'), at('told'), () => signIn(), 'You are signed in.'));
at('out').addEventListener('click', () => run(at('out'), at('told'), signOut, 'You are signed out.'));
at('change').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://settings/downloads' }));
at('open').addEventListener('click', () => chrome.downloads.showDefaultFolder());

// The browser does not tell its folder, but it knows where the last file went.
async function showFolder() {
  const [last] = await chrome.downloads.search({ state: 'complete', orderBy: ['-startTime'], limit: 1 });
  if (last) at('folder').textContent = `All files go to the folder for downloads of your browser. The last one went to ${last.filename.replace(/[\\/][^\\/]*$/, '')}.`;
}
await showFolder();
chrome.downloads.onChanged.addListener(showFolder);

// Turned off, the permission stays, but Ferry does not use it: together with it, Chrome would also take away the access to script.google.com.
at('faster').addEventListener('click', async () => change({ fast: at('fast').hidden && await chrome.permissions.request(EVERYWHERE) }));
at('places').addEventListener('change', ({ target }) => change({ where: target.value }));
at('smallest').addEventListener('change', () => change({ smallest: Number(at('smallest').value) }));

// ---- Other extensions that take downloads. Chrome shows Ferry the list only after you have allowed it.
const LIST = { permissions: ['management'] };

async function showManagers() {
  if (!(await chrome.permissions.contains(LIST))) return;
  const all = (await chrome.management.getAll()).filter(({ id, name, permissions, type }) => type === 'extension' && id !== chrome.runtime.id
    && /download|\b[IF]DM\b/i.test(name) && permissions.some((right) => right === 'downloads' || right === 'nativeMessaging'));
  at('managers').replaceChildren(...all.map(({ id, name, enabled, mayDisable }) => {
    const row = document.createElement('li'), button = document.createElement('button');
    Object.assign(button, { type: 'button', className: enabled ? 'main' : 'plain', textContent: enabled ? 'Turn off' : 'Turn on', disabled: enabled && !mayDisable });
    button.addEventListener('click', () => chrome.management.setEnabled(id, !enabled).catch(() => {}).then(showManagers));
    row.append(name, button);
    return row;
  }));
  at('look').hidden = all.length > 0;
  at('found').textContent = all.some(({ enabled }) => enabled) ? '' : 'No other extension takes your downloads now.';
}

at('look').addEventListener('click', async () => {
  if (await chrome.permissions.request(LIST)) await showManagers();
});
await showManagers();

at('version').textContent = `Ferry ${chrome.runtime.getManifest().version}`;
chrome.storage.onChanged.addListener(show);
chrome.permissions.onRemoved.addListener(show);
await show();
