// The two files from dist/, attached to the newest GitHub release.
// While a link is empty its button stays switched off.
const DOWNLOADS = {
  setup: 'https://github.com/lame-winter492/callback/releases/latest/download/Callback-Setup.exe',
  portable: 'https://github.com/lame-winter492/callback/releases/latest/download/Callback.exe',
};

for (const link of document.querySelectorAll('[data-download]')) {
  const url = DOWNLOADS[link.dataset.download];
  if (url) link.href = url;
  else {
    link.setAttribute('aria-disabled', 'true');
    link.textContent = 'Not published yet';
  }
}

// ---------- the app in the hero ----------
// The app is a desktop window, so on a wide page it keeps desktop proportions and is scaled to fit.
// On a phone it gets the real width and uses its own narrow layout.
const frame = document.querySelector('.app-frame');
const demo = document.getElementById('demo');

new ResizeObserver(() => {
  const available = frame.clientWidth;
  const width = available >= 640 ? Math.max(1100, available) : available;
  const height = available >= 640 ? 700 : 600;
  const scale = available / width;
  Object.assign(demo.style, { width: `${width}px`, height: `${height}px`, transform: `scale(${scale})` });
  frame.style.height = `${height * scale}px`;
}).observe(frame);
