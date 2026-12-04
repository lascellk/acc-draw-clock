/*
 * ACC Draw Clock — display.
 *
 * Polls the Apps Script state endpoint and counts down locally from endsAt,
 * corrected by the server clock offset, so a slow or failed poll never stops
 * or jumps the clock.
 *
 * URL options:  ?url=<exec URL>   override config.js
 *               ?demo=95          run a local 95-min demo (no server); ?warn=1 sets warning minutes,
 *                                 ?delay=10 starts it in 10 min
 *               ?night=1          force the night blackout on (for testing)
 * Keys:         F = fullscreen, 1/2 = test start/end sounds
 */
(function () {
  'use strict';

  const cfg = Object.assign({ stateUrl: '', pollMs: 5000, staleAfterMs: 30000 }, window.ACC_CONFIG || {});
  const params = new URLSearchParams(location.search);
  if (params.get('url')) cfg.stateUrl = params.get('url');
  const demo = params.has('demo');

  const $ = id => document.getElementById(id);
  const els = { logo: $('logo'), label: $('label'), clock: $('clock'), sub: $('sub'), status: $('status'), gate: $('sound-gate') };

  let state = null;        // last state received
  let offsetMs = 0;        // server clock - local clock
  const samples = [];      // recent {rtt, offset}
  let lastOkAt = 0;
  let lastRunId;           // undefined until the first state is seen (no sounds on boot)
  let lastPhase = null;

  const serverNow = () => Date.now() + offsetMs;

  // ---------------------------------------------------------------- polling

  async function poll() {
    const t0 = Date.now();
    try {
      const sep = cfg.stateUrl.includes('?') ? '&' : '?';
      const res = await fetch(cfg.stateUrl + sep + 'mode=state&from=display&_=' + t0, { cache: 'no-store' });
      const t1 = Date.now();
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const s = await res.json();
      if (typeof s.serverNow === 'number') addSample(t1 - t0, s.serverNow - (t0 + t1) / 2);
      state = s;
      lastOkAt = Date.now();
    } catch (err) {
      console.warn('Poll failed:', err);
    }
    setTimeout(poll, cfg.pollMs);
  }

  // Use the offset from the quickest recent round trip — it has the least uncertainty.
  function addSample(rtt, offset) {
    samples.push({ rtt, offset });
    if (samples.length > 8) samples.shift();
    offsetMs = samples.reduce((best, s) => (s.rtt < best.rtt ? s : best)).offset;
  }

  // ---------------------------------------------------------------- view

  function view(s, now) {
    if (!s || s.status === 'idle') return { phase: 'idle' };
    const warnMs = s.warningMin * 60000;
    if (s.status === 'paused') {
      const pre = s.startDelayMsWhenPaused > 0;
      const ms = pre ? s.startDelayMsWhenPaused : s.remainingMsWhenPaused;
      return { phase: 'paused', ms, colour: pre ? 'pre' : (ms <= warnMs ? 'warn' : 'run') };
    }
    if (now < s.startsAt) return { phase: 'pre', ms: s.startsAt - now, colour: 'pre' };
    const ms = s.endsAt - now;
    // Back to the logo once the draw has been over for clearAfterMin (the server clears it
    // too; doing it here as well keeps it on time between polls or while offline).
    const clearMin = s.clearAfterMin != null ? s.clearAfterMin : 25;
    if (clearMin > 0 && -ms >= clearMin * 60000) return { phase: 'idle' };
    if (ms <= 0) return { phase: 'over', ms: 0, overMs: -ms, colour: 'over' };
    if (ms <= warnMs) return { phase: 'warn', ms, colour: 'warn' };
    return { phase: 'run', ms, colour: 'run' };
  }

  function fmt(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(total / 60), s = total % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function timeOfDay(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function render() {
    const now = serverNow();
    const v = view(state, now);
    let label = state && state.label ? state.label : '';
    let clock, sub = '';

    switch (v.phase) {
      case 'idle':
        // The logo carries the club name; fall back to text if it failed to load.
        label = logoOk() ? '' : 'Almonte Curling Club';
        clock = timeOfDay(now).replace(/\s?[AP]M$/i, '');
        break;
      case 'pre':
        clock = fmt(v.ms);
        sub = [label, 'starts ' + timeOfDay(state.startsAt)].filter(Boolean).join(' · ');
        label = 'Draw starts in:';
        break;
      case 'paused':
        clock = fmt(v.ms);
        sub = 'Paused';
        if (v.colour === 'pre') {     // paused before the start
          sub = [label, 'Paused'].filter(Boolean).join(' · ');
          label = 'Draw starts in:';
        }
        break;
      case 'over':
        clock = '00:00';
        sub = "Time's up · +" + fmt(v.overMs).replace(/^0/, '');
        break;
      default:
        clock = fmt(v.ms);
        sub = 'Ends ' + timeOfDay(state.endsAt);
    }

    document.body.className = v.phase === 'idle' ? 'idle' + (logoOk() ? ' has-logo' : '') + (isNight(now) ? ' night' : '')
      : v.colour + (v.phase === 'paused' ? ' paused' : '');
    setText(els.label, label);
    setText(els.sub, sub);
    setText(els.clock, clock);
    fitClock(clock);
    setText(els.status, statusText());
    updateSoundGate();

    if (state) handleSounds(v, now);
  }

  // Night blackout: the screen goes black between blackoutFrom and blackoutTo (local time, "HH:MM")
  // while no draw is on the clock. Any draw, even a delayed one, shows normally. The hours come
  // from the server so they can change without updating the Pi; the defaults cover offline starts.
  const forceNight = params.get('night') === '1';
  function isNight(now) {
    if (forceNight) return true;
    const from = hhmm(state && state.blackoutFrom, 23 * 60);
    const to = hhmm(state && state.blackoutTo, 8 * 60);
    if (from === to) return false;          // same time = blackout off
    const d = new Date(now);
    const m = d.getHours() * 60 + d.getMinutes();
    return from < to ? m >= from && m < to : m >= from || m < to;
  }
  function hhmm(text, fallback) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(text || '');
    return match ? Number(match[1]) * 60 + Number(match[2]) : fallback;
  }

  function setText(el, text) {
    if (el.textContent === text) return false;
    el.textContent = text;
    return true;
  }

  const logoOk = () => els.logo.complete && els.logo.naturalWidth > 0;

  // Scale the digits to fill the screen; only re-measured when the text length, window size or layout changes.
  // With the logo showing, the time of day gets the smaller space below it.
  let fitKey = '';
  function fitClock(text) {
    const cls = document.body.classList;
    const maxH = cls.contains('has-logo') ? 0.25 : cls.contains('pre') ? 0.4 : 0.62;
    const key = text.length + 'x' + innerWidth + 'x' + innerHeight + 'x' + maxH;
    if (key === fitKey) return;
    fitKey = key;
    els.clock.style.fontSize = '100px';
    const scale = Math.min((innerWidth * 0.94) / els.clock.offsetWidth, (innerHeight * maxH) / els.clock.offsetHeight);
    els.clock.style.fontSize = Math.floor(100 * scale) + 'px';
  }
  addEventListener('resize', () => { fitKey = ''; fitClock(els.clock.textContent); });

  function statusText() {
    if (demo) return 'Demo mode';
    if (!cfg.stateUrl) return 'Not configured — set stateUrl in config.js';
    if (!lastOkAt) return 'Connecting…';
    const age = Date.now() - lastOkAt;
    if (age > cfg.staleAfterMs) return '⚠ Offline — last update ' + Math.round(age / 60000) + ' min ago';
    return buzzerOn() ? '' : 'Buzzer off';
  }

  // Buzzer is on unless the control page has switched it off.
  const buzzerOn = () => !state || state.buzzer !== false;

  // ---------------------------------------------------------------- sounds

  const live = p => p === 'run' || p === 'warn';

  // Sounds fire on phase changes seen by this display, so rebooting mid-draw stays quiet.
  function handleSounds(v, now) {
    const runId = state.status === 'idle' ? null : state.runId;
    const phase = v.phase;
    const buzz = name => { if (buzzerOn()) play(name); };
    if (lastRunId !== undefined) {
      if (runId !== lastRunId) {
        if (runId && live(phase) && now - state.startsAt < 15000) buzz('start');
      } else if (phase !== lastPhase) {
        // No sound at the warning: curlers could take it for time-up. The screen still turns yellow.
        if (lastPhase === 'pre' && live(phase)) buzz('start');
        else if (live(lastPhase) && phase === 'over') buzz('end');
      }
    }
    lastRunId = runId;
    lastPhase = phase;
  }

  // Drop start.mp3 / end.mp3 into display/sounds/ to replace the built-in tones.
  const SOUND_FILES = { start: 'sounds/start.mp3', end: 'sounds/end.mp3' };

  // [frequency Hz, start s, duration s]. Pitched high (1-2 kHz plus harmonics) to carry
  // through small TV speakers and rink noise. Time-up is 4 blasts, not a fire alarm's 3.
  const TONES = {
    start: [[1500, 0, 0.3], [2000, 0.4, 0.8]],
    end:   [0, 1.4, 2.8, 4.2].map(at => [1000, at, 1.0]),
  };
  const TONE_GAIN = 0.9;

  function play(name) {
    const audio = new Audio(SOUND_FILES[name]);
    let fellBack = false;
    const fallback = () => { if (!fellBack) { fellBack = true; tone(name); } };
    audio.addEventListener('error', fallback);
    audio.play().catch(fallback);
  }

  let ctx = null;
  function audioCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!ctx && AC) ctx = new AC();
    return ctx;
  }

  function tone(name) {
    const c = audioCtx();
    if (!c) return;
    const t0 = c.currentTime + 0.05;
    for (const [freq, at, dur] of TONES[name]) {
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = name === 'end' ? 'sawtooth' : 'square';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t0 + at);
      gain.gain.linearRampToValueAtTime(TONE_GAIN, t0 + at + 0.02);
      gain.gain.setValueAtTime(TONE_GAIN, t0 + at + dur - 0.05);
      gain.gain.linearRampToValueAtTime(0, t0 + at + dur);
      osc.connect(gain).connect(c.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + dur + 0.05);
    }
  }

  // Browsers without the autoplay flag need one click before sound works.
  function updateSoundGate() {
    const c = audioCtx();
    els.gate.hidden = !c || c.state === 'running' || !buzzerOn();
  }
  function unlockAudio() {
    const c = audioCtx();
    if (c) c.resume().then(updateSoundGate);
  }
  document.addEventListener('click', unlockAudio);

  document.addEventListener('keydown', e => {
    unlockAudio();
    const k = e.key.toLowerCase();
    if (k === 'f') {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen().catch(() => {});
    } else if (k === '1') play('start');
    else if (k === '2') play('end');
  });

  // ---------------------------------------------------------------- boot

  if (demo) {
    const minutes = parseFloat(params.get('demo')) || 95;
    const startsAt = Date.now() + 3000 + (parseFloat(params.get('delay')) || 0) * 60000;
    state = {
      status: 'running', label: 'Demo — ' + minutes + ' min',
      startsAt, endsAt: startsAt + minutes * 60000,
      warningMin: params.has('warn') ? parseFloat(params.get('warn')) : 15,
      runId: 'demo', serverNow: Date.now(),
    };
  } else if (cfg.stateUrl) {
    poll();
  }

  render();
  setInterval(render, 200);
})();
