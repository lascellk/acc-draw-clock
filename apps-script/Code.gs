/**
 * ACC Draw Clock — Apps Script backend.
 *
 *   <exec URL>              -> control page (phone / tablet)
 *   <exec URL>?mode=state   -> JSON state for the display (read-only, open)
 *
 * Script properties (Project Settings -> Script properties), all optional:
 *   CLUB_PIN      PIN required to use the controls. Unset = controls open.
 *   WARNING_MIN   Minutes before end to switch to yellow (default 15). The warning is silent.
 *   CLEAR_AFTER_MIN  Minutes after time-up before the draw clears itself and the display
 *                 goes back to the logo (default 25; 0 = stay on "Time's up" until Stop).
 *   BLACKOUT_FROM / BLACKOUT_TO  "HH:MM" local time; the TV is black between them while no
 *                 draw is on the clock (default 23:00 to 08:00; the same time for both = off).
 *   LOG_SHEET_ID  Spreadsheet ID; every command is appended to its first sheet.
 *   SYNC_KEY      Shared secret for the ACC Bonspiel Manager (its DRAW_CLOCK_KEY), which starts and
 *                 follows bonspiel draws here. Unset = sync refused.
 *   ALERT_EMAIL   Who is emailed when the rink display stops checking in (default clubmgr@).
 *   ALERT_AFTER_MIN  Minutes of silence before that email (default 15).
 *
 * Display alert: the display tags its polls with from=display. checkDisplay (every 10 min, set up
 * by running setupDisplayAlert once from the editor) emails once when it goes quiet and again when
 * it's back.
 */

// Edit this list to change the preset buttons. warningMin is optional per preset.
// End-based draws: when time runs out, teams finish the current end and play one more,
// so minutes ≈ (ends − 1.5) × ~14.6 min per end.
const PRESETS = [
  { id: 'ends8', label: '8-End Draw', minutes: 95 },
  { id: 'ends6', label: '6-End Draw', minutes: 65 },
  { id: 'md', label: 'Mixed Doubles', minutes: 90 },
];
// The control page also has a Custom button: start with presetId 'custom' and minutes 1..MAX_CUSTOM_MIN.
const MAX_CUSTOM_MIN = 240;

const DEFAULT_WARNING_MIN = 15;
const DEFAULT_CLEAR_AFTER_MIN = 25; // 95-min draw + 25 = back to the logo 2 h after the start
const MAX_DELAY_MIN = 120;
const STATE_KEY = 'STATE';
// Buzzer off lasts for one draw only, then it's back on by itself:
//   'off:<runId>'  muted until that draw is stopped, cleared, or 1 min past time's up
//   'off:next'     switched off with no draw on the clock: mutes the next draw started
//   anything else (incl. unset, 'on') = on
const BUZZER_KEY = 'BUZZER';
const BUZZER_GRACE_MS = 60000; // stays muted through the time-up horn, then turns back on

function doGet(e) {
  const params = (e && e.parameter) || {};
  if (params.mode === 'state') {
    if (params.from === 'display') noteDisplaySeen_();
    return jsonOut_(publicState_(), params.callback);
  }
  if (params.mode === 'config') {
    return jsonOut_({ presets: PRESETS, maxCustomMin: MAX_CUSTOM_MIN, warningMin: warningDefault_(), pinRequired: Boolean(getProp_('CLUB_PIN')) }, params.callback);
  }
  const t = HtmlService.createTemplateFromFile('Control');
  t.presetsJson = JSON.stringify(PRESETS);
  t.pinRequired = Boolean(getProp_('CLUB_PIN'));
  return t.evaluate()
    .setTitle('ACC Draw Clock')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1');
}

// JSON API for the standalone control page (control/index.html). It posts {pin, cmd, arg}
// as text/plain so browsers skip the CORS preflight, which Apps Script can't answer.
// Calling this way never sends Google cookies, so phones signed in to several
// Google accounts don't hit "Sorry, unable to open the file at this time".
function doPost(e) {
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (req.cmd === 'sync') {
      return jsonOut_({ ok: true, state: sync_(req.key, req.arg || {}) });
    }
    if (req.cmd === 'verify') {
      // PIN screen: check the PIN without changing anything.
      checkPin_(req.pin);
      return jsonOut_({ ok: true, state: publicState_() });
    }
    return jsonOut_({ ok: true, state: command(req.pin, req.cmd, req.arg) });
  } catch (err) {
    return jsonOut_({ ok: false, error: err.message || String(err) });
  }
}

// ---- Called from the control page via google.script.run ----

function getState() {
  return publicState_();
}

function command(pin, cmd, arg) {
  checkPin_(pin);
  arg = arg || {};
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const now = Date.now();
    let s = loadState_();
    switch (cmd) {
      case 'start': {
        const p = arg.presetId === 'custom' ? customPreset_(arg.minutes, arg.warningMin)
          : PRESETS.find(x => x.id === arg.presetId);
        if (!p) throw new Error('Unknown preset');
        // Muted for a draw still on the clock, or for "the next draw": the new draw stays muted.
        const muted = !buzzerOn_(s, now, 0);
        const delayMin = Math.min(Math.max(Number(arg.delayMin) || 0, 0), MAX_DELAY_MIN);
        const startsAt = now + delayMin * 60000;
        s = {
          status: 'running',
          label: p.label,
          startsAt: startsAt,
          endsAt: startsAt + p.minutes * 60000,
          remainingMsWhenPaused: null,
          startDelayMsWhenPaused: null,
          warningMin: p.warningMin != null ? p.warningMin : warningDefault_(),
          runId: now,
        };
        setBuzzer_(muted ? 'off:' + s.runId : 'on');
        break;
      }
      case 'pause':
        if (s.status !== 'running') break;
        s.status = 'paused';
        s.startDelayMsWhenPaused = Math.max(0, s.startsAt - now);
        s.remainingMsWhenPaused = Math.max(0, s.endsAt - Math.max(now, s.startsAt));
        break;
      case 'resume':
        if (s.status !== 'paused') break;
        s.status = 'running';
        s.startsAt = now + s.startDelayMsWhenPaused;
        s.endsAt = s.startsAt + s.remainingMsWhenPaused;
        s.remainingMsWhenPaused = null;
        s.startDelayMsWhenPaused = null;
        break;
      case 'adjust': {
        const delta = Math.round(Number(arg.minutes) || 0) * 60000;
        if (s.status === 'running') {
          // If time is already up, +1 gives one minute from now.
          s.endsAt = Math.max(s.startsAt, Math.max(s.endsAt, now) + delta);
        } else if (s.status === 'paused') {
          s.remainingMsWhenPaused = Math.max(0, s.remainingMsWhenPaused + delta);
        }
        break;
      }
      case 'stop':
        s = idleState_();
        setBuzzer_('on');
        break;
      case 'buzzer':
        // Off applies to the draw on the clock, or to the next one if none is running.
        setBuzzer_(arg.on ? 'on' : 'off:' + (drawLive_(s, now, 0) ? s.runId : 'next'));
        break;
      default:
        throw new Error('Unknown command: ' + cmd);
    }
    saveState_(s);
    log_(cmd, arg);
    return publicState_();
  } finally {
    lock.releaseLock();
  }
}

// ---- Sync from the ACC Bonspiel Manager ----
// Its backend posts {cmd: 'sync', key, arg} whenever a bonspiel draw's timer changes, so the rink TV
// matches the scoreboard. arg = {runId, label, status: 'running' | 'paused' | 'idle', startedAt, endsAt,
// remainingMs, takeOver}. Only a start (takeOver) puts a bonspiel draw on the clock; a pause, adjust or
// reset changes the clock only while it still shows that draw, so a league draw started here is left alone.
function sync_(key, arg) {
  const expected = getProp_('SYNC_KEY');
  if (!expected || String(key || '') !== expected) throw new Error('Wrong sync key');
  const runId = String(arg.runId || '');
  if (!runId) throw new Error('Missing runId');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const now = Date.now();
    const s = loadState_();
    const showing = String(s.runId) === runId && s.status !== 'idle';
    if (!showing && !arg.takeOver) return publicState_();
    let next;
    if (arg.status === 'idle') {
      next = idleState_();
      setBuzzer_('on');
    } else {
      const paused = arg.status === 'paused';
      const remaining = Math.max(0, Number(arg.remainingMs) || 0);
      next = {
        status: paused ? 'paused' : 'running',
        label: String(arg.label || 'Bonspiel draw').slice(0, 60),
        startsAt: paused ? now : Math.min(Number(arg.startedAt) || now, now),
        endsAt: paused ? now + remaining : Number(arg.endsAt),
        remainingMsWhenPaused: paused ? remaining : null,
        startDelayMsWhenPaused: paused ? 0 : null,
        warningMin: warningDefault_(),
        runId: runId,
        source: 'bonspiel',
      };
      if (!paused && !(next.endsAt > 0)) throw new Error('Missing endsAt');
      // Taking the clock over is a new draw on the TV: same buzzer rule as a start here.
      if (!showing) setBuzzer_(buzzerOn_(s, now, 0) ? 'on' : 'off:' + runId);
    }
    saveState_(next);
    log_('sync', arg);
    return publicState_();
  } finally {
    lock.releaseLock();
  }
}

// ---- State ----

function idleState_() {
  return {
    status: 'idle',
    label: '',
    startsAt: null,
    endsAt: null,
    remainingMsWhenPaused: null,
    startDelayMsWhenPaused: null,
    warningMin: warningDefault_(),
    runId: null,
  };
}

function loadState_() {
  const raw = PropertiesService.getScriptProperties().getProperty(STATE_KEY);
  const s = raw ? JSON.parse(raw) : idleState_();
  // A draw left on "Time's up" clears itself after CLEAR_AFTER_MIN; the next command saves the idle state.
  const clearMin = clearAfterMin_();
  if (s.status === 'running' && clearMin > 0 && Date.now() - s.endsAt >= clearMin * 60000) {
    return idleState_();
  }
  return s;
}

function saveState_(s) {
  s.updatedAt = Date.now();
  PropertiesService.getScriptProperties().setProperty(STATE_KEY, JSON.stringify(s));
}

function publicState_() {
  const s = loadState_();
  s.buzzer = buzzerOn_(s, Date.now(), BUZZER_GRACE_MS);
  s.clearAfterMin = clearAfterMin_();
  s.blackoutFrom = timeProp_('BLACKOUT_FROM', '23:00');
  s.blackoutTo = timeProp_('BLACKOUT_TO', '08:00');
  s.serverNow = Date.now();
  return s;
}

// ---- Helpers ----

function getProp_(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

// A draw is on the clock: paused, waiting to start, or counting down (plus graceMs past zero).
function drawLive_(s, now, graceMs) {
  return s.status === 'paused' || (s.status === 'running' && now < s.endsAt + graceMs);
}

function buzzerOn_(s, now, graceMs) {
  const v = getProp_(BUZZER_KEY) || 'on';
  if (v === 'off' || v === 'off:next') return false; // 'off' = set by an older version
  if (v.indexOf('off:') !== 0) return true;
  return !(String(s.runId) === v.slice(4) && drawLive_(s, now, graceMs));
}

function setBuzzer_(v) {
  PropertiesService.getScriptProperties().setProperty(BUZZER_KEY, v);
}

function warningDefault_() {
  const v = Number(getProp_('WARNING_MIN'));
  return v > 0 ? v : DEFAULT_WARNING_MIN;
}

// A one-off countdown of the user's length. The warning is optional: blank = a quarter of the
// time, capped at the usual warning, so a short countdown doesn't start out yellow
// (60+ min -> 15, 30 -> 7, 10 -> 2); otherwise 0 (no warning) up to one less than the countdown.
function customPreset_(minutes, warningMin) {
  const m = Number(minutes);
  if (!Number.isInteger(m) || m < 1 || m > MAX_CUSTOM_MIN) {
    throw new Error('Enter whole minutes from 1 to ' + MAX_CUSTOM_MIN);
  }
  let w = Math.min(warningDefault_(), Math.floor(m / 4));
  if (warningMin != null && warningMin !== '') {
    w = Number(warningMin);
    if (!Number.isInteger(w) || w < 0 || w >= m) {
      throw new Error('Warning must be whole minutes from 0 to ' + (m - 1));
    }
  }
  return { label: m + '-min Countdown', minutes: m, warningMin: w };
}

// "HH:MM" from a script property, or the default if it's unset or malformed.
function timeProp_(key, fallback) {
  const v = String(getProp_(key) || '').trim();
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(v) ? v : fallback;
}

function clearAfterMin_() {
  const raw = getProp_('CLEAR_AFTER_MIN');
  const v = Number(raw);
  return raw !== null && raw !== '' && v >= 0 ? v : DEFAULT_CLEAR_AFTER_MIN;
}

function checkPin_(pin) {
  const expected = getProp_('CLUB_PIN');
  if (expected && String(pin || '').trim() !== expected) {
    throw new Error('Wrong PIN');
  }
}

function jsonOut_(obj, callback) {
  // JSONP fallback in case a display browser blocks the cross-origin fetch.
  if (callback && /^[A-Za-z_$][\w$]*$/.test(callback)) {
    return ContentService.createTextOutput(callback + '(' + JSON.stringify(obj) + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ---- Display alert ----

const DISPLAY_SEEN_KEY = 'DISPLAY_SEEN';       // ms of the display's last poll (written at most once a minute)
const DISPLAY_ALERTED_KEY = 'DISPLAY_ALERTED'; // set while a "display is quiet" email is out
const DEFAULT_ALERT_EMAIL = 'clubmgr@almontecurling.ca';
const DEFAULT_ALERT_AFTER_MIN = 15;

// The display polls every 5 s; the cache keeps that from becoming a property write each time.
function noteDisplaySeen_() {
  try {
    const cache = CacheService.getScriptCache();
    if (cache.get('displaySeen')) return;
    cache.put('displaySeen', '1', 60);
    PropertiesService.getScriptProperties().setProperty(DISPLAY_SEEN_KEY, String(Date.now()));
  } catch (err) {
    console.warn('Could not note the display poll: ' + err);
  }
}

function fmtTime_(ms) {
  return Utilities.formatDate(new Date(ms), 'America/Toronto', 'EEE MMM d, h:mm a');
}

// Time trigger, every 10 minutes.
function checkDisplay() {
  const props = PropertiesService.getScriptProperties();
  const seen = Number(props.getProperty(DISPLAY_SEEN_KEY));
  if (!seen) return; // the display hasn't checked in since this was added
  const afterMin = Number(props.getProperty('ALERT_AFTER_MIN')) || DEFAULT_ALERT_AFTER_MIN;
  const to = props.getProperty('ALERT_EMAIL') || DEFAULT_ALERT_EMAIL;
  const quietMin = Math.round((Date.now() - seen) / 60000);
  const alerted = props.getProperty(DISPLAY_ALERTED_KEY);
  if (quietMin >= afterMin && !alerted) {
    MailApp.sendEmail(to, 'ACC Draw Clock: rink display offline',
      'The draw clock display at the rink last checked in ' + fmtTime_(seen) + ' (' + quietMin + ' minutes ago).\n\n' +
      'The TV won\'t see draws started from phones until it\'s back. Things to try:\n' +
      '- Reboot the RE220 Ethernet bridge, or unplug the Pi\'s network cable for a few seconds.\n' +
      '- Check the Pi has power (it can also be power-cycled).\n\n' +
      'Another email will follow when it checks in again.');
    props.setProperty(DISPLAY_ALERTED_KEY, String(seen));
  } else if (quietMin < afterMin && alerted) {
    MailApp.sendEmail(to, 'ACC Draw Clock: rink display back online',
      'The draw clock display is checking in again (last seen ' + fmtTime_(seen) + ').\n' +
      'It was quiet from ' + fmtTime_(Number(alerted)) + '.');
    props.deleteProperty(DISPLAY_ALERTED_KEY);
  }
}

// Run once from the editor: makes the 10-minute trigger and approves sending email.
function setupDisplayAlert() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'checkDisplay')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkDisplay').timeBased().everyMinutes(10).create();
  const to = getProp_('ALERT_EMAIL') || DEFAULT_ALERT_EMAIL;
  MailApp.sendEmail(to, 'ACC Draw Clock: display alert set up',
    'You\'ll get an email here if the rink display stops checking in for ' +
    (Number(getProp_('ALERT_AFTER_MIN')) || DEFAULT_ALERT_AFTER_MIN) + ' minutes, and another when it\'s back.');
  console.log('checkDisplay runs every 10 minutes; test email sent to ' + to);
}

function log_(cmd, arg) {
  const id = getProp_('LOG_SHEET_ID');
  if (!id) return;
  try {
    SpreadsheetApp.openById(id).getSheets()[0]
      .appendRow([new Date(), cmd, JSON.stringify(arg)]);
  } catch (err) {
    console.warn('Log failed: ' + err);
  }
}
