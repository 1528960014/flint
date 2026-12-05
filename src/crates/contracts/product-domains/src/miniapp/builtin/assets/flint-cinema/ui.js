const SPEEDS = [0.75, 1.0, 1.25, 1.5, 2.0];
let speedIdx = 1;
let localUrl = null;

function currentUrl() {
  const input = document.getElementById('cinema-url');
  return (input?.value || '').trim();
}

function openPip(urlOverride) {
  const target = (urlOverride || currentUrl() || '').trim();
  return window.sparkSurface?.openPip({
    title: 'Flint Cinema · PiP',
    url: target || undefined,
    corner: 'br',
  });
}

function openNativeMedia(urlOverride) {
  const target = (urlOverride || currentUrl() || '').trim();
  if (!target) return Promise.resolve({ ok: false, error: 'URL is empty' });
  return window.sparkSurface?.openMedia(target, 'Flint Cinema');
}

function boot() {
  const video = document.getElementById('cinema-video');
  const empty = document.getElementById('cinema-empty');
  const speedBtn = document.getElementById('btn-speed');

  document.getElementById('btn-pip')?.addEventListener('click', () => {
    void openPip();
  });
  document.getElementById('btn-media')?.addEventListener('click', () => {
    void openNativeMedia();
  });
  document.getElementById('btn-tile')?.addEventListener('click', () => {
    window.sparkSurface?.mountTile({ title: 'Flint Cinema' }).catch(() => {});
  });
  document.getElementById('video-file')?.addEventListener('change', (ev) => {
    const file = ev.target?.files?.[0];
    if (!file || !video) return;
    if (localUrl) URL.revokeObjectURL(localUrl);
    localUrl = URL.createObjectURL(file);
    video.src = localUrl;
    video.hidden = false;
    if (empty) empty.hidden = true;
    video.playbackRate = SPEEDS[speedIdx];
    video.play().catch(() => {});
  });
  speedBtn?.addEventListener('click', () => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    const rate = SPEEDS[speedIdx];
    if (video) video.playbackRate = rate;
    speedBtn.textContent = `倍速 ${rate.toFixed(2).replace(/0$/, '')}x`;
  });
  document.querySelectorAll('[data-snap]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const corner = btn.getAttribute('data-snap') || 'br';
      window.sparkSurface?.snapPip(corner).catch(() => {});
    });
  });

  window.sparkAgentTools?.register({
    appId: 'builtin-flint-cinema',
    observe: () => ({
      url: currentUrl(),
      hasLocalVideo: Boolean(localUrl),
      playbackRate: SPEEDS[speedIdx],
    }),
    tools: {
      'cinema.openUrl': (p) => (p?.pip ? openPip(p.url) : openNativeMedia(p?.url)),
      'cinema.openPip': (p) => openPip(p?.url),
      'cinema.snapPip': (p) => window.sparkSurface?.snapPip(p?.corner || 'br'),
    },
  });
}

boot();
