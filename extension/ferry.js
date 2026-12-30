// Talks to the Ferry script at Google and to OneDrive. The logins stay in this browser.

export const NAMES = { computer: 'This computer', google: 'Google Drive', onedrive: 'OneDrive' };
export const VERSION = 1;

const SCRIPT = /^https:\/\/script\.google\.com\/(?:a\/)?macros\/(?:[\w.-]+\/)?s\/[\w-]+\/exec$/;
const DEFAULTS = {
  // The script behind the button “Connect Google”. Google runs it as whoever is signed in, in their own account.
  shared: 'https://script.google.com/macros/s/AKfycbxd6JQ7plAeQea65gk2MwSidxyH-pvcDavi0n7w8XKHeNRzE3anNznFzfbQQIEjqWTp/exec',
  url: '', key: '', account: '', // the script in use, the key if it is one of your own, and whose Drive gets the files
  onedrive: false, // whether you have signed in to Microsoft; the login itself is only in the memory of Chrome
  where: 'ask', // where a download goes: ask, google, onedrive or computer
  smallest: 0, // smaller files than this many bytes stay on the computer
  fast: false, // whether large files for this computer come in several parts at once
  microsoft: { app: 'b2c6726d-29bd-4c21-8277-3461732e23f1', login: 'https://login.microsoftonline.com/common/oauth2/v2.0/', drive: 'https://graph.microsoft.com/v1.0/me/drive/' },
};
const SCOPE = 'Files.ReadWrite.AppFolder offline_access'; // only the folder Apps/Ferry

export const settings = () => chrome.storage.local.get(DEFAULTS);
export const change = (some) => chrome.storage.local.set(some);

export async function drives() {
  const { url, onedrive } = await settings();
  return { google: !!url, onedrive: !!url && !!onedrive }; // the script does the work for OneDrive too
}

export function size(bytes) {
  if (!(bytes >= 0)) return '';
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'], step = bytes < 1 ? 0 : Math.min(4, Math.floor(Math.log2(bytes) / 10)), shown = bytes / 1024 ** step;
  return `${step ? shown.toFixed(shown < 10 ? 2 : shown < 100 ? 1 : 0) : shown} ${units[step]}`;
}

export class Refused extends Error {
  constructor(message, kind = 'script') {
    super(message);
    this.kind = kind;
  }
}

// ---- Files for this computer that come in several parts at once
export const EVERYWHERE = { origins: ['*://*/*'] }; // Chrome has no smaller permission for this
export const LARGE = 10 * 1024 ** 2;
export const isFast = async () => (await settings()).fast && chrome.permissions.contains(EVERYWHERE);

// Talks to the page that nobody sees, and opens it first if need be. Only one can be open.
export async function parts(message) {
  if (!(await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length) {
    await chrome.offscreen.createDocument({ url: 'parts.html', reasons: ['WORKERS', 'BLOBS'], justification: 'Fetches a download in several parts at once and joins them.' }).catch(() => {});
  }
  return chrome.runtime.sendMessage(message);
}

// ---- The script at Google

export async function ask(action, more = {}, { url, key } = {}) {
  const known = await settings();
  if (!url) ({ url, key } = known);
  if (!url) throw new Refused('Ferry is not connected to Google yet. Open the settings of Ferry');
  const shared = url === known.shared;
  let text;
  try {
    const response = await fetch(url, {
      method: 'POST', credentials: shared ? 'include' : 'omit', headers: { 'Content-Type': shared ? 'application/json' : 'text/plain' }, body: JSON.stringify({ key, action, ...more }),
    });
    if (!response.ok) throw new Refused(`Google answers with the error ${response.status}`, response.status >= 500 ? 'retry' : 'script');
    text = await response.text();
  } catch (error) {
    throw error instanceof Refused ? error : new Refused(shared ? 'Google does not answer. Are you online, and signed in to Google in this browser?' : 'There is no connection to your script', 'retry');
  }
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    if (shared) throw new Refused('Ferry needs your permission at Google again. Open the settings of Ferry and press “Connect again”', 'login');
    throw new Refused('Google shows a page instead of the answer of the script. In the deployment, “Execute as” has to be “Me” and “Who has access” has to be “Anyone”');
  }
  if (answer.kind === 'key') answer.error += '. Copy the line from the computer where Ferry works (“Copy the line” in the settings there, or “ferry setup --show”) and paste it in the settings here. If it is lost, delete the script property “key” in the Project Settings of your script, and connect again';
  if ('kind' in answer) throw new Refused(answer.error, answer.kind);
  return answer;
}

// Opens the shared script. Google asks who you are and whether Ferry may work for you, and from then on the script answers.
export async function connectGoogle() {
  const { shared } = await settings();
  const hello = () => ask('hello', {}, { url: shared }).catch((error) => {
    if (error.kind !== 'login' && error.kind !== 'retry') throw error;
  });
  let answer = await hello();
  if (!answer) {
    const { id } = await chrome.tabs.create({ url: shared, openerTabId: (await chrome.tabs.getCurrent())?.id });
    for (let open = true; !answer; answer = await hello()) {
      if (!open) throw new Refused('The page of Google was closed before Ferry had your permission', 'login');
      await new Promise((done) => { setTimeout(done, 2000); });
      open = await chrome.tabs.get(id).then(() => true, () => false);
    }
    await chrome.tabs.remove(id).catch(() => {});
  }
  await use(shared, '', answer);
}

// The shared script deletes what it knows about you and gives the permission back.
export async function leaveGoogle() {
  const { url, shared } = await settings();
  if (url === shared) {
    await ask('leave').catch((error) => {
      if (error.kind !== 'login') throw error; // otherwise the permission is gone already
    });
  }
  await change({ url: '', key: '', account: '', where: 'ask', active: [] });
  await chrome.storage.session.remove('sent');
  await chrome.alarms.clear('look');
  await chrome.action.setBadgeText({ text: '' });
}

async function use(url, key, { version, account = '' }) {
  if (version !== VERSION) throw new Refused('This script is from another version of Ferry');
  await change({ url, key, account });
}

// Takes the address of a script of your own, or the longer one with a key that another computer shows.
export async function connect(text) {
  const [url, given] = text.trim().split('#');
  if (!SCRIPT.test(url)) throw new Refused('This is not the address of a web app. It looks like https://script.google.com/macros/s/.../exec');
  const old = await settings();
  const key = given || (old.url === url && old.key) || btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\W/g, '');
  await use(url, key, await ask('hello', {}, { url, key }));
}

// Hands a link over. Google goes on with it, also when this computer is off. The type is only for files whose size nobody knows:
// if Google gets something of another type, it is not the file that this browser got.
export async function start(to, url, name, type) {
  const wanted = { to, url, name, type, background: true };
  let job = await ask('start', wanted);
  if (to !== 'onedrive') return job;
  if (job.done && !(await inOneDrive(job.file.id))) { // somebody deleted the file, so send it again
    await ask('cancel', { id: job.id });
    job = await ask('start', wanted);
  }
  return job.opens ? ask('start', { ...wanted, session: await openOneDrive(job.opens) }) : job;
}

// ---- OneDrive

export async function signIn(interactive = true) {
  const { microsoft } = await settings();
  const verifier = code(crypto.getRandomValues(new Uint8Array(32))), redirect = chrome.identity.getRedirectURL();
  const challenge = code(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const page = `${microsoft.login}authorize?${new URLSearchParams({ client_id: microsoft.app, response_type: 'code', redirect_uri: redirect, scope: SCOPE, code_challenge: challenge, code_challenge_method: 'S256', ...(!interactive && { prompt: 'none' }) })}`;
  const back = await chrome.identity.launchWebAuthFlow({ url: page, interactive }).catch(() => null);
  const answer = new URL(back ?? 'about:blank').searchParams;
  if (!answer.get('code')) throw new Refused(interactive ? answer.get('error_description') || 'You are not signed in to Microsoft' : 'Your login at Microsoft has ended. Open the settings of Ferry and sign in again', 'drive');
  return keep(await token({ grant_type: 'authorization_code', code: answer.get('code'), redirect_uri: redirect, code_verifier: verifier }));
}

export async function signOut() {
  const { where } = await settings();
  await chrome.storage.session.remove('login');
  await change({ onedrive: false, where: where === 'onedrive' ? 'ask' : where });
}

const code = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

async function token(form) {
  const { microsoft } = await settings();
  const response = await fetch(`${microsoft.login}token`, { method: 'POST', body: new URLSearchParams({ client_id: microsoft.app, scope: SCOPE, ...form }) });
  const answer = await response.json();
  if (!response.ok) throw new Refused(`Microsoft says: ${(answer.error_description || answer.error).split(/[\r\n]/)[0]}`, 'drive');
  return answer;
}

async function keep(answer) {
  const { login: old } = await chrome.storage.session.get('login');
  const login = { access: answer.access_token, refresh: answer.refresh_token || old?.refresh, until: Date.now() + answer.expires_in * 1000 };
  await chrome.storage.session.set({ login });
  await change({ onedrive: true });
  return login;
}

async function graph(path, body) {
  const { microsoft, onedrive } = await settings();
  if (!onedrive) throw new Refused('Ferry is not signed in to OneDrive. Open the settings of Ferry', 'drive');
  let { login } = await chrome.storage.session.get('login');
  if (!(login?.until > Date.now() + 60000)) {
    // The login lasts a day at most and ends with Chrome. Microsoft gives a new one without a question while you are signed in there.
    const renewed = login ? token({ grant_type: 'refresh_token', refresh_token: login.refresh }).then(keep) : Promise.reject();
    login = await renewed.catch(() => signIn(false));
  }
  const response = await fetch(microsoft.drive + path, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { Authorization: `Bearer ${login.access}`, 'Content-Type': 'application/json' },
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Refused(`Microsoft says: ${answer.error?.message ?? `error ${response.status}`}`, 'drive'), { status: response.status });
  return answer;
}

async function inOneDrive(id) {
  return graph(`items/${encodeURIComponent(id)}`).then((file) => !file.deleted, (error) => {
    if (error.status === 404) return false;
    throw error;
  });
}

async function openOneDrive({ name, folder, size: fileSize }) {
  const path = [...folder.split('/').slice(1), name].map((part) => encodeURIComponent(part.replace(/["*:<>?\\|%]/g, '_').trim())).join('/'); // OneDrive makes %25 out of a %
  const item = { '@microsoft.graph.conflictBehavior': 'rename' }, open = (more) => graph(`special/approot:/${path}:/createUploadSession`, { item: { ...item, ...more } });
  const { uploadUrl } = await open({ fileSize }).catch((error) => {
    if (error.status === 507) throw new Refused('Your OneDrive has less space left than the file needs', 'drive');
    if (error.status === 400) return open({}); // accounts of a company or a school do not know the size
    throw error;
  });
  return uploadUrl;
}
