// Talks to your Ferry script at Google and to OneDrive. The logins stay in this browser.

export const NAMES = { computer: 'This computer', google: 'Google Drive', onedrive: 'OneDrive' };
export const VERSION = 1;

const SCRIPT = /^https:\/\/script\.google\.com\/(?:a\/)?macros\/(?:[\w.-]+\/)?s\/[\w-]+\/exec$/;
const DEFAULTS = {
  url: '', key: '', // the script, and the key that it answers to
  onedrive: null, // the login at Microsoft
  smallest: 0, // ask only for files of this many bytes or more; -1 never asks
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

// ---- The script at Google

export async function ask(action, more = {}, { url, key } = {}) {
  if (!url) ({ url, key } = await settings());
  if (!url) throw new Refused('Ferry does not know your script yet. Open the settings of Ferry');
  let text;
  try {
    const response = await fetch(url, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key, action, ...more }) });
    if (!response.ok) throw new Refused(`Google answers with the error ${response.status}`, response.status >= 500 ? 'retry' : 'script');
    text = await response.text();
  } catch (error) {
    throw error instanceof Refused ? error : new Refused('There is no connection to your script', 'retry');
  }
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new Refused('Google shows a page instead of the answer of the script. In the deployment, “Execute as” has to be “Me” and “Who has access” has to be “Anyone”');
  }
  if (answer.kind === 'key') answer.error += '. Copy the line from the computer where Ferry works (“Copy the line” in the settings there, or “ferry setup --show”) and paste it in the settings here. If it is lost, delete the script property “key” in the Project Settings of your script, and connect again';
  if ('kind' in answer) throw new Refused(answer.error, answer.kind);
  return answer;
}

// Takes the address of a new script, or the longer one with a key that another computer shows.
export async function connect(text) {
  const [url, given] = text.trim().split('#');
  if (!SCRIPT.test(url)) throw new Refused('This is not the address of a web app. It looks like https://script.google.com/macros/s/.../exec');
  const old = await settings();
  const key = given || (old.url === url && old.key) || btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\W/g, '');
  const { version } = await ask('hello', {}, { url, key });
  if (version !== VERSION) throw new Refused('This script is from another version of Ferry. Paste the new one and deploy it again');
  await change({ url, key });
}

// Hands a link over. Google goes on with it, also when this computer is off.
export async function start(to, url, name, headers = {}) {
  const wanted = { to, url, name, headers, background: true };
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
  if (!answer.get('code')) throw new Refused(answer.get('error_description') || 'You are not signed in to Microsoft', 'drive');
  await keep(await token({ grant_type: 'authorization_code', code: answer.get('code'), redirect_uri: redirect, code_verifier: verifier }));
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
  const { onedrive } = await settings();
  const login = { access: answer.access_token, refresh: answer.refresh_token || onedrive?.refresh, until: Date.now() + answer.expires_in * 1000 };
  await change({ onedrive: login });
  return login;
}

async function graph(path, body) {
  let { microsoft, onedrive } = await settings();
  if (!onedrive) throw new Refused('Ferry is not signed in to OneDrive. Open the settings of Ferry', 'drive');
  if (onedrive.until < Date.now() + 60000) {
    onedrive = await token({ grant_type: 'refresh_token', refresh_token: onedrive.refresh }).then(keep, async () => {
      await signIn(false); // the login lasts a day, and Microsoft renews it without a question while you are signed in there
      return (await settings()).onedrive;
    });
  }
  const response = await fetch(microsoft.drive + path, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { Authorization: `Bearer ${onedrive.access}`, 'Content-Type': 'application/json' },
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
