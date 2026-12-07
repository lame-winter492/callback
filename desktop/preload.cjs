// Runs in the main window only, with Node access but isolated from the page's own scripts.
// Exposes nothing but these calls: sign in on a platform's own page, or forget that sign-in.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('callbackDesktop', {
  loginWithDiscord: () => ipcRenderer.invoke('login-with-discord'),
  loginWithReddit: (clientId) => ipcRenderer.invoke('login-with-reddit', String(clientId ?? '')),
  redditBuiltIn: () => ipcRenderer.invoke('reddit-builtin'),
  loginWithX: () => ipcRenderer.invoke('login-with-x'),
  forgetLogin: (platform) => ipcRenderer.invoke('forget-login', String(platform)),
});
