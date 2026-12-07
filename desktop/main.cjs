// Desktop shell: starts the local server inside Electron and shows it in a window.
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage, session, shell } = require('electron');

// The same technique the in-page console snippet uses, run instead inside the login window.
const TOKEN_SNIPPET = `(() => {
  try {
    let found;
    webpackChunkdiscord_app.push([[Symbol()], {}, (req) => {
      for (const m of Object.values(req.c)) {
        if (m?.exports?.default?.getToken) { found = m.exports.default.getToken(); break; }
      }
    }]);
    return found ?? null;
  } catch { return null; }
})()`;

const DISCORD_PARTITION = 'persist:discord-login';

const isDiscordUrl = (url) => {
  try {
    return new URL(url).hostname === 'discord.com' || new URL(url).hostname.endsWith('.discord.com');
  } catch {
    return false;
  }
};

/** Opens Discord's real sign-in page in its own window and reads the token once login succeeds. */
function loginWithDiscord(parent) {
  return new Promise((resolve) => {
    // A stable, on-disk session (like a browser profile) so you stay signed in between launches.
    // It lives in the app's own data folder and is wiped by "Forget my Discord login".
    const partition = DISCORD_PARTITION;
    const loginSession = session.fromPartition(partition);
    loginSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));

    const popup = new BrowserWindow({
      parent,
      modal: true,
      width: 480,
      height: 740,
      backgroundColor: '#313338',
      title: 'Log in to Discord',
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    popup.setMenu(null);
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
      loginSession.webRequest.onBeforeSendHeaders(null);
      if (!popup.isDestroyed()) popup.destroy();
    };
    // Never leave discord.com, the same rule the main window follows.
    const blockForeign = (event, url) => {
      if (!isDiscordUrl(url)) event.preventDefault();
    };
    popup.webContents.on('will-navigate', blockForeign);
    popup.webContents.on('will-redirect', blockForeign);

    // Most reliable: Discord's own page sends the signed-in user's token with every API call,
    // so read it from those requests. This does not depend on Discord's internal code layout.
    loginSession.webRequest.onBeforeSendHeaders({ urls: ['https://discord.com/api/*'] }, (details, callback) => {
      const auth = details.requestHeaders?.Authorization ?? details.requestHeaders?.authorization;
      if (auth && !/^(bot|bearer)\s/i.test(auth) && auth.length > 30 && !settled) finish({ token: auth });
      callback({ requestHeaders: details.requestHeaders });
    });

    // Fallback: dig it out of the page's own code, retrying while the app finishes loading.
    let polling = false;
    const trySnippet = async () => {
      if (polling) return;
      polling = true;
      for (let i = 0; i < 60 && !settled; i++) {
        const token = await popup.webContents.executeJavaScript(TOKEN_SNIPPET).catch(() => null);
        if (token) return finish({ token });
        await new Promise((r) => setTimeout(r, 500));
      }
      finish({ error: "Logged in, but couldn't read the token automatically. Close this and try again." });
    };
    const onNavigate = (_event, url) => {
      if (isDiscordUrl(url) && /^\/(channels|app)(\/|$)/.test(new URL(url).pathname)) trySnippet();
    };
    popup.webContents.on('did-navigate', onNavigate);
    popup.webContents.on('did-navigate-in-page', onNavigate);
    popup.on('closed', () => {
      loginSession.webRequest.onBeforeSendHeaders(null);
      finish({ cancelled: true });
    });

    popup.loadURL('https://discord.com/login');
  });
}

// ---------- Reddit: the official OAuth flow ----------
// Optional: the app ID of a Reddit app registered once for Callback itself (package.json "redditClientId").
// An installed-app ID is public by design, so shipping one lets everyone log in without making their own.
const BUILTIN_REDDIT_ID = String(require('../package.json').redditClientId ?? '').trim();
const REDDIT_PARTITION = 'persist:reddit-login';
const REDDIT_REDIRECT = 'http://localhost:65010/callback';
const isRedditUrl = (url) => {
  try {
    const host = new URL(url).hostname;
    return host === 'reddit.com' || host.endsWith('.reddit.com');
  } catch {
    return false;
  }
};

/**
 * Reddit's own sign-in and consent page, in its own window. The user approves exactly the
 * permissions listed there; Callback receives a one-hour access token, never the password.
 */
function loginWithReddit(parent, clientId) {
  return new Promise((resolve) => {
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(String(clientId ?? ''))) {
      return resolve({ error: 'That does not look like a Reddit client ID. Copy it from reddit.com/prefs/apps.' });
    }
    const loginSession = session.fromPartition(REDDIT_PARTITION);
    loginSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    const popup = new BrowserWindow({
      parent,
      modal: true,
      width: 520,
      height: 780,
      backgroundColor: '#ffffff',
      title: 'Log in to Reddit',
      webPreferences: { partition: REDDIT_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    popup.setMenu(null);
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    const state = randomUUID();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
      if (!popup.isDestroyed()) popup.destroy();
    };

    const intercept = async (event, url) => {
      if (url.startsWith(REDDIT_REDIRECT)) {
        event.preventDefault();
        const query = new URL(url).searchParams;
        if (query.get('error')) return finish(query.get('error') === 'access_denied' ? { cancelled: true } : { error: `Reddit said: ${query.get('error')}` });
        if (query.get('state') !== state || !query.get('code')) return finish({ error: 'Reddit sign-in did not match this request. Try again.' });
        try {
          const res = await fetch('https://www.reddit.com/api/v1/access_token', {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${clientId}:`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
              'User-Agent': 'desktop:app.callback:1.0 (personal cleanup tool)',
            },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              code: query.get('code'),
              redirect_uri: REDDIT_REDIRECT,
            }).toString(),
          });
          const data = await res.json();
          if (!data.access_token) return finish({ error: `Reddit did not give a token (${data.error ?? res.status}). Check the client ID and redirect URI.` });
          finish({ token: data.access_token });
        } catch {
          finish({ error: 'Could not reach Reddit.' });
        }
        return;
      }
      if (!isRedditUrl(url)) event.preventDefault();
    };
    popup.webContents.on('will-navigate', intercept);
    popup.webContents.on('will-redirect', intercept);
    popup.on('closed', () => finish({ cancelled: true }));

    const authorize = new URL('https://www.reddit.com/api/v1/authorize');
    authorize.search = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      state,
      redirect_uri: REDDIT_REDIRECT,
      duration: 'temporary',
      scope: 'identity history edit read',
    }).toString();
    popup.loadURL(authorize.toString());
  });
}

/**
 * Same idea as the Discord login: Reddit's real sign-in page in its own window. Once you are signed in,
 * the window's own session holds a web access token (the `token_v2` cookie); Callback checks it against
 * Reddit and uses it. Nothing is read from anywhere except the window you just logged in to.
 */
function loginWithRedditWeb(parent) {
  return new Promise((resolve) => {
    const loginSession = session.fromPartition(REDDIT_PARTITION);
    loginSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    const popup = new BrowserWindow({
      parent,
      modal: true,
      width: 520,
      height: 780,
      backgroundColor: '#ffffff',
      title: 'Log in to Reddit',
      webPreferences: { partition: REDDIT_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    popup.setMenu(null);
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    let settled = false;
    let checking = false;
    const timer = setInterval(() => check(), 2000);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      resolve(result);
      if (!popup.isDestroyed()) popup.destroy();
    };
    const block = (event, url) => {
      if (!isRedditUrl(url)) event.preventDefault();
    };
    popup.webContents.on('will-navigate', block);
    popup.webContents.on('will-redirect', block);

    const onLoginPage = () => {
      try {
        return /^\/(login|register|account|password)/.test(new URL(popup.webContents.getURL()).pathname);
      } catch {
        return true;
      }
    };
    const check = async () => {
      if (checking || settled || popup.isDestroyed() || onLoginPage()) return;
      checking = true;
      try {
        const [cookie] = await loginSession.cookies.get({ url: 'https://www.reddit.com', name: 'token_v2' });
        if (!cookie?.value) return;
        // A logged-out visitor also gets a token, so ask Reddit whose it is.
        const res = await fetch('https://oauth.reddit.com/api/v1/me', {
          headers: { Authorization: `Bearer ${cookie.value}`, 'User-Agent': 'desktop:app.callback:1.0 (personal cleanup tool)' },
        }).catch(() => null);
        const me = res?.ok ? await res.json().catch(() => null) : null;
        if (me?.name) finish({ token: cookie.value });
      } finally {
        checking = false;
      }
    };
    popup.webContents.on('did-navigate', check);
    popup.webContents.on('did-navigate-in-page', check);
    popup.on('closed', () => finish({ cancelled: true }));
    popup.loadURL('https://www.reddit.com/login/');
  });
}

// ---------- X: sign in on x.com, then send X's own web requests through that window's session ----------
const X_PARTITION = 'persist:x-login';
const isXUrl = (url) => {
  try {
    const host = new URL(url).hostname;
    return ['x.com', 'twitter.com'].some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
};
const xSession = () => session.fromPartition(X_PARTITION);
const xTransport = {
  base: 'https://x.com',
  fetch: (url, init) => xSession().fetch(url, { ...init, credentials: 'include' }),
  getCsrf: async () => (await xSession().cookies.get({ url: 'https://x.com', name: 'ct0' }))[0]?.value ?? null,
};

/** @param verify async () => boolean, true once X says this session is a signed-in account */
function loginWithX(parent, verify) {
  return new Promise((resolve) => {
    xSession().setPermissionRequestHandler((_contents, _permission, done) => done(false));
    const popup = new BrowserWindow({
      parent,
      modal: true,
      width: 520,
      height: 780,
      backgroundColor: '#000000',
      title: 'Log in to X',
      webPreferences: { partition: X_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    popup.setMenu(null);
    popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    let settled = false;
    let checking = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      resolve(result);
      if (!popup.isDestroyed()) popup.destroy();
    };
    const check = async () => {
      if (checking || settled) return;
      checking = true;
      try {
        const [auth] = await xSession().cookies.get({ url: 'https://x.com', name: 'auth_token' });
        if (auth && (await verify().catch(() => false))) finish({ ok: true });
      } finally {
        checking = false;
      }
    };
    const timer = setInterval(check, 2000);
    const block = (event, url) => {
      if (!isXUrl(url)) event.preventDefault();
    };
    popup.webContents.on('will-navigate', block);
    popup.webContents.on('will-redirect', block);
    popup.webContents.on('did-navigate', check);
    popup.on('closed', () => finish({ cancelled: true }));
    popup.loadURL('https://x.com/i/flow/login');
  });
}

// ---------- Telegram: the session is kept encrypted with the operating system's own protection ----------
const telegramStore = {
  file: () => path.join(app.getPath('userData'), 'telegram.session'),
  has() {
    return fs.existsSync(this.file());
  },
  async load() {
    try {
      return JSON.parse(safeStorage.decryptString(fs.readFileSync(this.file())));
    } catch {
      return null;
    }
  },
  async save(value) {
    // Never fall back to plain text: without OS encryption the login is simply not remembered.
    if (!safeStorage.isEncryptionAvailable()) return;
    fs.writeFileSync(this.file(), safeStorage.encryptString(JSON.stringify(value)));
  },
  async clear() {
    fs.rmSync(this.file(), { force: true });
  },
};

// Set only in the test build (electron-builder.test.json): fake Discord, no account needed.
const demo = require('../package.json').callbackDemo === true;

let window = null;
let origin = null;

async function createWindow() {
  window = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 880,
    minHeight: 600,
    backgroundColor: '#171615',
    title: 'Callback',
    // The app's own top bar replaces the system title bar.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#171615', symbolColor: '#b9b6b1', height: 55 },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  // The window only ever shows the local UI.
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${origin}/`)) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://discord.com/')) shell.openExternal(url);
    return { action: 'deny' };
  });
  window.on('closed', () => {
    window = null;
  });
  await window.loadURL(`${origin}/`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });

  app.whenReady().then(async () => {
    try {
      Menu.setApplicationMenu(null);
      // Only the clipboard, for the token Paste button; everything else stays denied.
      session.defaultSession.setPermissionRequestHandler((_contents, permission, done) => {
        done(permission === 'clipboard-read' || permission === 'clipboard-sanitized-write');
      });
      ipcMain.handle('login-with-discord', () => loginWithDiscord(window));
      ipcMain.handle('forget-login', async (_event, platform) => {
        const partition = { discord: DISCORD_PARTITION, reddit: REDDIT_PARTITION, x: X_PARTITION }[platform];
        if (!partition) return false;
        await session.fromPartition(partition).clearStorageData();
        return true;
      });
      ipcMain.handle('login-with-reddit', (_event, clientId) => (clientId || BUILTIN_REDDIT_ID ? loginWithReddit(window, clientId || BUILTIN_REDDIT_ID) : loginWithRedditWeb(window)));
      ipcMain.handle('reddit-builtin', () => !!BUILTIN_REDDIT_ID);
      const load = (...parts) => import(pathToFileURL(path.join(__dirname, '..', ...parts)).href);
      const server = await load('server.js');
      // The install folder is read-only once packaged, so archives go to Documents.
      const options = {
        archiveDir: path.join(app.getPath('documents'), demo ? 'Callback test archive' : 'Callback archive'),
      };
      if (demo) {
        const { createMock } = await load('test', 'mock-discord.js');
        // Every request goes to this local fake: the test build cannot reach Discord's API.
        const base = await server.listen(createMock().server, 0);
        Object.assign(options, { demo: true, apiBase: base, redditApi: `${base}/reddit` });
      }
      const pkg = require('../package.json');
      if (demo) {
        // Fakes for X and Telegram too, so the test build never touches the real services.
        const { createFakeTelegram } = await load('test', 'mock-telegram.js');
        const base = options.apiBase;
        let memory = null;
        Object.assign(options, {
          x: { base: `${base}/x`, fetch: (u, i) => fetch(u, i), getCsrf: async () => 'csrf-demo' },
          telegram: {
            factory: createFakeTelegram().factory,
            store: { has: () => !!memory, load: async () => memory, save: async (v) => (memory = v), clear: async () => (memory = null) },
          },
        });
      } else {
        const { XClient } = await load('lib', 'x.js');
        ipcMain.handle('login-with-x', () =>
          loginWithX(window, async () => !!(await new XClient({ ...xTransport, sleepFn: () => Promise.resolve() }).me())),
        );
        Object.assign(options, {
          x: xTransport,
          telegram: { apiId: pkg.telegramApiId || '', apiHash: pkg.telegramApiHash || '', store: telegramStore },
        });
      }
      const instance = server.createApp(options);
      origin = await server.listen(instance, 0);
      await createWindow();
    } catch (error) {
      dialog.showErrorBox('Callback could not start', String(error?.message ?? error));
      app.quit();
    }
  });

  // Closing the window quits: nothing keeps running in the background.
  app.on('window-all-closed', () => app.quit());
}
