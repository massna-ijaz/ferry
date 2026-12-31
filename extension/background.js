// Catches each download, asks where it should go or sends it there at once, and tells you when it has arrived in your drive.
import { EVERYWHERE, LARGE, NAMES, Refused, ask, change, drives, forgetScript, here, isFast, openDrive, parts, sameAccount, settings, start } from './ferry.js';

const waiting = new Map(); // the downloads that wait for an answer, with the function that lets each one go on
const joined = new Map(); // the files that came in parts, with their names, until Chrome asks for them
const wished = new Map(); // the links that somebody pasted, with the drive for each one

// A server at Google cannot reach files that exist only in this browser, on this computer or in this network.
const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[|[^.]+$)|\.(local|internal|lan|home)$/i;

// Chrome says 0 when the site does not tell the size, or when it packs the file for the way.
const sizeOf = ({ totalBytes }) => (totalBytes > 0 ? totalBytes : -1);

async function placeOf(item) {
  if (wished.has(item.url)) return wished.get(item.url);
  if (item.byExtensionId || item.incognito || !/^https?:/.test(item.finalUrl || item.url)) return 'computer';
  if (PRIVATE.test(new URL(item.finalUrl || item.url).hostname)) return 'computer';
  const { where, smallest } = await settings(), ready = await drives(), size = sizeOf(item);
  if ((!ready.google && !ready.onedrive) || (size >= 0 && size < smallest)) return 'computer';
  return ready[where] === false ? 'ask' : where;
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  catchDownload(item, suggest).catch(() => letGo(item.id, suggest));
  return true; // the answer comes later
});

// Lets Chrome choose the place. It waits only 15 seconds for that, and complains about an answer that it does not need any more.
async function letGo(id, suggest) {
  const [item] = await chrome.downloads.search({ id });
  if (item?.state === 'in_progress' && !item.filename) suggest?.();
}

async function catchDownload(item, suggest) {
  if (joined.has(item.url)) return suggest({ filename: joined.get(item.url) });
  const to = await placeOf(item), name = item.filename.split(/[\\/]/).pop();
  waiting.set(item.id, suggest);
  if (to === 'computer') return toComputer(item.id, name);
  await chrome.downloads.pause(item.id).catch(() => {}); // a small file may be complete already, and then only its place is open
  const question = { id: item.id, name, size: sizeOf(item), type: item.mime, urls: [...new Set([item.url, item.finalUrl || item.url])] };
  await chrome.storage.session.set({ [`ask:${item.id}`]: question });
  if (to === 'ask') return askAbout(item.id);
  try {
    const { done, link, mine } = await toDrive(item.id, to);
    if (done) notify(link, `${question.name} is in ${NAMES[to]} already`, 'Click here to open it.');
    else notify('', `${question.name} goes to ${NAMES[to]}`, `${mine ? 'Leave the browser open until it is there.' : 'Google fetches it for you.'} The icon of Ferry shows how far it is.`);
  } catch (error) {
    await toComputer(item.id);
    notify('', `${question.name} stays on this computer`, error.message.replace(/^./, (letter) => letter.toUpperCase()).replace(/\.?$/, '.'));
  }
}

async function askAbout(id) {
  const { left = 0, top = 0, width = 1280 } = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => ({}));
  const window = { url: `ask.html#${id}`, type: 'popup', width: 520, height: 730 };
  const box = await chrome.windows.create({ ...window, left: Math.max(0, Math.round(left + (width - 520) / 2)), top: Math.max(0, top + 30) })
    .catch(() => chrome.windows.create(window)); // Chrome refuses a place outside of the screen
  await chrome.storage.session.set({ [`window:${box.id}`]: id });
}

// A closed window means: go on as if Ferry were not there.
chrome.windows.onRemoved.addListener(async (box) => {
  const { [`window:${box}`]: id } = await chrome.storage.session.get(`window:${box}`);
  if (id === undefined) return;
  await chrome.storage.session.remove(`window:${box}`);
  await toComputer(id);
});

const answered = new Set(); // the button and the window that closes after it both say so
async function toComputer(id, name) {
  if (answered.has(id)) return;
  answered.add(id);
  const suggest = waiting.get(id), { [`ask:${id}`]: question } = await chrome.storage.session.get(`ask:${id}`);
  if (!suggest && !question) return;
  waiting.delete(id);
  await chrome.storage.session.remove(`ask:${id}`);
  await letGo(id, suggest);
  const why = await inParts(id, name ?? question.name).catch(({ message }) => message);
  if (why === null) return;
  if (question) await chrome.downloads.resume(id).catch(() => {}); // it was paused for the question
  if (why) await chrome.storage.session.set({ [`alone:${id}`]: why }); // the list shows it
}

// The browser alone brings programs, because it checks them more closely if it knows where they come from.
const PROGRAM = /\.(apk|appinstaller|appx(bundle)?|bat|cmd|com|crx|deb|dll|dmg|exe|jar|js|msi|msix(bundle)?|pkg|ps1|reg|rpm|run|scr|sh|vbs)$/i;

// Brings a large file in several parts at once, and then gives null. Otherwise the browser goes on alone, and the answer is the reason, or '' for a file that nobody expects in parts.
async function inParts(id, name) {
  const [{ url, finalUrl = url, referrer, totalBytes, incognito, byExtensionId }] = await chrome.downloads.search({ id });
  if (totalBytes < LARGE || incognito || !/^https?:/.test(finalUrl) || (byExtensionId && byExtensionId !== chrome.runtime.id)) return '';
  if (!(await isFast())) return 'off';
  if (PROGRAM.test(name)) return 'the browser checks programs itself';
  if (finalUrl.startsWith('http:') && referrer?.startsWith('https:')) return 'the link is not secure, so the browser checks it itself';

  // The browser checks the address and then chooses the place.
  let item;
  for (const end = Date.now() + 5000; !item?.filename; await new Promise((done) => { setTimeout(done, 100); })) {
    [item] = await chrome.downloads.search({ id });
    if (item?.state !== 'in_progress') return '';
    if (Date.now() > end) return 'the browser asks you for the place itself';
  }
  if (item.danger !== 'safe') return 'the browser checks this file itself';
  const { id: job, why } = await parts({ part: 'begin', url: finalUrl, source: url, name, size: totalBytes, folder: item.filename.replace(/[\\/][^\\/]*$/, '') });
  if (!job) return why;
  [item] = await chrome.downloads.search({ id });
  if (item?.state !== 'in_progress') { // the browser was faster, or somebody cancelled it
    await parts({ part: 'cancel', id: job });
    return '';
  }
  await drop(id);
  if (!(await chrome.runtime.getContexts({ contextTypes: ['POPUP'] })).length) {
    chrome.action.openPopup().catch(() => notify('', `${name} comes in several parts`, 'The icon of Ferry shows how far it is.'));
  }
  return null;
}

// Ends the download of Chrome, because somebody else brings the file.
async function drop(id) {
  await chrome.downloads.cancel(id).catch(() => {});
  await chrome.downloads.removeFile(id).catch(() => {}); // Chrome waits 15 seconds for an answer and then saves a file that is complete already
  waiting.delete(id);
  await chrome.downloads.erase({ id });
}

async function toDrive(id, to) {
  const { [`ask:${id}`]: question } = await chrome.storage.session.get(`ask:${id}`);
  if (!question) throw new Refused('This download has ended already');
  const [now = {}] = await chrome.downloads.search({ id }); // a small file may be complete by now, and then its size is known
  const file = { ...question, size: Math.max(question.size, sizeOf(now)) };
  const job = await byGoogle(to, () => hand(to, file)) ?? await carry(to, file);
  await chrome.storage.session.remove(`ask:${id}`);
  await drop(id);
  return job;
}

// Lets Google do the work, if somebody has turned that on. If Google cannot, because a site gives the file only to this browser for example,
// this gives nothing, and this computer does it.
async function byGoogle(to, work) {
  if (!(await settings()).url) return null;
  try {
    await sameAccount();
    const job = await work();
    await watch().catch(() => {}); // the file is on its way, whatever the list says now
    return job;
  } catch (error) {
    if (error.kind === 'drive' || !(await here(to))) throw error;
    await lost(error);
    return null;
  }
}

// Google wants the permission again, or another account is the first one of this browser now. This computer goes on alone.
async function lost({ kind, message }) {
  if (kind !== 'login' || !(await here('google'))) return;
  await forgetScript();
  notify('', 'Google does not do the work any more', `${message.replace(/\.?$/, '.')} From now on this computer hands your files over.`);
}

// This computer fetches the file and hands it over.
async function carry(to, { name, size, type, urls }) {
  const session = await openDrive({ to, name, size, type });
  const { id, why } = await parts({ part: 'begin', to, name, size, type, session, source: urls[0], url: urls.at(-1), whole: size < LARGE });
  if (!id) throw new Refused(why, 'source');
  return { id, mine: true };
}

// Tries the link that was clicked, and then the one that it led to. The size shows whether the site gives Google the same file.
async function hand(to, { name, size, type, urls }) {
  let reason;
  for (const url of urls) {
    try {
      const job = await start(to, url, name, size < 0 ? type : undefined);
      if (size < 0 || job.size === size) return job;
      if (!job.done) await ask('cancel', { id: job.id });
      reason = new Refused('the site gives this file only to your browser', 'source');
    } catch (error) {
      if (error.kind !== 'source') throw error;
      reason = error;
    }
  }
  throw reason;
}

// ---- While files are on their way

async function watch() {
  await chrome.alarms.create('look', { periodInMinutes: 1 });
  await look();
}

async function look() {
  if (!(await settings()).url) return [];
  const { transfers } = await ask('list').catch(async (error) => {
    await lost(error);
    throw error;
  });
  const { active = [] } = await chrome.storage.local.get('active');
  await chrome.storage.session.set({ sent: transfers }); // so that the list is there at once the next time
  const open = transfers.filter((one) => one.background && !one.done && !one.error);
  for (const one of transfers.filter(({ id }) => active.includes(id) && !open.some((other) => other.id === id))) {
    notify(one.link || one.id, one.error ? `${one.name} did not arrive` : `${one.name} is in ${NAMES[one.to]}`, one.error || 'Click here to open it.');
  }
  await chrome.storage.local.set({ active: open.map(({ id }) => id) });
  await chrome.action.setBadgeBackgroundColor({ color: '#8a3322' });
  await chrome.action.setBadgeText({ text: open.length ? String(open.length) : '' });
  if (!open.length) await chrome.alarms.clear('look');
  return transfers;
}

// A click on it opens the link, if its id is one.
function notify(id, title, message) {
  chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/128.png', title, message });
}

chrome.alarms.onAlarm.addListener(() => look().catch(() => {}));
chrome.notifications.onClicked.addListener((link) => {
  if (link.startsWith('https://')) chrome.tabs.create({ url: link });
  chrome.notifications.clear(link);
});

// A file that came in parts is complete once Chrome has put it into the folder for downloads.
chrome.downloads.onChanged.addListener(async ({ id, state }) => {
  if (!state || state.current === 'in_progress') return;
  const [item] = await chrome.downloads.search({ id });
  joined.delete(item?.url);
  wished.delete(item?.url);
  await chrome.storage.session.remove(`alone:${id}`);
  if (item?.url.startsWith(`blob:${self.origin}/`)) await parts({ part: 'saved', url: item.url, error: item.error });
});

// Goes on with the files that were not complete when Chrome was closed.
async function goOn() {
  if (await chrome.permissions.contains(EVERYWHERE)) await parts({ part: 'look' }).catch(() => {});
}
chrome.runtime.onStartup.addListener(goOn);
chrome.runtime.onInstalled.addListener(goOn);
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') chrome.runtime.openOptionsPage();
  if ((await settings()).smallest < 0) await change({ where: 'computer', smallest: 0 }); // before version 0.3 this meant: never ask
});

// ---- The windows of Ferry

const actions = {
  alive: async () => {}, // the open window calls this, so that Chrome does not stop this script while somebody thinks
  computer: ({ id }) => toComputer(id),
  drive: ({ id, to }) => toDrive(id, to),
  link: async ({ to, url }) => {
    const job = to !== 'computer' && await byGoogle(to, () => start(to, url));
    if (job) return job;
    if (to !== 'computer') wished.set(new URL(url).href, to);
    return chrome.downloads.download({ url }); // the browser finds out the name and the size, and then this is like every other download
  },
  list: () => look(),
  save: ({ url, name }) => {
    joined.set(url, name);
    return chrome.downloads.download({ url });
  },
  session: (file) => openDrive(file),
  arrived: async ({ to, name, link, error }) => notify(link ?? '', error ? `${name} did not arrive` : `${name} is in ${NAMES[to]}`, error ? `Click the icon of Ferry to go on. The reason: ${error}.` : 'Click here to open it.'),
  cancel: async ({ id }) => {
    await ask('cancel', { id });
    return look();
  },
};

chrome.runtime.onMessage.addListener((message, sender, answer) => {
  if (sender.id !== chrome.runtime.id || !Object.hasOwn(actions, message.do)) return false;
  actions[message.do](message).then((value) => answer({ value }), (error) => answer({ error: error.message, kind: error.kind }));
  return true;
});
