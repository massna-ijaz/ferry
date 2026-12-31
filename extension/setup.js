import { EVERYWHERE, NAMES, Refused, access, change, connectScript, drives, isFast, leaveScript, settings, signIn, signOut } from './ferry.js';

const at = (id) => document.getElementById(id);
const DRIVES = {
  google: { company: 'Google', folder: 'the folder “Ferry” in the Drive', limits: 'Ferry sees only the files that it puts into your Drive itself.' },
  onedrive: { company: 'Microsoft', folder: 'the folder “Apps/Ferry” in the OneDrive', limits: 'Ferry may use only its own folder there.' },
};
const ended = new Set(); // the drives whose login does not work any more

async function draw() {
  const ready = await drives(), any = ready.google || ready.onedrive, all = await settings(), { url: script, google, first, where, smallest } = all;
  for (const [to, { company, folder, limits }] of Object.entries(DRIVES)) {
    const box = at(to), on = ready[to] && !ended.has(to), [connect, leave] = box.querySelectorAll('button'), name = all[to] || (to === 'google' && all.account);
    box.querySelector('.ok').hidden = !on;
    box.querySelector('.about').textContent = !ready[to] ? `You can choose any ${company} account, also another one than in this browser. ${limits}`
      : `Files go to ${folder}${typeof name === 'string' ? ` of ${name}` : ''}. ${script ? 'Google fetches them itself, also when your computer is off.' : 'This computer fetches each file and hands it over, so leave the browser open until it is there.'}`;
    connect.textContent = ended.has(to) ? 'Sign in again' : on ? 'Use another account' : `Connect ${company}`;
    connect.className = on ? 'plain' : 'main';
    leave.hidden = !ready[to] && !all[to];
  }
  at('allowed').hidden = await chrome.permissions.contains(EVERYWHERE);

  const cloud = at('cloud'), turn = cloud.querySelector('button'), can = google && first;
  cloud.hidden = !any;
  cloud.querySelector('.ok').hidden = !script;
  cloud.querySelector('.about').textContent = script ? 'Google fetches the files for your drives. So your internet connection stays free, and you can even turn the computer off. If Google cannot fetch a file, this computer does it.'
    : `Now every file uses your internet connection twice: on its way to this computer, and on its way to your drive. Google can do this work itself. Then your connection stays free, and you can even turn the computer off.${can ? '' : ` But Google does it only for the first Google account of a browser. ${google ? 'Here you use another one.' : 'So connect that one first.'}`}`;
  turn.hidden = !script && !can;
  turn.textContent = script ? 'Turn off' : 'Turn on';
  turn.className = script ? 'plain' : 'main';
  at('steps').hidden = !!script || !can;
  at('name').textContent = google;

  at('rule').textContent = any ? 'Click the download button of a site, as always. Ferry notices it by itself.' : 'No drive is connected yet, so all downloads go to this computer, as always.';
  at('places').hidden = !any;
  for (const place of at('places').querySelectorAll('input')) {
    place.checked = place.value === (ready[where] === false ? 'ask' : where);
    place.closest('label').hidden = ready[place.value] === false; // a drive that is not connected does not show up
  }
  at('sizes').hidden = !any || where === 'computer';
  const fast = await isFast();
  at('fast').hidden = !fast;
  at('faster').textContent = fast ? 'Turn off' : 'Turn on';
  at('faster').className = fast ? 'plain' : 'main';
  at('smallest').value = smallest;
}

let drawn; // one after the other, so that the newest state stays
const show = () => (drawn = Promise.resolve(drawn).then(draw, draw));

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

for (const to of Object.keys(DRIVES)) {
  const box = at(to), say = box.querySelector('.say'), [connect, leave] = box.querySelectorAll('button');
  connect.addEventListener('click', () => run(connect, say, async () => {
    if (!(await chrome.permissions.request(EVERYWHERE))) throw new Refused('Without this permission Ferry cannot fetch the files that you download');
    await signIn[to]();
    ended.delete(to);
  }, 'It works. Start a download, and Ferry asks where it should go.'));
  leave.addEventListener('click', () => run(leave, say, async () => {
    await signOut(to);
    ended.delete(to);
  }, `This browser has forgotten the account. Your files stay in ${NAMES[to]}.`));
}
const turn = at('cloud').querySelector('button');
turn.addEventListener('click', async () => {
  const off = !!(await settings()).url;
  await run(turn, at('cloud').querySelector('.say'), off ? leaveScript : connectScript, off ? 'Google has given the permission back and deleted its list. From now on this computer does the work.' : 'It works. From now on Google fetches the files.');
});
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

// “Connected” has to be true, so this asks whether the logins still work.
for (const [to, on] of Object.entries(await drives())) {
  if (!on || !(await settings())[to]) continue;
  await access(to).catch(({ kind, message }) => {
    if (kind !== 'drive') return; // there is no connection now, and that says nothing about the login
    ended.add(to);
    at(to).querySelector('.say').textContent = message.replace('Open the settings of Ferry and sign in again', 'Sign in again');
    return show();
  });
}
