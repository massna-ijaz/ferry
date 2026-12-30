// Catches each download, asks where it should go or sends it there at once, and tells you when it has arrived in your drive.
import { LARGE, NAMES, Refused, ask, change, drives, isFast, parts, settings, start } from './ferry.js';

const waiting = new Map(); // the downloads that wait for an answer, with the function that lets each one go on
const joined = new Map(); // the files that came in parts, with their names, until Chrome asks for them

// A server at Google cannot reach files that exist only in this browser, on this computer or in this network.
const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[|[^.]+$)|\.(local|internal|lan|home)$/i;

// Chrome says 0 when the site does not tell the size, or when it packs the file for the way.
const sizeOf = ({ totalBytes }) => (totalBytes > 0 ? totalBytes : -1);

async function placeOf(item) {
  if (item.byExtensionId || item.incognito || !/^https?:/.test(item.finalUrl || item.url)) return 'computer';
  if (PRIVATE.test(new URL(item.finalUrl || item.url).hostname)) return 'computer';
  const { where, smallest } = await settings(), ready = await drives(), size = sizeOf(item);
  if (!ready.google || (size >= 0 && size < smallest)) return 'computer';
  return where === 'onedrive' && !ready.onedrive ? 'ask' : where;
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
    const { done, link } = await toDrive(item.id, to);
    if (done) notify(link, `${question.name} is in ${NAMES[to]} already`, 'Click here to open it.');
    else notify('', `${question.name} goes to ${NAMES[to]}`, 'Google fetches it for you. The icon of Ferry shows how far it is.');
  } catch (error) {
    await toComputer(item.id);
    notify('', `${question.name} stays on this computer`, error.message.replace(/^./, (letter) => letter.toUpperCase()).replace(/\.?$/, '.'));
  }
}

async function askAbout(id) {
  const { left = 0, top = 0, width = 1280 } = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => ({}));
  const window = { url: `ask.html#${id}`, type: 'popup', width: 520, height: 690 };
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
  const [item] = await chrome.downloads.search({ id }), { id: job, why } = item ? await inParts(item, name ?? question.name) : {};
  if (!job && question) await chrome.downloads.resume(id).catch(() => {}); // it was paused for the question
  await letGo(id, suggest);
  const refusal = job ? await refusalOf(id) : why;
  if (job && !refusal) {
    await drop(id);
    if ((await chrome.runtime.getContexts({ contextTypes: ['POPUP'] })).length) return; // the list is open already
    chrome.action.openPopup().catch(() => notify('', `${name ?? question.name} comes in several parts`, 'The icon of Ferry shows how far it is.'));
    return;
  }
  if (job) {
    await parts({ part: 'cancel', id: job });
    await chrome.downloads.resume(id).catch(() => {});
  }
  if (refusal) await chrome.storage.session.set({ [`alone:${id}`]: refusal }); // the list shows it
}

// The browser alone brings programs, because it checks them more closely if it knows where they come from.
const PROGRAM = /\.(apk|appinstaller|appx(bundle)?|bat|cmd|com|crx|deb|dll|dmg|exe|jar|js|msi|msix(bundle)?|pkg|ps1|reg|rpm|run|scr|sh|vbs)$/i;

// Begins to bring a large file in several parts at once and gives the id of the job. Otherwise the browser goes on alone, and `why` says why.
async function inParts({ url, finalUrl = url, referrer, totalBytes, incognito, byExtensionId }, name) {
  if (totalBytes < LARGE || incognito || !/^https?:/.test(finalUrl) || (byExtensionId && byExtensionId !== chrome.runtime.id)) return {};
  if (!(await isFast())) return { why: 'off' };
  if (PROGRAM.test(name)) return { why: 'the browser checks programs itself' };
  if (finalUrl.startsWith('http:') && referrer?.startsWith('https:')) return { why: 'the link is not secure, so the browser checks it itself' };
  return parts({ part: 'begin', url: finalUrl, source: url, name, size: totalBytes }).catch(({ message }) => ({ why: message }));
}

// The browser checks the address and then chooses the place. If it warns, asks for a place or has the whole file already, the file is left to it.
async function refusalOf(id) {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise((done) => { setTimeout(done, 100); })) {
    const [item] = await chrome.downloads.search({ id });
    if (item?.state !== 'in_progress') return 'the browser was faster';
    if (item.filename) return item.danger === 'safe' ? '' : 'the browser checks this file itself';
  }
  return 'the browser asks you for the place itself';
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
  const job = await hand(to, { ...question, size: Math.max(question.size, sizeOf(now)) });
  await chrome.storage.session.remove(`ask:${id}`);
  await drop(id);
  await watch();
  return job;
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
  const { transfers } = await ask('list'), { active = [] } = await chrome.storage.local.get('active');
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
  await chrome.storage.session.remove(`alone:${id}`);
  if (item?.url.startsWith(`blob:${self.origin}/`)) await parts({ part: 'saved', url: item.url, error: item.error });
});

// Goes on with the files that were not complete when Chrome was closed.
async function goOn() {
  if (await isFast()) await parts({ part: 'look' }).catch(() => {});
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
    if (to === 'computer') return chrome.downloads.download({ url });
    const job = await start(to, url);
    await watch();
    return job;
  },
  list: () => look(),
  save: ({ url, name }) => {
    joined.set(url, name);
    return chrome.downloads.download({ url });
  },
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
