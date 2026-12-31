// Talks to Google Drive, to OneDrive and to the Ferry script at Google. The logins stay in this browser.

export const NAMES = { computer: 'This computer', google: 'Google Drive', onedrive: 'OneDrive' };
export const VERSION = 1;

const DEFAULTS = {
  google: '', onedrive: '', // the names of your accounts; the logins themselves are only in the memory of the browser
  first: true, // whether this Google account is the first one of the browser, because Google runs the script only for that one
  // The script behind “Let Google do the work”. Google runs it as whoever is signed in, in their own account.
  shared: 'https://script.google.com/macros/s/AKfycbxd6JQ7plAeQea65gk2MwSidxyH-pvcDavi0n7w8XKHeNRzE3anNznFzfbQQIEjqWTp/exec',
  url: '', key: '', account: '', // the script in use, the key if somebody connected one of their own before version 0.4, and whose Drive gets the files
  where: 'ask', // where a download goes: ask, google, onedrive or computer
  smallest: 0, // smaller files than this many bytes stay on the computer
  fast: false, // whether large files for this computer come in several parts at once
  // Google sends you back to a page of mine, which hands the answer over to this extension.
  drive: { app: '464627618941-kn7v3unatdbggvvgangch898ui8r7lit.apps.googleusercontent.com', login: 'https://accounts.google.com/o/oauth2/v2/auth', back: 'https://massnaijaz.xyz/ferry/connect/', api: 'https://www.googleapis.com/' },
  microsoft: { app: 'b2c6726d-29bd-4c21-8277-3461732e23f1', login: 'https://login.microsoftonline.com/common/oauth2/v2.0/', drive: 'https://graph.microsoft.com/v1.0/me/drive/' },
};
const SCOPES = {
  google: 'https://www.googleapis.com/auth/drive.file', // only the files that Ferry itself puts there
  onedrive: 'Files.ReadWrite.AppFolder offline_access openid profile', // only the folder Apps/Ferry, and the name of the account
};

export const settings = () => chrome.storage.local.get(DEFAULTS);
export const change = (some) => chrome.storage.local.set(some);

// Whether this computer can fetch files and hand them over to a drive.
export const here = async (to) => !!(await settings())[to] && chrome.permissions.contains(EVERYWHERE);

// Each drive works alone, with an account of its own. The script at Google can bring files to both.
export async function drives() {
  const { url, onedrive } = await settings();
  return { google: !!url || await here('google'), onedrive: !!onedrive && (!!url || await here('onedrive')) };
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

// ---- Files that this computer fetches itself, large ones in several parts at once
export const EVERYWHERE = { origins: ['*://*/*'] }; // Chrome has no smaller permission for this
export const LARGE = 10 * 1024 ** 2;
export const isFast = async () => (await settings()).fast && chrome.permissions.contains(EVERYWHERE);

// Talks to the page that nobody sees, and opens it first if need be. Only one can be open.
export async function parts(message) {
  if (!(await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length) {
    await chrome.offscreen.createDocument({ url: 'parts.html', reasons: ['WORKERS', 'BLOBS'], justification: 'Fetches a download, in several parts at once if it is large, and saves it or hands it over to a drive.' }).catch(() => {});
  }
  return chrome.runtime.sendMessage(message);
}

// ---- The script at Google

export async function ask(action, more = {}, { url, key } = {}) {
  const known = await settings();
  if (!url) ({ url, key } = known);
  if (!url) throw new Refused('Google does not do the work for Ferry. Open the settings of Ferry');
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
    if (shared) throw new Refused('Google needs your permission again. Open the settings of Ferry', 'login');
    throw new Refused('Google shows a page instead of the answer of the script');
  }
  if ('kind' in answer) throw new Refused(answer.error, answer.kind);
  return answer;
}

// Opens the shared script. Google asks who you are and whether Ferry may work for you, and from then on the script answers.
export async function connectScript() {
  const { shared, google } = await settings();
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
  if (answer.version !== VERSION) throw new Refused('This script is from another version of Ferry');
  if (google && answer.account !== google) throw new Refused(`Google does this only for the first account of this browser, and that is ${answer.account}. Files for ${google} go through this computer`);
  await change({ url: shared, key: '', account: answer.account ?? '' });
}

// Google runs the script as the first account of the browser, and by now that may be another one. Then the file would go to the wrong Drive.
export async function sameAccount() {
  const { url, shared, account } = await settings();
  const now = url === shared && account && (await ask('hello')).account;
  if (now && now !== account) throw new Refused(`The first Google account of this browser is ${now} now, and not ${account}`, 'login');
}

export async function forgetScript() {
  await change({ url: '', key: '', account: '', active: [] });
  await chrome.storage.session.remove('sent');
  await chrome.alarms.clear('look');
  await chrome.action.setBadgeText({ text: '' });
}

// The script stops everything, deletes what it knows about you and gives its permission back.
export async function leaveScript() {
  const { url, shared } = await settings();
  if (url === shared) {
    await ask('leave').catch((error) => {
      if (error.kind !== 'login') throw error; // otherwise the permission is gone already
    });
  }
  await forgetScript();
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

// ---- The logins. They are only in the memory of the browser

// Opens a sign-in page. You choose the account there, also if the browser is signed in with another one. Later Ferry asks for the same one without a question.
async function visit(page, known, form) {
  const interactive = known === undefined, state = `${chrome.runtime.id}.${crypto.randomUUID()}`;
  const who = interactive ? { prompt: 'select_account' } : { prompt: 'none', ...(typeof known === 'string' && { login_hint: known }) };
  const url = `${page}?${new URLSearchParams({ ...form, ...who, state })}`;
  const back = await chrome.identity.launchWebAuthFlow({ url, interactive, abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 20000 }).catch(() => 'about:blank');
  const { hash, search } = new URL(back), answer = new URLSearchParams(hash.slice(1) || search);
  return answer.get('state') === state ? answer : new URLSearchParams();
}

const ended = (company) => new Refused(`Your login at ${company} has ended. Open the settings of Ferry and sign in again`, 'drive');

export const signIn = {
  async google(interactive = true) {
    const { drive, google: known, account } = await settings();
    const answer = await visit(drive.login, interactive ? undefined : known, { client_id: drive.app, response_type: 'token', redirect_uri: drive.back, scope: SCOPES.google });
    const token = answer.get('access_token');
    if (!token) throw interactive ? new Refused('Ferry does not have your permission at Google') : ended('Google');
    if (!(answer.get('scope') ?? SCOPES.google).includes(SCOPES.google)) throw new Refused('Ferry needs the permission for the files that it puts into your Drive. Press the button again and allow it');
    const { user: { emailAddress: name } } = await (await google('drive/v3/about?fields=user', { token })).json();
    if (!interactive && name !== known) throw ended('Google');
    const login = { access: token, until: Date.now() + answer.get('expires_in') * 1000 };
    await chrome.storage.session.set({ google: login });
    if (account && account !== name) await forgetScript(); // it works for another account
    await change({ google: name, first: (answer.get('authuser') ?? '0') === '0' });
    return login;
  },
  async onedrive(interactive = true) {
    const { microsoft, onedrive } = await settings();
    const verifier = code(crypto.getRandomValues(new Uint8Array(32))), redirect = chrome.identity.getRedirectURL();
    const challenge = code(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const form = { client_id: microsoft.app, response_type: 'code', redirect_uri: redirect, scope: SCOPES.onedrive, code_challenge: challenge, code_challenge_method: 'S256' };
    const answer = await visit(`${microsoft.login}authorize`, interactive ? undefined : onedrive, form);
    if (!answer.get('code')) throw interactive ? new Refused(answer.get('error_description') || 'You are not signed in to Microsoft') : ended('Microsoft');
    return keep(await token({ grant_type: 'authorization_code', code: answer.get('code'), redirect_uri: redirect, code_verifier: verifier }));
  },
};

// Only this browser forgets the account.
export async function signOut(to) {
  const { where } = await settings();
  if (to === 'google') await forgetScript();
  await chrome.storage.session.remove(to);
  await change({ [to]: '', where: where === to ? 'ask' : where });
}

// A login lasts an hour or a day, and ends with the browser. While you are signed in at Google or Microsoft, there is a new one without a question.
export async function access(to) {
  const { [to]: login } = await chrome.storage.session.get(to);
  if (login?.until > Date.now() + 60000) return login.access;
  const renewed = login?.refresh ? token({ grant_type: 'refresh_token', refresh_token: login.refresh }).then(keep) : Promise.reject();
  return (await renewed.catch(() => signIn[to](false))).access;
}

const reach = (company, url, options) => fetch(url, { credentials: 'omit', ...options }).catch(() => { throw new Refused(`There is no connection to ${company}`, 'retry'); });

// ---- Uploads. Each drive gives an address that takes only this one file, so the page that sends it needs no login

// Opens an upload and gives its address. This shows at once whether the login still works and whether there is room. Without a size it looks only at the login.
export async function openDrive({ to, ...file }) {
  if (file.size < 0) return void await access(to);
  return to === 'google' ? openGoogle(file) : openOneDrive(file);
}

const FULL = (to) => new Refused(`Your ${NAMES[to]} has less space left than the file needs`, 'drive');

async function google(path, { body, headers, token } = {}) {
  const { drive } = await settings();
  const response = await reach('Google', drive.api + path, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { Authorization: `Bearer ${token ?? await access('google')}`, 'Content-Type': 'application/json', ...headers },
  });
  if (response.ok) return response;
  if (response.status === 401) await chrome.storage.session.remove('google'); // the next time Ferry asks for a new login
  const { error } = await response.json().catch(() => ({}));
  if (error?.errors?.[0]?.reason === 'storageQuotaExceeded') throw FULL('google');
  throw new Refused(`Google says: ${error?.message ?? `error ${response.status}`}`, 'drive');
}

// The folder “Ferry”, which the script uses too. One question after the other, so that two files at once do not make two folders.
let folder = Promise.resolve();
const FOLDER = 'application/vnd.google-apps.folder';
async function findFolder() {
  const { files: [found] } = await (await google(`drive/v3/files?${new URLSearchParams({ q: `name = 'Ferry' and mimeType = '${FOLDER}' and trashed = false`, orderBy: 'createdTime', fields: 'files(id)' })}`)).json();
  return (found ?? await (await google('drive/v3/files?fields=id', { body: { name: 'Ferry', mimeType: FOLDER } })).json()).id;
}

async function openGoogle({ name, size: fileSize, type }) {
  const { storageQuota: { limit, usage } } = await (await google('drive/v3/about?fields=storageQuota')).json();
  if (limit - usage < fileSize) throw FULL('google'); // some accounts have no limit
  folder = folder.then(findFolder, findFolder);
  const response = await google('upload/drive/v3/files?uploadType=resumable&fields=id,size,webViewLink', {
    body: { name, parents: [await folder] }, headers: { 'X-Upload-Content-Length': String(fileSize), 'X-Upload-Content-Type': type || 'application/octet-stream' },
  });
  return response.headers.get('Location');
}

const code = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

async function token(form) {
  const { microsoft } = await settings();
  const response = await reach('Microsoft', `${microsoft.login}token`, { method: 'POST', body: new URLSearchParams({ client_id: microsoft.app, scope: SCOPES.onedrive, ...form }) });
  const answer = await response.json();
  if (!response.ok) throw new Refused(`Microsoft says: ${(answer.error_description || answer.error).split(/[\r\n]/)[0]}`, 'drive');
  return answer;
}

async function keep({ access_token: fresh, refresh_token: refresh, expires_in: seconds, id_token: card }) {
  const { onedrive: old } = await chrome.storage.session.get('onedrive'), { onedrive: known } = await settings();
  const login = { access: fresh, refresh: refresh || old?.refresh, until: Date.now() + seconds * 1000 };
  await chrome.storage.session.set({ onedrive: login });
  const name = card && JSON.parse(atob(card.split('.')[1].replaceAll('-', '+').replaceAll('_', '/'))).preferred_username;
  await change({ onedrive: name || known || true });
  return login;
}

async function graph(path, body) {
  const { microsoft, onedrive } = await settings();
  if (!onedrive) throw new Refused('Ferry is not connected to Microsoft. Open the settings of Ferry', 'drive');
  const response = await reach('Microsoft', microsoft.drive + path, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { Authorization: `Bearer ${await access('onedrive')}`, 'Content-Type': 'application/json' },
  });
  const answer = await response.json().catch(() => ({}));
  if (response.status === 401) await chrome.storage.session.remove('onedrive');
  if (!response.ok) throw Object.assign(new Refused(`Microsoft says: ${answer.error?.message ?? `error ${response.status}`}`, 'drive'), { status: response.status });
  return answer;
}

async function inOneDrive(id) {
  return graph(`items/${encodeURIComponent(id)}`).then((file) => !file.deleted, (error) => {
    if (error.status === 404) return false;
    throw error;
  });
}

async function openOneDrive({ name, folder: inside = '', size: fileSize }) {
  const path = [...inside.split('/').slice(1), name].map((part) => encodeURIComponent(part.replace(/["*:<>?\\|%]/g, '_').trim())).join('/'); // OneDrive makes %25 out of a %
  const item = { '@microsoft.graph.conflictBehavior': 'rename' }, open = (more) => graph(`special/approot:/${path}:/createUploadSession`, { item: { ...item, ...more } });
  const { uploadUrl } = await open({ fileSize }).catch((error) => {
    if (error.status === 507) throw FULL('onedrive');
    if (error.status === 400) return open({}); // accounts of a company or a school do not know the size
    throw error;
  });
  return uploadUrl;
}
