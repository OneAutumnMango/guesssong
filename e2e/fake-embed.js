// Stands in for https://open.spotify.com/embed/iframe-api/v1. No sound: it only reports what the real
// embed would. The fixtures set window.__embedMode before this script:
//   ok      - play starts playing
//   blocked - ready, but stays paused until __embed.tap() (autoplay refused)
//   never   - no ready and no updates
(() => {
  const DURATION = 180000;
  const listeners = {};
  let paused = true, position = 0;
  const embed = window.__embed = {
    mode: window.__embedMode || 'ok',
    calls: [], // controller method names, in call order
    uri: null,
    tap() { paused ? start(position, true) : pause(); }, // the user presses the embed's own play/pause button
  };
  let allowed = false; // blocked mode: the user has tapped

  function emit(name, data) {
    if (embed.mode === 'never') return;
    // a microtask, not a timer, so page.clock cannot hold it back
    queueMicrotask(() => { for (const f of listeners[name] || []) f({ data }); });
  }
  const update = () => emit('playback_update', { isPaused: paused, isBuffering: false, position, duration: DURATION, playingURI: embed.uri });
  function start(from, tapped) {
    if (tapped) allowed = true;
    position = from;
    paused = embed.mode === 'never' || (embed.mode === 'blocked' && !allowed);
    update();
  }
  function pause() { paused = true; update(); }

  const controller = {
    addListener(name, f) { (listeners[name] ||= []).push(f); },
    play() { embed.calls.push('play'); start(0); },
    resume() { embed.calls.push('resume'); start(position); },
    pause() { embed.calls.push('pause'); pause(); },
    togglePlay() { embed.calls.push('togglePlay'); paused ? start(position) : pause(); },
    seek(seconds) { embed.calls.push('seek'); position = seconds * 1000; update(); },
    loadUri(uri) { embed.calls.push('loadUri'); embed.uri = uri; position = 0; pause(); },
  };

  window.onSpotifyIframeApiReady({
    createController(element, options, callback) {
      embed.uri = options.uri;
      queueMicrotask(() => { callback(controller); emit('ready', {}); });
    },
  });
})();
