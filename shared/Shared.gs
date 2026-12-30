// The script behind the button "Connect Google" of the Chrome extension: Ferry.gs, this file and appsscript.json.
// Everybody runs it in their own Google account ("Execute as: User accessing the web app"). What it has to know about
// a transfer stays in the properties of that user, and it writes nothing to a log.
var SHARED = true;

// Google shows this page after somebody has given the permission. The extension closes it.
function page_() {
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);  // Google asks again if somebody left out one of them.
  return HtmlService.createHtmlOutput(
    '<style>:root { color-scheme: light dark } body { display: grid; place-content: center; min-height: 90vh; margin: 0; padding: 24px; ' +
    'font: 18px/1.5 system-ui, sans-serif; color: light-dark(#2b0f0a, #f6e7d2); background: light-dark(#fffaf3, #1d1210) } ' +
    'h1 { margin: 0; font-size: 34px; line-height: 1.2 } p { margin: 8px 0 0 }</style>' +
    '<h1>Ferry is connected</h1><p>You can close this page and go back to the extension.</p>'
  ).setTitle('Ferry is connected');
}

function allowed_() {
  if (ScriptApp.getAuthorizationInfo(ScriptApp.AuthMode.FULL).getAuthorizationStatus() === ScriptApp.AuthorizationStatus.REQUIRED) {
    throw stop_('login', 'Ferry does not have all permissions at Google yet');
  }
}

// The button "Disconnect": stops everything, forgets it, and gives the permission back.
function leave_() {
  jobs_().forEach(function (job) {
    try {
      cancel_(job);
    } catch (error) { /* Then the drive forgets the unfinished file by itself. */ }
  });
  unwatch_();
  store_().deleteAllProperties();
  ScriptApp.invalidateAuth();
  return {};
}
