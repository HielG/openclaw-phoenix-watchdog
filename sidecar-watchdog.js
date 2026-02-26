#!/usr/bin/env node
/**
 * Phoenix Sidecar Watchdog for OpenClaw Gateway
 * Version: 1.0.0
 * License: MIT
 *
 * A non-conflicting sidecar watchdog that runs alongside openclaw-gateway.service.
 * Does NOT replace OpenClaw's own service — survives upgrades without conflict.
 *
 * Features:
 *   - Hybrid monitoring: Journald streaming (crash) + HTTP probe (hang)
 *   - 3-deep LKG config rotation with git backstop
 *   - Surgical session quarantine on crash loops
 *   - Telegram alerts via OpenClaw CLI
 *   - Clean stop detection (upgrade/manual stop = no intervention)
 *
 * Requirements:
 *   - Node.js v18+
 *   - OpenClaw v2026.2.x+ installed
 *   - systemd user service (Linux)
 *   - git initialized in ~/.openclaw/ (for git backstop)
 *
 * Installation:
 *   1. Copy this file to ~/.openclaw/scripts/sidecar-watchdog.js
 *   2. Copy openclaw-watchdog.service to ~/.config/systemd/user/
 *   3. Edit ALERT_TARGET below to match your OpenClaw username/chat target
 *   4. systemctl --user daemon-reload
 *   5. systemctl --user enable --now openclaw-watchdog.service
 *
 * Verified on: Ubuntu 22.04+, systemd user units, OpenClaw v2026.2.25
 */

'use strict';

const { spawn, execSync, exec } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// CONFIGURATION — edit these values to match your setup
// ---------------------------------------------------------------------------
const HOME = process.env.HOME;
const OPENCLAW_DIR = path.join(HOME, '.openclaw');
const CONFIG_FILE = path.join(OPENCLAW_DIR, 'openclaw.json');

const CONFIG = {
  // The OpenClaw gateway service name (default: openclaw-gateway.service)
  serviceName: 'openclaw-gateway.service',

  // Gateway health probe URL
  gatewayUrl: 'http://127.0.0.1:18789',

  // Expected HTTP status code(s) from the gateway root when healthy
  // OpenClaw v2026.2.x returns 200. Adjust if your version differs.
  probeSuccessStatuses: [200],

  // Alert target — set to your OpenClaw username or Telegram chat target
  // Used in: openclaw message send --target <ALERT_TARGET> --channel telegram
  alertTarget: 'YOUR_USERNAME_HERE',

  // Alert channel — telegram, discord, whatsapp, etc.
  alertChannel: 'telegram',

  paths: {
    configFile: CONFIG_FILE,
    lkg1: `${CONFIG_FILE}.lkg.1`,
    lkg2: `${CONFIG_FILE}.lkg.2`,
    lkg3: `${CONFIG_FILE}.lkg.3`,
    sessionsDir: path.join(OPENCLAW_DIR, 'agents', 'main', 'sessions'),
    quarantineDir: path.join(OPENCLAW_DIR, 'quarantine'),
    repoDir: OPENCLAW_DIR,
  },

  thresholds: {
    crashWindowMs: 60000,        // 60s sliding window for crash counting
    crashLimit: 5,               // 5 crashes in window = crash loop → intervene
    probeIntervalMs: 60000,      // HTTP health check every 60s
    probeTimeoutMs: 5000,        // 5s timeout per HTTP probe
    hangLimit: 3,                // 3 consecutive probe failures = hang → intervene
    lkgPromotionMs: 300000,      // 5min continuous healthy uptime → promote LKG
    alertCooldownMs: 300000,     // 5min between Telegram alerts (rate limiter)
    cleanStopCooldownMs: 30000,  // 30s standdown after clean stop (upgrade/manual)
  }
};
// ---------------------------------------------------------------------------

// --- State ---
const state = {
  crashes: [],                  // Timestamps of recent crashes (sliding window)
  consecutiveHangFailures: 0,
  lastAlertTime: 0,
  lastInterventionTime: 0,
  isIntervening: false,
  isPaused: false,              // True during clean stop cooldown
  healthySince: null,           // Timestamp when healthy streak started
  lastLkgPromotion: 0,
};

// --- Boot ---
ensureDirectories();
log('Phoenix Sidecar Watchdog started.');
log(`Monitoring: ${CONFIG.serviceName}`);
log(`Gateway URL: ${CONFIG.gatewayUrl}`);
log(`Alert target: ${CONFIG.alertTarget} (${CONFIG.alertChannel})`);

// --- Directory Setup ---
function ensureDirectories() {
  [CONFIG.paths.quarantineDir].forEach(dir => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      log(`Created directory: ${dir}`);
    }
  });
}

// --- Logging ---
function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [Watchdog] ${msg}`);
}

// --- Alerting ---
function sendAlert(message) {
  const now = Date.now();
  if (now - state.lastAlertTime < CONFIG.thresholds.alertCooldownMs) {
    log('Alert rate-limited — skipping.');
    return;
  }
  state.lastAlertTime = now;

  // Uses OpenClaw CLI — best effort (gateway may be mid-restart)
  const safeMsg = message.replace(/"/g, '\\"');
  const cmd = `openclaw message send --target ${CONFIG.alertTarget} --channel ${CONFIG.alertChannel} --message "${safeMsg}"`;

  exec(cmd, { timeout: 10000 }, (err) => {
    if (err) {
      log(`Alert delivery failed (gateway may be restarting): ${err.message}`);
    } else {
      log(`Alert delivered via ${CONFIG.alertChannel}.`);
    }
  });
}

// --- Config Validation ---
function isConfigValid(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    JSON.parse(content);
    return true;
  } catch {
    return false;
  }
}

// --- LKG Restoration Chain ---
// Tries: lkg.1 → lkg.2 → lkg.3 → git restore
// Returns true if config is valid (or was restored), false if all fallbacks exhausted
function restoreConfigChain() {
  if (isConfigValid(CONFIG.paths.configFile)) {
    log('Config validation: PASS');
    return true;
  }

  log('Config validation: FAIL — corrupt or missing. Starting restoration chain...');

  const chain = [
    { label: 'LKG.1', path: CONFIG.paths.lkg1 },
    { label: 'LKG.2', path: CONFIG.paths.lkg2 },
    { label: 'LKG.3', path: CONFIG.paths.lkg3 },
  ];

  for (const backup of chain) {
    if (fs.existsSync(backup.path) && isConfigValid(backup.path)) {
      fs.copyFileSync(backup.path, CONFIG.paths.configFile);
      log(`Restored config from ${backup.label}`);
      return true;
    } else {
      log(`${backup.label}: not found or invalid — skipping`);
    }
  }

  // Final backstop: git restore
  log('All LKG backups exhausted. Attempting git restore...');
  try {
    execSync(`git -C ${CONFIG.paths.repoDir} restore openclaw.json`, { stdio: 'pipe' });
    if (isConfigValid(CONFIG.paths.configFile)) {
      log('Git restore: SUCCESS');
      return true;
    }
  } catch (e) {
    log(`Git restore: FAILED — ${e.message}`);
  }

  log('CRITICAL: All restoration attempts failed. Manual intervention required.');
  return false;
}

// --- LKG Rotation ---
// After 5min healthy uptime: lkg.3 = lkg.2, lkg.2 = lkg.1, lkg.1 = current config
function promoteLkg() {
  const now = Date.now();

  if (!state.healthySince || (now - state.healthySince) < CONFIG.thresholds.lkgPromotionMs) {
    return; // Not healthy long enough yet
  }

  if (now - state.lastLkgPromotion < CONFIG.thresholds.lkgPromotionMs) {
    return; // Already promoted recently
  }

  if (!isConfigValid(CONFIG.paths.configFile)) {
    log('LKG promotion skipped: current config is invalid.');
    return;
  }

  try {
    if (fs.existsSync(CONFIG.paths.lkg2)) fs.copyFileSync(CONFIG.paths.lkg2, CONFIG.paths.lkg3);
    if (fs.existsSync(CONFIG.paths.lkg1)) fs.copyFileSync(CONFIG.paths.lkg1, CONFIG.paths.lkg2);
    fs.copyFileSync(CONFIG.paths.configFile, CONFIG.paths.lkg1);

    state.lastLkgPromotion = now;
    log('LKG rotation complete: current → LKG.1, LKG.1 → LKG.2, LKG.2 → LKG.3');
  } catch (e) {
    log(`LKG rotation failed: ${e.message}`);
  }
}

// --- Session Quarantine ---
// Moves the most-recently-modified .jsonl session file to quarantine/
function quarantineNewestSession() {
  try {
    if (!fs.existsSync(CONFIG.paths.sessionsDir)) {
      log('Sessions directory not found — skipping quarantine.');
      return null;
    }

    const files = fs.readdirSync(CONFIG.paths.sessionsDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(name => ({
        name,
        time: fs.statSync(path.join(CONFIG.paths.sessionsDir, name)).mtime.getTime()
      }))
      .sort((a, b) => b.time - a.time);

    if (files.length === 0) {
      log('No session files to quarantine.');
      return null;
    }

    const victim = files[0].name;
    const src = path.join(CONFIG.paths.sessionsDir, victim);
    const dest = path.join(CONFIG.paths.quarantineDir, `${Date.now()}_${victim}`);
    fs.renameSync(src, dest);
    log(`Quarantined session: ${victim}`);
    return victim;
  } catch (e) {
    log(`Quarantine failed: ${e.message}`);
    return null;
  }
}

// --- Service Control ---
function serviceStop() {
  try {
    execSync(`systemctl --user stop ${CONFIG.serviceName}`, { stdio: 'pipe' });
    log('Gateway stopped.');
  } catch (e) {
    log(`Stop failed (may already be stopped): ${e.message}`);
  }
}

function serviceStart() {
  try {
    execSync(`systemctl --user start ${CONFIG.serviceName}`, { stdio: 'pipe' });
    log('Gateway started.');
  } catch (e) {
    log(`Start failed: ${e.message}`);
    throw e;
  }
}

// --- Intervention ---
async function triggerIntervention(reason) {
  if (state.isIntervening || state.isPaused) {
    log(`Intervention skipped (already intervening or paused). Reason: ${reason}`);
    return;
  }

  state.isIntervening = true;
  state.healthySince = null;
  log(`🚨 INTERVENTION: ${reason}`);

  let configRestored = false;
  let quarantined = null;

  try {
    // 1. Stop gateway
    serviceStop();

    // 2. Validate + restore config chain
    configRestored = restoreConfigChain();
    if (!configRestored) {
      sendAlert(`🔴 CRITICAL: Gateway down.\nReason: ${reason}\n\nConfig corruption — ALL backups exhausted (including git).\nManual intervention required.`);
      return; // Leave stopped — do not restart with corrupt config
    }

    // 3. Quarantine suspect session (only if config was already valid)
    quarantined = quarantineNewestSession();

    // 4. Restart gateway
    serviceStart();

    // 5. Alert with summary
    const actions = [
      `Config: ✅ Valid/Restored`,
      `Session quarantined: ${quarantined || 'None'}`,
    ].join('\n');

    sendAlert(`⚡ Phoenix Intervention\nReason: ${reason}\n\n${actions}\n\nGateway restarted.`);

    // 6. Reset counters
    state.crashes = [];
    state.consecutiveHangFailures = 0;
    state.lastInterventionTime = Date.now();

  } catch (e) {
    log(`Intervention error: ${e.message}`);
    sendAlert(`❌ Phoenix failed.\nReason: ${reason}\nError: ${e.message}\n\nManual check required.`);
  } finally {
    state.isIntervening = false;
  }
}

// --- Journald Monitor ---
//
// Journald field reference (verified on Ubuntu 22.04, systemd user units):
//   Systemd control entries: _TRANSPORT="journal", SYSLOG_IDENTIFIER="systemd",
//                            USER_UNIT="openclaw-gateway.service"
//   App stdout entries:      _TRANSPORT="stdout", SYSLOG_IDENTIFIER="node"  ← ignored
//
// Key fields for detection:
//   JOB_TYPE:   "start" | "stop" | "restart"
//   JOB_RESULT: "done"  | "failed"
//
// Note: _SYSTEMD_USER_UNIT on control entries is "init.scope" — use USER_UNIT instead.
//
function monitorJournal() {
  log('Starting journald monitor...');

  const journal = spawn('journalctl', [
    '--user',
    '-u', CONFIG.serviceName,
    '-f',
    '-o', 'json',
    '--no-pager',
  ]);

  let buffer = '';

  journal.stdout.on('data', (data) => {
    buffer += data.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop();

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        handleJournalEntry(entry);
      } catch {
        // Partial line or non-JSON — ignore
      }
    }
  });

  journal.stderr.on('data', d => process.stderr.write(d));

  journal.on('close', (code) => {
    log(`Journald process exited (code ${code}). Restarting monitor in 5s...`);
    setTimeout(monitorJournal, 5000);
  });
}

function handleJournalEntry(entry) {
  const transport = entry._TRANSPORT || '';
  const syslogId  = entry.SYSLOG_IDENTIFIER || '';
  const userUnit  = entry.USER_UNIT || '';
  const jobType   = entry.JOB_TYPE || '';
  const jobResult = entry.JOB_RESULT || '';
  const msg       = (entry.MESSAGE || '').toString();

  // Only process systemd control messages for our service
  if (transport !== 'journal' || syslogId !== 'systemd' || userUnit !== CONFIG.serviceName) {
    return;
  }

  // Clean manual stop: JOB_TYPE="stop", JOB_RESULT="done"
  const isCleanStop = (jobType === 'stop' && jobResult === 'done');

  // Auto-restart after crash: JOB_TYPE="restart" (systemd only sets this on Restart= trigger)
  const isCrashRestart = (jobType === 'restart' && msg.includes('Stopped'));

  // Explicit failure
  const isFailed = (jobResult === 'failed');

  if (isCleanStop) {
    log('Clean stop detected (JOB_TYPE=stop, JOB_RESULT=done). Entering cooldown...');
    state.isPaused = true;
    state.crashes = [];
    state.healthySince = null;
    setTimeout(() => {
      state.isPaused = false;
      log('Cooldown complete. Watchdog active.');
    }, CONFIG.thresholds.cleanStopCooldownMs);

  } else if ((isCrashRestart || isFailed) && !state.isPaused) {
    log(`Crash/restart detected (JOB_TYPE=${jobType}, JOB_RESULT=${jobResult})`);
    recordCrash();
  }
}

function recordCrash() {
  const now = Date.now();
  state.crashes.push(now);
  state.healthySince = null;

  state.crashes = state.crashes.filter(t => now - t < CONFIG.thresholds.crashWindowMs);
  log(`Crash recorded. Window count: ${state.crashes.length}/${CONFIG.thresholds.crashLimit}`);

  if (state.crashes.length >= CONFIG.thresholds.crashLimit) {
    triggerIntervention(`Crash loop: ${state.crashes.length} crashes in 60s`);
  }
}

// --- HTTP Health Probe ---
function runHealthProbe() {
  if (state.isIntervening || state.isPaused) return;

  const req = http.get(CONFIG.gatewayUrl, { timeout: CONFIG.thresholds.probeTimeoutMs }, (res) => {
    res.resume(); // Drain body
    if (CONFIG.probeSuccessStatuses.includes(res.statusCode)) {
      handleProbeSuccess();
    } else {
      handleProbeFail(`Unexpected HTTP status: ${res.statusCode}`);
    }
  });

  req.on('error', (e) => handleProbeFail(e.message));
  req.on('timeout', () => { req.destroy(); handleProbeFail('Probe timed out'); });
}

function handleProbeSuccess() {
  if (state.consecutiveHangFailures > 0) log('Health probe: recovered.');
  state.consecutiveHangFailures = 0;
  if (!state.healthySince) {
    state.healthySince = Date.now();
    log('Healthy streak started.');
  }
  promoteLkg();
}

function handleProbeFail(reason) {
  state.consecutiveHangFailures++;
  state.healthySince = null;
  log(`Health probe failed (${state.consecutiveHangFailures}/${CONFIG.thresholds.hangLimit}): ${reason}`);
  if (state.consecutiveHangFailures >= CONFIG.thresholds.hangLimit) {
    triggerIntervention(`Gateway hang: ${CONFIG.thresholds.hangLimit} consecutive probe failures`);
  }
}

// --- Start ---
monitorJournal();
setInterval(runHealthProbe, CONFIG.thresholds.probeIntervalMs);
setTimeout(runHealthProbe, 10000); // Initial probe after 10s

log('All monitors active. Watching...');
