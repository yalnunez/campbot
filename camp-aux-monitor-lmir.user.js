// ==UserScript==
// @name         LMIR Heimdall bot by yalnunez
// @namespace    tampermonkey.net/
// @version      1.1.10
// @updateURL    https://raw.githubusercontent.com/yalnunez/campbot/main/camp-aux-monitor-lmir.user.js
// @downloadURL  https://raw.githubusercontent.com/yalnunez/campbot/main/camp-aux-monitor-lmir.user.js
// @description  LMIR Camp bot (based on SDS Heimdall v0.9.3.18) - Monitors CAMP AUX durations, Slack alerts to the Specialists and OMs channels, auto-change state (AutoClick), Missed double-check, accommodations, manual state change. Slack only. Webhooks, Slack IDs and accommodations are read from the LMIR Excel in SharePoint (nothing sensitive hardcoded).
// @author       @yalnunez
// @match        https://prod-iad.camp.wwcs.amazon.dev/*
// @match        https://prod-fra.camp.wwcs.amazon.dev/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @connect      hooks.slack.com
// @connect      amazon.sharepoint.com
// @connect      cdn.sheetjs.com
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    // ===== v0.9.3.12: SILENT-FAILURE HARDENING HELPERS =====
    // Every network call goes through gmRequest(): it adds a timeout, guarantees that
    // exactly one of onload/onerror runs, logs callback exceptions, and refuses empty URLs.
    const GM_REQUEST_TIMEOUT_MS = 20000;
    // Cycle/watchdog state (declared early with var so addStatusMessage can use it at any time)
    var cycleGen = 0, cycleScheduledGen = -1, cycleInProgress = false;
    var lastActivityAt = Date.now(), lastWebhookAttempt = Date.now();
    const _uiWarnLast = {};
    // Shows a warning in the bot panel (throttled: same message at most every 5 min).
    // Safe to call before the panel exists (falls back to console only).
    function uiWarn(message, key) {
        key = key || String(message).substring(0, 80);
        if (Object.keys(_uiWarnLast).length > 300) { for (const k in _uiWarnLast) delete _uiWarnLast[k]; }
        const now = Date.now();
        if (_uiWarnLast[key] && now - _uiWarnLast[key] < 5 * 60 * 1000) return;
        _uiWarnLast[key] = now;
        try { addStatusMessage(message); } catch (e) { /* panel not ready yet: console already has it */ }
    }
    // Background error: console with details + visible panel warning.
    function reportBg(message, ...details) {
        console.error('[Heimdall] ' + message, ...details);
        uiWarn(message);
    }
    function gmRequest(opts) {
        let done = false;
        let hardTimer = null;
        const finish = (fn, arg) => {
            if (done) return;
            done = true;
            if (hardTimer) clearTimeout(hardTimer);
            if (!fn) return;
            try { fn(arg); } catch (e) { reportBg('❌ Request callback error: ' + (e && e.message ? e.message : e), e); }
        };
        if (!opts || !opts.url) {
            reportBg('❌ Request skipped: empty URL (check the LMIR Excel in SharePoint)');
            finish(opts && opts.onerror, { error: 'EMPTY_URL' });
            return;
        }
        const timeoutMs = opts.timeout || GM_REQUEST_TIMEOUT_MS;
        const wrapped = Object.assign({}, opts, {
            timeout: timeoutMs,
            onload: (r) => finish(opts.onload, r),
            onerror: (e) => finish(opts.onerror, e),
            onabort: (e) => finish(opts.onerror, e),
            ontimeout: (e) => {
                console.error('[Heimdall] ⏱️ Request timeout (' + timeoutMs + 'ms): ' + (opts.method || 'GET') + ' ' + String(opts.url).substring(0, 120));
                finish(opts.onerror, e || { error: 'TIMEOUT' });
            }
        });
        // Backup in case the userscript manager never fires any callback.
        hardTimer = setTimeout(() => {
            console.error('[Heimdall] ⏱️ Hard timeout, no callback: ' + String(opts.url).substring(0, 120));
            finish(opts.onerror, { error: 'HARD_TIMEOUT' });
        }, timeoutMs + 15000);
        try {
            GM_xmlhttpRequest(wrapped);
        } catch (e) {
            reportBg('❌ Request could not be sent: ' + (e && e.message ? e.message : e), e);
            finish(opts.onerror, e);
        }
    }

let BOT_OPERATOR = '';   // asked at load (any valid login)

    // ╔══════════════════════════════════════════════════════════════╗
    // ║  LMIR CONFIG FROM SHAREPOINT (no webhooks / IDs in the code) ║
    // ╚══════════════════════════════════════════════════════════════╝
    // Excel: SDSColombia > Shared Documents > Heimdall Bot (Camp Bot) > LMIR > "LMIR WEBHOOKS & SLACK USERS.xlsx"
    // Sheet LMIR_Config, sections (col A): WEBHOOKS (name | url), SLACK_USER_IDS (login | Slack ID), ACCOMMODATION_AGENTS (login)
var BOT_VERTICAL = 'LMIR';
var LMIR_FILE_ID = '8deb6c0a-30e9-469e-bd17-870b4fd2f211';   // read by file id: renaming/moving the Excel does not break the bot
var EXCEL_DIRECT_URL = 'https://amazon.sharepoint.com/sites/SDSColombia/_layouts/15/doc.aspx?sourcedoc={8deb6c0a-30e9-469e-bd17-870b4fd2f211}&action=edit';
var EXCEL_DOWNLOAD_URL = "https://amazon.sharepoint.com/sites/SDSColombia/_api/web/GetFileById('" + LMIR_FILE_ID + "')/$value";
var LMIR_SHEET = 'LMIR_Config';
// Mention at the start of the OMs alerts: '<!here>' = active members, '<!channel>' = everyone, '' = none
var OMS_MENTION = '';   // v1.1.9: no @channel; OMs alerts tag the bot operator + the Specialist's OM (CAMP Team) instead
var SPECIALISTS_WEBHOOK = '';   // agents channel (from Excel)
var OMS_WEBHOOK = '';           // managers channel (from Excel)
var SPEC_TO_OM = {};            // v1.1.9: Specialist login -> OM (Excel SLACK_USER_IDS col D), fallback when CAMP Team is not a login
var SLACK_USER_IDS = {};        // login -> Slack member ID (from Excel); not listed = plain @login (no ping)
var ACCOMMODATION_AGENTS = [];  // logins with accommodation thresholds (from Excel)

var webhooksLoaded = false;
var lastWebhookLoad = 0;
var WEBHOOK_CACHE_DURATION = 30 * 60 * 1000;   // re-read the Excel every 30 min
var webhookSource = 'none';
var lastWebhookError = '';
var SLACK_WEBHOOK_RE = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9\/]+$/;
var SLACK_ID_RE = /^[UW][A-Z0-9]{6,}$/;

function loadSheetJS() {
    return new Promise(function (resolve, reject) {
        if (typeof XLSX !== 'undefined') return resolve();
        var sc = document.createElement('script');
        sc.src = 'https://cdn.sheetjs.com/xlsx-0.20.0/package/dist/xlsx.full.min.js';
        sc.onload = function () { resolve(); };
        sc.onerror = function () { reject('SHEETJS_LOAD_ERROR'); };
        document.head.appendChild(sc);
    });
}

// Parses the LMIR_Config rows. Throws INVALID_CONFIG (and keeps the current config) if a webhook is missing or invalid.
function parseLmirConfig(rows) {
    var spec = '', oms = '', ids = {}, acc = [], som = {}, section = null, badIds = 0;
    for (var r = 0; r < rows.length; r++) {
        var a = String(rows[r][0] == null ? '' : rows[r][0]).trim();
        var c1 = String(rows[r][1] == null ? '' : rows[r][1]).trim();
        if (a === 'WEBHOOKS' || a === 'SLACK_USER_IDS' || a === 'ACCOMMODATION_AGENTS') { section = a; continue; }
        if (!a || a.indexOf('\u26A0') === 0 || a === 'Webhook Name' || a === 'Login') continue;
        if (section === 'WEBHOOKS') {
            if (a === 'SPECIALISTS_WEBHOOK') spec = c1;
            if (a === 'OMS_WEBHOOK') oms = c1;
        } else if (section === 'SLACK_USER_IDS') {
            var l = a.toLowerCase().replace(/@amazon.*$/, '');
            if (SLACK_ID_RE.test(c1)) ids[l] = c1; else if (c1) badIds++;
            var c3 = String(rows[r][3] == null ? '' : rows[r][3]).trim().toLowerCase().replace(/@amazon.*$/, '');
            if (/^[a-z0-9]{2,20}$/.test(c3)) som[l] = c3;
        } else if (section === 'ACCOMMODATION_AGENTS') {
            var al = a.toLowerCase().replace(/@amazon.*$/, '');
            if (acc.indexOf(al) < 0) acc.push(al);
        }
    }
    if (!SLACK_WEBHOOK_RE.test(spec) || !SLACK_WEBHOOK_RE.test(oms)) {
        throw new Error('INVALID_CONFIG: SPECIALISTS_WEBHOOK ' + (SLACK_WEBHOOK_RE.test(spec) ? 'OK' : 'missing/invalid') + ', OMS_WEBHOOK ' + (SLACK_WEBHOOK_RE.test(oms) ? 'OK' : 'missing/invalid') + ' (check the LMIR Excel in SharePoint)');
    }
    SPECIALISTS_WEBHOOK = spec; OMS_WEBHOOK = oms; SLACK_USER_IDS = ids; ACCOMMODATION_AGENTS = acc; SPEC_TO_OM = som;
    if (badIds) console.warn('[Heimdall] ' + badIds + ' Slack ID(s) with invalid format were ignored');
    GM_setValue('lmir_cfg', JSON.stringify({ spec: spec, oms: oms, ids: ids, acc: acc, som: som, at: Date.now() }));
}

function loadConfigFromSharePoint() {
    return loadSheetJS().then(function () {
        return new Promise(function (resolve, reject) {
            gmRequest({
                method: 'GET', url: EXCEL_DOWNLOAD_URL, responseType: 'arraybuffer', timeout: 60000,
                headers: { 'Accept': 'application/octet-stream' },
                onload: function (res) {
                    try {
                        if (res.status === 401 || res.status === 403) return reject('AUTH_REQUIRED');
                        if (res.status !== 200) return reject('HTTP_' + res.status);
                        var wb = XLSX.read(new Uint8Array(res.response), { type: 'array' });
                        var name = wb.SheetNames.indexOf(LMIR_SHEET) >= 0 ? LMIR_SHEET : wb.SheetNames[0];
                        parseLmirConfig(XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' }));
                        webhooksLoaded = true; lastWebhookLoad = Date.now(); webhookSource = 'SharePoint';
                        console.log('[Heimdall] LMIR config loaded from SharePoint: ' + Object.keys(SLACK_USER_IDS).length + ' Slack IDs, ' + ACCOMMODATION_AGENTS.length + ' accommodations');
                        resolve(true);
                    } catch (e) {
                        reject(e && e.message && e.message.indexOf('INVALID_CONFIG') === 0 ? e.message : 'PARSE_ERROR');
                    }
                },
                onerror: function () { reject('CONNECTION_ERROR'); }
            });
        });
    });
}

// Last good config, stored only in this browser's Tampermonkey storage
function loadConfigFromCache() {
    try {
        var c = JSON.parse(GM_getValue('lmir_cfg', '{}'));
        if (!SLACK_WEBHOOK_RE.test(c.spec || '') || !SLACK_WEBHOOK_RE.test(c.oms || '')) return false;
        SPECIALISTS_WEBHOOK = c.spec; OMS_WEBHOOK = c.oms; SLACK_USER_IDS = c.ids || {}; ACCOMMODATION_AGENTS = c.acc || []; SPEC_TO_OM = c.som || {};
        webhooksLoaded = true; webhookSource = 'cache';
        return true;
    } catch (e) { return false; }
}

function initializeWebhooks() {
    if (webhooksLoaded && webhookSource === 'SharePoint' && (Date.now() - lastWebhookLoad) < WEBHOOK_CACHE_DURATION) return Promise.resolve(true);
    return loadConfigFromSharePoint().catch(function (err) {
        lastWebhookError = String(err);
        console.warn('[Heimdall] SharePoint config failed (' + lastWebhookError + '), trying cache...');
        if (webhooksLoaded) return true;            // keep the config already in memory
        return loadConfigFromCache();
    });
}
function refreshWebhooks() { lastWebhookLoad = 0; return initializeWebhooks(); }

// Opening the Excel in a background tab refreshes the SharePoint session; then the download usually works.
var _spWarmLastAt = 0, _spWarmRunning = false;
var SP_WARM_MIN_GAP_MS = 10 * 60 * 1000;
var SP_WARM_WAIT_MS = 20000;
function warmSharePointAndRetry(why) {
    if (_spWarmRunning || Date.now() - _spWarmLastAt < SP_WARM_MIN_GAP_MS) return Promise.resolve(false);
    if (typeof GM_openInTab !== 'function') { uiWarn('\u26A0\uFE0F Open the LMIR Excel manually: ' + EXCEL_DIRECT_URL); return Promise.resolve(false); }
    _spWarmRunning = true; _spWarmLastAt = Date.now();
    var tab = null;
    try { tab = GM_openInTab(EXCEL_DIRECT_URL, { active: false, insert: true, setParent: true }); }
    catch (e) { _spWarmRunning = false; reportBg('\u274C Could not open the LMIR Excel tab', e); return Promise.resolve(false); }
    uiWarn('\u{1F4C2} Config failed (' + why + '): opened the LMIR Excel in a background tab, retrying in ' + (SP_WARM_WAIT_MS / 1000) + 's...', 'sp-warm-open');
    return new Promise(function (resolve) {
        setTimeout(function () {
            refreshWebhooks().then(function (ok) {
                var fromSP = ok && webhookSource === 'SharePoint';
                uiWarn(fromSP ? '\u2705 LMIR config loaded from SharePoint' : '\u26A0\uFE0F LMIR config still not loading from SharePoint (' + (ok ? 'using cache' : 'none') + ')', fromSP ? 'sp-warm-ok' : 'sp-warm-fail');
                resolve(fromSP);
            }, function () { resolve(false); }).then(function () {
                try { if (tab && typeof tab.close === 'function') tab.close(); } catch (e) { /* closed by the user */ }
                _spWarmRunning = false;
            });
        }, SP_WARM_WAIT_MS);
    });
}

initializeWebhooks().then(function (ready) {
    if (ready) {
        setTimeout(function () { try { addStatusMessage('\u{1F4CB} Config: ' + webhookSource + ' | Slack IDs ' + Object.keys(SLACK_USER_IDS).length + ' | Accommodations ' + ACCOMMODATION_AGENTS.length); } catch (e) {} hdAskOperator(); }, 0);
        if (webhookSource === 'cache') { uiWarn('\u26A0\uFE0F Using cached LMIR config: SharePoint failed (' + lastWebhookError + ')'); warmSharePointAndRetry('using cache at load'); }
    } else {
        uiWarn('\u26A0\uFE0F LMIR config could not be loaded from SharePoint (' + lastWebhookError + '). Opening the Excel to retry...');
        warmSharePointAndRetry('not loaded at load').then(function (ok) {
            if (ok) hdAskOperator();
            else if (!webhooksLoaded) alert('\u26A0\uFE0F LMIR Heimdall: could not load the config (webhooks).\nOpen the LMIR Excel in SharePoint and reload CAMP.\n\n' + EXCEL_DIRECT_URL);
        });
    }
});
function normalizeTeamName(raw) { var n = String(raw || '').trim().toLowerCase(); return n.startsWith('team') ? n.substring(4).trim() : n; }

// ===== SLACK =====
function slackEsc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function slackLogin(agent) { return String(agent || '').replace(/@amazon.*$/i, '').trim().toLowerCase(); }
function slackWho(agent) { var l = slackLogin(agent); return SLACK_USER_IDS[l] ? '<@' + SLACK_USER_IDS[l] + '>' : '@' + slackEsc(l); }
function slackChannelName(url) { return url === OMS_WEBHOOK ? 'OMs' : (url === SPECIALISTS_WEBHOOK ? 'Specialists' : 'Slack'); }
function slackPost(url, text) {
    var label = slackChannelName(url);
    if (!url) { uiWarn('\u274C Slack [' + label + '] skipped: LMIR config not loaded (Excel)'); return; }
    gmRequest({
        method: 'POST', url: url, headers: { 'Content-Type': 'application/json; charset=utf-8' },
        data: JSON.stringify({ text: text }),
        onload: function (r) {
            var ok = r.status >= 200 && r.status < 300;
            try { addStatusMessage(ok ? '\u{1F4E4} Slack [' + label + '] sent' : '\u{274C} Slack [' + label + '] HTTP ' + r.status + ' ' + String(r.responseText || '').substring(0, 60)); } catch (e) { console.log('[Heimdall] Slack', label, r.status); }
        },
        onerror: function () { try { addStatusMessage('\u{274C} Slack [' + label + '] network error'); } catch (e) { /* panel not ready */ } }
    });
}
// best effort on tab close (form-encoded payload: no CORS preflight)
function slackBeacon(url, text) {
    if (!url) return;
    try { navigator.sendBeacon(url, new Blob(['payload=' + encodeURIComponent(JSON.stringify({ text: text }))], { type: 'application/x-www-form-urlencoded' })); } catch (e) { /* best effort */ }
}
function slackTime() { return new Date().toLocaleTimeString(); }

  // ===== UI: LEFT SIDEBAR PANEL =====

    const banner = document.createElement('div');
    banner.style.cssText = `
        position: fixed;
        top: 0;
        left: 0;
        width: 280px;
        height: 100vh;
        color: white;
        background: #0073bb;
        padding: 10px;
        z-index: 9999;
        display: flex;
        flex-direction: column;
        overflow-y: auto;
        box-sizing: border-box;
    `;

    const controls = document.createElement('div');
    controls.style.cssText = `display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px;`;

    const startBtn = document.createElement('button');
    const pauseBtn = document.createElement('button');
    startBtn.style.cssText = `padding: 8px 15px; cursor: pointer; font-weight: bold; border-radius: 4px; border: none;`;
    pauseBtn.style.cssText = `padding: 8px 15px; cursor: pointer; font-weight: bold; border-radius: 4px; border: none;`;
    startBtn.textContent = 'Start Monitoring';
    pauseBtn.textContent = 'Pause Monitoring';

    let autoClickEnabled = false;
    const autoClickBtn = document.createElement('button');
    autoClickBtn.style.cssText = `padding: 8px 15px; cursor: pointer; background: #ff4d4d; color: white; border: 2px solid white; border-radius: 4px; font-weight: bold;`;
    autoClickBtn.textContent = '\u{1F534} AutoClick OFF';
    // v0.9.3.13: single place that sets AutoClick (button toggle + auto-ON at Start)
    function setAutoClick(enabled) {
        autoClickEnabled = enabled;
        autoClickBtn.textContent = autoClickEnabled ? '\u{1F7E2} AutoClick ON' : '\u{1F534} AutoClick OFF';
        autoClickBtn.style.background = autoClickEnabled ? '#28a745' : '#ff4d4d';
        addStatusMessage(autoClickEnabled ? 'AutoClick ENABLED' : 'AutoClick DISABLED');
    }
    autoClickBtn.addEventListener('click', () => {
        setAutoClick(!autoClickEnabled);
    });

    let debugMode = false;
    const debugBtn = document.createElement('button');
    debugBtn.style.cssText = `padding: 8px 15px; cursor: pointer; background: #6c757d; color: white; border: 2px solid white; border-radius: 4px; font-weight: bold; font-size: 11px;`;
    debugBtn.textContent = '\u{1F41B} Debug OFF';
    // v0.9.3.13: single place that sets Debug (button toggle + auto-ON at Start)
    function setDebugMode(enabled) {
        debugMode = enabled;
        debugBtn.textContent = debugMode ? '\u{1F41B} Debug ON' : '\u{1F41B} Debug OFF';
        debugBtn.style.background = debugMode ? '#17a2b8' : '#6c757d';
        addStatusMessage(debugMode ? 'Debug mode ON' : 'Debug mode OFF');
    }
    debugBtn.addEventListener('click', () => {
        setDebugMode(!debugMode);
    });

    controls.appendChild(startBtn);
    controls.appendChild(pauseBtn);
    controls.appendChild(autoClickBtn);
    controls.appendChild(debugBtn);



    // ===== MANUAL STATE CHANGE - INPUT + DROPDOWN + BUTTON =====
    const manualContainer = document.createElement('div');
    manualContainer.style.cssText = `display: flex; flex-direction: column; gap: 4px; border-top: 1px solid rgba(255,255,255,0.3); padding-top: 8px; margin-top: 4px;`;

    const manualInput = document.createElement('input');
    manualInput.type = 'text';
    manualInput.placeholder = 'Agent login...';
    manualInput.style.cssText = `padding: 6px 10px; border-radius: 4px; border: 1px solid #ccc; font-size: 12px; color: #333;`;

    const stateSelect = document.createElement('select');
    stateSelect.style.cssText = `padding: 6px 10px; border-radius: 4px; border: 1px solid #ccc; font-size: 12px; color: #333; background: white;`;
    const optSystem = document.createElement('option');
    optSystem.value = 'System';
    optSystem.textContent = 'System Issue';
    const optOffline = document.createElement('option');
    optOffline.value = 'Offline';
    optOffline.textContent = 'Offline';
    const optMeeting = document.createElement('option');   // v0.9.3.17: manual change to Meeting
    optMeeting.value = 'Meeting';
    optMeeting.textContent = 'Meeting';
    stateSelect.appendChild(optSystem);
    stateSelect.appendChild(optOffline);
    stateSelect.appendChild(optMeeting);

    const manualBtn = document.createElement('button');
    manualBtn.style.cssText = `padding: 8px 15px; cursor: pointer; background: #ff8c00; color: white; border: 2px solid white; border-radius: 4px; font-weight: bold; font-size: 11px;`;
    manualBtn.textContent = 'Change State';
    manualBtn.addEventListener('click', async () => {
        const login = manualInput.value.trim().toLowerCase();
        const targetState = stateSelect.value;
        if (!login) {
            addStatusMessage('\u{26A0}\u{FE0F} Enter an agent login first');
            return;
        }

        // ===== DISCONNECT ALL / MEETING ALL (operator's own login) =====
        if (login === BOT_OPERATOR.trim().toLowerCase()) {
            // v0.9.3.17: Meeting selected -> everyone to Meeting; anything else -> Disconnect All (Offline), as before
            const massState = targetState === 'Meeting' ? 'Meeting' : 'Offline';
            const massLabel = massState === 'Meeting' ? 'Meeting All' : 'Disconnect All';
            addStatusMessage(massState === 'Meeting' ? '\u{1F4C5} Moving ALL agents to Meeting...' : '\u{1F6A8} Disconnecting ALL agents to Offline...');

            const table = findRelevantTable();
            if (!table) { addStatusMessage('\u{274C} Table not found'); return; }

            const idx = findColumnIndexes(table);
            if (idx.agent === -1 || idx.state === -1 || idx.team === -1) { addStatusMessage('❌ Missing required columns (Agent/State/Team)'); return; }
            const rows = table.querySelectorAll('tbody tr');
            let movedCount = 0;
            let failedCount = 0;

            for (const row of rows) {
                const cells = row.querySelectorAll('td');
                if (cells.length >= 5) {
                    const agentText = cells[idx.agent].textContent.trim();
                    const agentLogin = agentText.replace(/@amazon.*$/i, '').trim().toLowerCase();
                    const currentState = cells[idx.state].textContent.trim();

                    // Skip si ya está Offline, si ya está en el estado destino o si es el operador
                    // (Meeting All no conecta a nadie que esté Offline)
                    if (currentState === 'Offline' || currentState === massState || agentLogin === BOT_OPERATOR.trim().toLowerCase()) continue;

                    addStatusMessage(`\u{2699}\u{FE0F} Moving ${agentLogin} to ${massState}...`);
                    const targetCell = cells[idx.state];
                    const success = await openDropdownAndSelectState(targetCell, agentText, massState);

                    if (success) {
                        movedCount++;
                        logDisconnection(agentLogin, massState, currentState, massLabel, BOT_OPERATOR);
                        sendMovementLog(agentLogin, currentState, massState, massLabel, cells[idx.team].textContent.trim());
                        addStatusMessage(`\u{2705} ${agentLogin} \u{2192} ${massState}`);
                    } else {
                        failedCount++;
                        addStatusMessage(`\u{274C} Failed: ${agentLogin}`);
                    }

                    // Esperar 3.5s entre cada agente
                    await delay(3500);
                }
            }

            addStatusMessage(`\u{1F6A8} ${massLabel} complete: ${movedCount} moved, ${failedCount} failed`);
            manualInput.value = '';

            slackPost(OMS_WEBHOOK, massState === 'Meeting'
                ? ':calendar: *Meeting All executed*\n*' + slackEsc(BOT_OPERATOR) + '* moved *' + movedCount + ' agents* to Meeting. Failed: ' + failedCount + '\nTime: ' + slackTime()
                : ':rotating_light: *Disconnect All executed*\n*' + slackEsc(BOT_OPERATOR) + '* moved *' + movedCount + ' agents* to Offline. Failed: ' + failedCount + '\nTime: ' + slackTime());
            return;
        }

        // ===== SINGLE AGENT STATE CHANGE (lógica normal) =====
        addStatusMessage(`\u{2699}\u{FE0F} Searching for ${login}...`);

        const table = findRelevantTable();
        if (!table) { addStatusMessage('\u{274C} Table not found'); return; }

        const idx = findColumnIndexes(table);
        if (idx.agent === -1 || idx.state === -1) { addStatusMessage('❌ Missing required columns (Agent/State)'); return; }
        const rows = table.querySelectorAll('tbody tr');
        let targetCell = null;
        let agentFullName = '';
        let lmirManualTeam = 'N/A', lmirManualFrom = 'Manual';

        for (const row of rows) {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 5) {
                const agentText = cells[idx.agent].textContent.trim();
                const agentLogin = agentText.replace(/@amazon.*$/i, '').trim().toLowerCase();
                if (agentLogin === login) {
                    targetCell = cells[idx.state];
                    agentFullName = agentText;
                    lmirManualTeam = idx.team !== -1 ? cells[idx.team].textContent.trim() : 'N/A';
                    lmirManualFrom = targetCell.textContent.trim();
                    break;
                }
            }
        }

        if (!targetCell) {
            addStatusMessage(`\u{274C} Agent "${login}" not found in table`);
            return;
        }

        addStatusMessage(`\u{2699}\u{FE0F} Moving ${login} to ${targetState}...`);
        const success = await openDropdownAndSelectState(targetCell, agentFullName, targetState);
        if (success) {
            addStatusMessage(`\u{2705} ${login} \u{2192} ${targetState}`);
            logDisconnection(login, targetState, 'Manual', targetState, BOT_OPERATOR);
            sendMovementLog(login, lmirManualFrom, targetState, 'Manual Change', lmirManualTeam);
            manualInput.value = '';

            slackPost(OMS_WEBHOOK, ':gear: *Manual state change*\n*' + slackEsc(BOT_OPERATOR) + '* moved *' + slackEsc(slackLogin(login)) + '* to *' + slackEsc(targetState) + '* manually.\nTime: ' + slackTime());
        } else {
            addStatusMessage(`\u{274C} Failed to move ${login} to ${targetState}`);
        }
    });

    manualContainer.appendChild(manualInput);
    manualContainer.appendChild(stateSelect);
    manualContainer.appendChild(manualBtn);
    controls.appendChild(manualContainer);

    const statusDisplay = document.createElement('div');
    statusDisplay.style.cssText = `flex-grow: 1; overflow-y: auto; font-size: 11px; line-height: 1.4; border-top: 1px solid rgba(255,255,255,0.3); padding-top: 10px; margin-top: 10px;`;

    banner.appendChild(controls);
    banner.appendChild(statusDisplay);
    document.body.insertBefore(banner, document.body.firstChild);

    const rootDiv = document.querySelector('#root');
    if (rootDiv) rootDiv.style.marginLeft = '280px';
    const navbar = document.querySelector('#navbar');
    if (navbar) navbar.style.marginLeft = '280px';


    // ╔══════════════════════════════════════════════════════════════╗
    // ║  LMIR AUX THRESHOLDS (seconds). 0 or missing = not monitored ║
    // ╚══════════════════════════════════════════════════════════════╝
    const AUX_THRESHOLDS = {
        'Available': 3600,          // 1:00:00 - notification only (both channels)
        'After Contact Work': 3600, // 1:00:00 - notification only, NOT moved to Offline (v1.1.6; CAMP also shows it as "After Call Work")
        'Missed': 30,               // 0:00:30 - move to Offline (always, also with 0 Missed Contacts)
        'Break': 915,               // 0:15:15 - move to Offline
        'Break2': 915,              // 0:15:15 - move to Offline
        'Break3': 0,                // not monitored
        'Personal': 375,            // 0:06:15 - move to Offline
        'Lunch': 3615,              // 1:00:15 - move to Offline
        'System': 600               // 0:10:00 - move to Offline
    };
    const STATE_ALIASES = { 'After Call Work': 'After Contact Work' };

    // Email: notification from 30 min (both channels, repeated every 10 min), moved to Offline after 60 min
    const EMAIL_NOTIFY_THRESHOLD = 1800;    // 0:30:00
    const EMAIL_OFFLINE_THRESHOLD = 3600;   // 1:00:00
    const NOTIFY_REPEAT_MS = 10 * 60 * 1000;   // v1.1.10: every repeated alert (all AUX, notifications, Active Email): once every 10 min per agent

    // States moved to Offline by AutoClick when over the limit. The rest are notification only.
    // Missed: always moved to Offline, even with 0 Missed Contacts (set false to send 0-1 Missed back to Available)
    const MISSED_ALWAYS_OFFLINE = true;

    const AUTO_OFFLINE_STATES = ['Missed', 'Break', 'Break2', 'Break3', 'Personal', 'Lunch', 'System', 'Email'];   // v1.1.6: After Contact Work = notification only

    // No automatic disconnection by schedule (LMIR has no operation-hours rule)
    const OPERATION_HOURS = null;
    function isOutsideOperationHours() { return false; }

    // ACCOMMODATIONS: logins come from the LMIR Excel (section ACCOMMODATION_AGENTS); thresholds below
    const ACCOMMODATION_BREAK1_THRESHOLD = 2115;   // 0:35:15 Break
    const ACCOMMODATION_BREAK2_THRESHOLD = 1815;   // 0:30:15 Break2
    const ACCOMMODATION_BREAK3_THRESHOLD = 0;      // Break3 not monitored (set seconds to monitor it)
    const ACCOMMODATION_PERSONAL_THRESHOLD = 2175; // 0:36:15 Personal

    function getBreakThreshold(agentName, state) {
        const login = agentName.replace(/@amazon.*$/i, '').trim().toLowerCase();
        if (ACCOMMODATION_AGENTS.includes(login)) {
            if (state === 'Break') return ACCOMMODATION_BREAK1_THRESHOLD;
            if (state === 'Break2') return ACCOMMODATION_BREAK2_THRESHOLD;
            if (state === 'Break3') return ACCOMMODATION_BREAK3_THRESHOLD;
        }
        return AUX_THRESHOLDS[state] || 0;
    }

    // ===== OPERATOR (no Excel: any valid login) =====
    function hdIntegrityCheck() { return true; }
    function hdOperatorAllowed(login) { return /^[a-z][a-z0-9]{1,29}$/.test(String(login || '').trim().toLowerCase()); }
    var _hdAsking = false;
    function hdBotLabel() { try { return GM_info.script.name + ' v' + GM_info.script.version; } catch (e) { return 'LMIR Heimdall'; } }
    function hdAskOperator() {
        if (_hdAsking || hdOperatorAllowed(BOT_OPERATOR)) return;
        _hdAsking = true;
        try {
            while (true) {
                const v = (prompt(hdBotLabel() + ': enter your login to start the bot:') || '').trim().toLowerCase();
                if (!hdOperatorAllowed(v)) { alert('Please enter a valid login (letters and numbers only).'); continue; }
                BOT_OPERATOR = v;
                addStatusMessage('\u{1F464} Operator: ' + v);
                break;
            }
        } finally { _hdAsking = false; }
    }
    function hdIntegrityInit() { /* operator is asked once the LMIR config is loaded */ }

    // ╔══════════════════════════════════════════════════════════════╗
    // ║           SESSION VARIABLES                                  ║
    // ╚══════════════════════════════════════════════════════════════╝

    let isMonitoring = false;
    let cycleCount = 0;
    let monitoringTimeout = null;
    let disconnectionLog = [];


    // v1.1.8: ACTIVE EMAIL ALERT (any state, alert only, OMs channel). CAMP "Email-Active Contacts" + "Email-Contact Duration".
    //   1 active Email and Email-Contact Duration > 1:30:00 -> alert
    //   2+ active Emails -> alert right away (no time limit: a Specialist should never have 2 Emails open)
    //   repeated every 10 min per Specialist while it lasts; back to normal -> next case alerts at once
    const EMAIL_ACTIVE_SINGLE_THRESHOLD = 5400;   // 1:30:00
    const EMAIL_ACTIVE_MULTI_MIN = 2;
    let emailActiveLastAlert = {};   // login -> ms of last active-Email alert
    let emailActiveColsWarned = false;
    // v1.1.10: AUX alerts to the OMs (any AUX over its limit that is NOT moved: AutoClick OFF, failed, not found)
    // are repeated once every 10 min per Specialist+state, same as notifications and Active Email. Successful moves are always reported once.
    let auxLastAlert = {};   // login|state -> ms of last AUX alert to the OMs
    let notifyLastAlert = {};   // agent|state -> ms of last notification-only alert

    // ===== Session counters for enhanced log =====
    let sessionCounters = {
        totalDisconnected: 0,
        totalMovedToAvailable: 0,
        totalFailed: 0,
        totalManagerAlerts: 0,
        totalTeamAlerts: 0,
        totalUnconfirmed: 0
    };

    // ===== UTILITY FUNCTIONS =====

    function debugLog(...args) { if (debugMode) console.log('[CAMP Monitor]', ...args); }
    function getClassName(el) { return el ? (el.getAttribute('class') || '') : ''; }

    function addStatusMessage(message) {
        lastActivityAt = Date.now();
        const timestamp = new Date().toLocaleTimeString();
        const msg = document.createElement('div');
        msg.textContent = `${timestamp}: ${message}`;
        statusDisplay.appendChild(msg);
        statusDisplay.scrollTop = statusDisplay.scrollHeight;
        while (statusDisplay.children.length > 100) statusDisplay.removeChild(statusDisplay.firstChild);
    }

   function logDisconnection(agentName, state, duration, action, team) {
    disconnectionLog.push({
        time: new Date().toLocaleTimeString(),
        agent: agentName,
        team: team || 'N/A',
        state,
        duration,
        action: action || 'Offline'
    });
}

    // v0.9.3.12: after each state change, re-read the row to confirm it. If CAMP does not
    // refresh the row while paused and the panel shows many 'UNCONFIRMED' while CAMP shows the agent moved, set this to 'off'.
    //   'warn'   = default: move still counted, but a warning is shown if the row does not confirm it
    //   'strict' = an unconfirmed move is NOT counted (no team alert, no movement log)
    //   'off'    = no verification (v0.9.3.11 behavior)
    const VERIFY_STATE_CHANGE = 'warn';

    function parseTimeToSeconds(timeString) {
        if (!timeString) return 0;
        const trimmed = timeString.trim();
        const parts = trimmed.split(':');
        if (parts.length !== 3) {
            if (trimmed && trimmed !== '-' && trimmed !== '--') {
                console.warn('[Heimdall] Unreadable duration: "' + trimmed + '"');
                uiWarn(`⚠️ Unreadable duration(s) in CAMP, e.g. "${trimmed.substring(0, 20)}" (expected HH:MM:SS): treated as 0`, 'duration-format');
            }
            return 0;
        }
        return (parseInt(parts[0]) || 0) * 3600 + (parseInt(parts[1]) || 0) * 60 + (parseInt(parts[2]) || 0);
    }

    // ===== ANTI-THROTTLE: Web Worker Timer =====
    // Los setTimeout en background tabs se throttlean a 60s mínimo.
    // Un Web Worker NO se throttlea, así que lo usamos para los delays.

    const workerBlob = new Blob([`
        self.onmessage = function(e) {
            setTimeout(function() {
                self.postMessage(e.data);
            }, e.data.ms);
        };
    `], { type: 'application/javascript' });

    const workerURL = URL.createObjectURL(workerBlob);
    let timerWorker = new Worker(workerURL);

    let delayResolvers = {};
    let delayIdCounter = 0;

    timerWorker.onerror = function(e) { reportBg('❌ Timer worker error: ' + (e && e.message ? e.message : e) + ' (watchdog will recreate it within ~6 min)'); };

    timerWorker.onmessage = function(e) {
        try {
            return _timerOnMessage(e);
        } catch (err) {
            reportBg('❌ Timer callback error: ' + (err && err.message ? err.message : err), err);
        }
    };
    const _onWorkerError = timerWorker.onerror;
    const _onWorkerMessage = timerWorker.onmessage;
    // v0.9.3.12: used by the watchdog. Pending delays of the dead worker are dropped,
    // so a stuck cycle never resumes alongside the new one.
    function recreateTimerWorker() {
        try { timerWorker.terminate(); } catch (e) { console.warn('[Heimdall] worker terminate failed', e); }
        delayResolvers = {};
        timerWorker = new Worker(workerURL);
        timerWorker.onerror = _onWorkerError;
        timerWorker.onmessage = _onWorkerMessage;
    }

    function _timerOnMessage(e) {
        const id = e.data.id;
        if (delayResolvers[id]) {
            const fn = delayResolvers[id];
            delete delayResolvers[id];
            const ret = fn();
            if (ret && typeof ret.catch === 'function') ret.catch(function(err) { reportBg('❌ Async timer callback error: ' + (err && err.message ? err.message : err), err); });
        }
    }

    // ANTI-THROTTLE delay (NO se throttlea en background tabs):
    function delay(ms) {
        return new Promise(resolve => {
            const id = ++delayIdCounter;
            delayResolvers[id] = resolve;
            timerWorker.postMessage({ id, ms });
        });
    }

    // ANTI-THROTTLE cancellable timeout (reemplazo de setTimeout nativo para loops largos,
    // igual que el fix aplicado en Stitch): devuelve un id que se puede cancelar con clearWorkerTimeout.
    function setWorkerTimeout(callback, ms) {
        const id = ++delayIdCounter;
        delayResolvers[id] = callback;
        timerWorker.postMessage({ id, ms });
        return id;
    }

    function clearWorkerTimeout(id) {
        if (id && delayResolvers[id]) {
            delete delayResolvers[id];
        }
    }

    function formatSeconds(s) {
        return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }

    // ===== SESSION RESUME =====

    async function checkAndResumeSession() {
        const bodyText = document.body.textContent || '';
        const hasInactiveMessage = bodyText.includes('Session has been inactive for more than 5 Minute') ||
            bodyText.includes('session has been inactive');

        if (!hasInactiveMessage) return true;

        debugLog('Detected inactive session modal, attempting to resume...');
        addStatusMessage('\u{1F504} Session inactive detected, resuming...');

        const checkboxes = document.querySelectorAll('input[type="checkbox"]');
        for (const checkbox of checkboxes) {
            const label = checkbox.closest('label') || checkbox.parentElement;
            const labelText = label ? label.textContent.trim() : '';
            if (labelText.includes('Resume Auto Refresh') || labelText.includes('Resume')) {
                if (!checkbox.checked) {
                    simulateClick(checkbox);
                    debugLog('Clicked Resume Auto Refresh checkbox');
                    await delay(1000);
                }
                const modal = checkbox.closest('[class*="modal"], [class*="dialog"], [class*="popup"], [role="dialog"], [role="alertdialog"]');
                if (modal) {
                    const confirmBtn = modal.querySelector('button[type="submit"], button.primary, button[class*="primary"], button[class*="confirm"]');
                    if (confirmBtn) {
                        simulateClick(confirmBtn);
                        await delay(1000);
                    }
                }
                addStatusMessage('\u{2705} Clicked Resume Auto Refresh checkbox');
                await delay(2000);
                return true;
            }
        }

        const allLabels = document.querySelectorAll('label, span, div');
        for (const el of allLabels) {
            if (el.childElementCount <= 2 && el.textContent.trim().includes('Resume Auto Refresh')) {
                simulateClick(el);
                debugLog('Clicked element containing "Resume Auto Refresh"');
                await delay(1000);

                const innerCheckbox = el.querySelector('input[type="checkbox"]');
                if (innerCheckbox && !innerCheckbox.checked) {
                    simulateClick(innerCheckbox);
                    await delay(500);
                }

                addStatusMessage('\u{2705} Resumed session via label click');
                await delay(2000);
                return true;
            }
        }

        const allButtons = document.querySelectorAll('button');
        for (const btn of allButtons) {
            if (banner.contains(btn)) continue;
            const btnText = btn.textContent.trim();
            if (btnText.includes('Resume Auto Refresh') || btnText === 'Resume') {
                simulateClick(btn);
                debugLog('Clicked Resume Auto Refresh button');
                addStatusMessage('\u{2705} Clicked Resume button');
                await delay(2000);
                return true;
            }
        }

        const visibleCheckboxes = document.querySelectorAll('input[type="checkbox"]');
        for (const cb of visibleCheckboxes) {
            const rect = cb.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && !cb.checked) {
                const parent = cb.closest('[class*="modal"], [class*="dialog"], [class*="alert"], [class*="popup"], [role="dialog"], [role="alertdialog"]');
                if (parent || isInFloatingContext(cb)) {
                    simulateClick(cb);
                    debugLog('Clicked checkbox in modal context');
                    addStatusMessage('\u{2705} Clicked resume checkbox (fallback)');
                    await delay(2000);
                    return true;
                }
            }
        }

        addStatusMessage('\u{26A0}\u{FE0F} Could not find Resume Auto Refresh control');
        return false;
    }

    // ===== ENHANCED DISCONNECTION LOG WITH SUMMARY =====

    let sessionLogSent = false;
    function sessionLogText() {
        let t = ':bar_chart: *LMIR Heimdall - session summary* (Bot: ' + slackEsc(BOT_OPERATOR) + ') - ' + new Date().toLocaleString() + '\n' +
            '• Moved to Offline: ' + sessionCounters.totalDisconnected + '\n' +
            '• Moved to Available: ' + sessionCounters.totalMovedToAvailable + '\n' +
            '• Failed attempts: ' + sessionCounters.totalFailed + '\n' +
            '• Unconfirmed moves: ' + (sessionCounters.totalUnconfirmed || 0) + '\n' +
            '• OM alerts sent: ' + sessionCounters.totalManagerAlerts;
        // v1.1.4: the per-movement list is no longer posted to Slack; movements go to the SharePoint list LMIR_Heimdall_Movements_Log
        return t;
    }
    function sendLogToWebhook(viaBeacon) {
        // v1.1.5: no session summary is posted to Slack when the bot stops (counters stay in the panel)
        debugLog(sessionLogText()); return;
        if (sessionLogSent) return;
        if (disconnectionLog.length === 0 && sessionCounters.totalDisconnected === 0 && sessionCounters.totalManagerAlerts === 0) return;
        sessionLogSent = true;
        if (viaBeacon) slackBeacon(OMS_WEBHOOK, sessionLogText()); else slackPost(OMS_WEBHOOK, sessionLogText());
    }
    window.addEventListener('beforeunload', () => { if (isMonitoring) sendLogToWebhook(true); });
    window.addEventListener('pagehide', () => { sendLogToWebhook(); });


    // ===== EXTRACT HEADER TEXT =====

    function extractHeaderText(cell) {
        const boldDiv = cell.querySelector('div[style*="font-weight: bold"]');
        if (boldDiv) return boldDiv.textContent.trim();
        const span = cell.querySelector('span');
        if (span) return span.textContent.trim();
        for (const child of cell.childNodes) {
            if (child.nodeType === Node.TEXT_NODE && child.textContent.trim()) return child.textContent.trim();
        }
        return cell.innerText?.split('\n')[0]?.trim() || cell.textContent.trim();
    }

    // ===== REACT-COMPATIBLE EVENT HELPERS =====

    function setNativeValue(element, value) {
        const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        const prototype = Object.getPrototypeOf(element);
        const prototypeValueSetter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (prototypeValueSetter && valueSetter !== prototypeValueSetter) {
            prototypeValueSetter.call(element, value);
        } else {
            valueSetter.call(element, value);
        }
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // ===== SIMULATE CLICK (Enhanced for AWS UI Cloudscape - onMouseDown || onClick || onPointerDown) =====

    function simulateClick(element) {
        if (!element) return;

        // Buscar React internal props
        const reactPropsKey = Object.keys(element).find(key =>
            key.startsWith('__reactProps$') || key.startsWith('__reactEvents$')
        );

        if (reactPropsKey) {
            const props = element[reactPropsKey];
            // Cloudscape usa onMouseDown para selección de opciones en dropdowns
            const handler = props?.onMouseDown || props?.onClick || props?.onPointerDown;
            if (handler) {
                try {
                    const syntheticEvent = {
                        preventDefault: () => {},
                        stopPropagation: () => {},
                        nativeEvent: new MouseEvent('mousedown'),
                        target: element,
                        currentTarget: element,
                        bubbles: true,
                        cancelable: true,
                        type: handler === props?.onMouseDown ? 'mousedown' : 'click',
                        button: 0,
                        clientX: element.getBoundingClientRect().left + element.getBoundingClientRect().width / 2,
                        clientY: element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2
                    };
                    handler(syntheticEvent);
                    return;
                } catch (e) {
                    debugLog('React handler failed:', e.message);
                }
            }
        }

        // Fallback: full DOM event sequence
        const rect = element.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        const opts = { bubbles: true, cancelable: true, view: document.defaultView, clientX: x, clientY: y, screenX: x, screenY: y };
        const pOpts = { bubbles: true, cancelable: true, clientX: x, clientY: y, screenX: x, screenY: y, pointerId: 1, pointerType: 'mouse' };

        element.dispatchEvent(new PointerEvent('pointerover', pOpts));
        element.dispatchEvent(new PointerEvent('pointerenter', { ...pOpts, bubbles: false }));
        element.dispatchEvent(new PointerEvent('pointerdown', { ...pOpts, button: 0 }));
        element.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
        element.dispatchEvent(new MouseEvent('mouseover', opts));
        element.dispatchEvent(new MouseEvent('mousedown', { ...opts, button: 0 }));
        element.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
        element.dispatchEvent(new MouseEvent('mouseup', { ...opts, button: 0 }));
        element.dispatchEvent(new MouseEvent('click', { ...opts, button: 0 }));
        element.dispatchEvent(new PointerEvent('pointerup', { ...pOpts, button: 0 }));
    }

    function simulateTyping(element, text) {
        element.focus();
        setNativeValue(element, '');
        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            element.dispatchEvent(new KeyboardEvent('keydown', { key: char, bubbles: true }));
            element.dispatchEvent(new KeyboardEvent('keypress', { key: char, bubbles: true }));
            setNativeValue(element, text.substring(0, i + 1));
            element.dispatchEvent(new KeyboardEvent('keyup', { key: char, bubbles: true }));
        }
    }

    // ===== TABLE FINDING AND PARSING =====

    function findRelevantTable() {
        const tables = document.querySelectorAll('table');
        let target = null;
        tables.forEach(table => {
            const headers = table.querySelectorAll('th');
            let found = 0;
            const required = ['Agent', 'Team', 'State', 'Profile', 'Duration'];
            headers.forEach(cell => { if (required.includes(extractHeaderText(cell))) found++; });
            if (found >= required.length) target = table;
        });
        return target;
    }

    function findColumnIndexes(table) {
        const headers = table.querySelectorAll('th');
        let idx = { agent: -1, team: -1, state: -1, duration: -1, profile: -1, outageTime: -1, breakTime: -1, break2Time: -1, break3Time: -1, lunchTime: -1, personalTime: -1, missedContacts: -1, emailActive: -1, emailDuration: -1 };
        headers.forEach((cell, i) => {
            const t = extractHeaderText(cell);
            if (t === 'Agent') idx.agent = i;
            else if (t === 'Team') idx.team = i;
            else if (t === 'State') idx.state = i;
            else if (t === 'Duration') idx.duration = i;
            else if (t === 'Profile') idx.profile = i;
            else if (t === 'Outage Time') idx.outageTime = i;
            else if (t === 'Break Time') idx.breakTime = i;
            else if (t === 'Break2 Time') idx.break2Time = i;
            else if (t === 'Break3 Time') idx.break3Time = i;
            else if (t === 'Lunch Time') idx.lunchTime = i;
            else if (t === 'Personal Time') idx.personalTime = i;
            else if (t === 'Missed Contacts') idx.missedContacts = i;
            else if (t === 'Email-Active Contacts') idx.emailActive = i;      // v0.9.3.18
            else if (t === 'Email-Contact Duration') idx.emailDuration = i;   // v0.9.3.18
        });
        if (idx.agent === -1 || idx.team === -1 || idx.state === -1 || idx.duration === -1 || idx.profile === -1) {
            headers.forEach((cell, i) => {
                const raw = cell.textContent.trim();
                if (idx.agent === -1 && raw.includes('Agent')) idx.agent = i;
                else if (idx.team === -1 && raw.includes('Team')) idx.team = i;
                else if (idx.state === -1 && raw.includes('State')) idx.state = i;
                else if (idx.duration === -1 && raw.includes('Duration') && !raw.includes('Contact Duration')) idx.duration = i;
                else if (idx.profile === -1 && raw.includes('Profile')) idx.profile = i;
                else if (idx.outageTime === -1 && raw.includes('Outage Time')) idx.outageTime = i;
                else if (idx.breakTime === -1 && raw.includes('Break Time')) idx.breakTime = i;
                else if (idx.break2Time === -1 && raw.includes('Break2 Time')) idx.break2Time = i;
                else if (idx.break3Time === -1 && raw.includes('Break3 Time')) idx.break3Time = i;
                else if (idx.lunchTime === -1 && raw.includes('Lunch Time')) idx.lunchTime = i;
                else if (idx.personalTime === -1 && raw.includes('Personal Time')) idx.personalTime = i;
                else if (idx.missedContacts === -1 && raw.includes('Missed Contacts')) idx.missedContacts = i;
            });
        }
        return idx;
    }

    function findAgentStateCell(agentName) {
        const table = findRelevantTable();
        if (!table) return null;
        const idx = findColumnIndexes(table);
        if (idx.agent === -1 || idx.state === -1) return null;
        const rows = table.querySelectorAll('tbody tr');
        for (const row of rows) {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 5 && cells[idx.agent].textContent.trim() === agentName) return cells[idx.state];
        }
        return null;
    }

    // ===== POST-DROPDOWN AGENT VERIFICATION =====

    function verifyAgentFromRow(stateCell, expectedAgentName) {
        const row = stateCell.closest('tr');
        if (!row) {
            debugLog('VERIFY: Could not find parent <tr> from stateCell');
            return false;
        }

        const table = findRelevantTable();
        if (!table) {
            debugLog('VERIFY: Table not found');
            return false;
        }

        const idx = findColumnIndexes(table);
        if (idx.agent === -1) {
            debugLog('VERIFY: Agent column index not found');
            return false;
        }

        const cells = row.querySelectorAll('td');
        if (cells.length <= idx.agent) {
            debugLog('VERIFY: Row does not have enough cells');
            return false;
        }

        const actualAgentName = cells[idx.agent].textContent.trim();

        if (actualAgentName === expectedAgentName) {
            debugLog(`VERIFY OK: Row agent "${actualAgentName}" matches expected "${expectedAgentName}"`);
            return true;
        } else {
            debugLog(`VERIFY FAILED: Row agent "${actualAgentName}" does NOT match expected "${expectedAgentName}"`);
            return false;
        }
    }

    // ===== SORT BY AGENT =====

    function clickAgentHeader() {
        const table = findRelevantTable();
        if (!table) return false;
        const headers = table.querySelectorAll('th');
        let agentHeader = null;
        headers.forEach(cell => { if (extractHeaderText(cell) === 'Agent') agentHeader = cell; });
        if (agentHeader) {
            const target = agentHeader.querySelector('button') || agentHeader.querySelector('[role="button"]') || agentHeader.querySelector('div[style*="font-weight: bold"]') || agentHeader.querySelector('div') || agentHeader;
            simulateClick(target);
            addStatusMessage('\u{1F504} Sorted by Agent');
            return true;
        }
        addStatusMessage('\u{26A0}\u{FE0F} Agent header not found');
        return false;
    }

    // ===== CAMP PAUSE BUTTON =====

    function clickCampPauseButton() {
        const pause = document.querySelector('button[data-testid="metrics-datatable-pause"]');
        if (pause) {
            simulateClick(pause);
            addStatusMessage('\u{23F8}\u{FE0F} CAMP Paused');
            return true;
        }
        addStatusMessage('\u{26A0}\u{FE0F} Pause button not found');
        return false;
    }

    // ===== CAMP PLAY/RESUME BUTTON =====

    function clickCampPlayButton() {
        const play = document.querySelector('button[data-testid="metrics-datatable-play"]');
        if (play) {
            simulateClick(play);
            addStatusMessage('\u{25B6}\u{FE0F} CAMP Resumed (Play)');
            return true;
        }
        addStatusMessage('\u{26A0}\u{FE0F} Play button not found');
        return false;
    }

    // ===== AWS UI CLOUDSCAPE DROPDOWN - STATE SELECTION =====

    async function selectStateFromDropdown(stateName) {
        debugLog(`selectStateFromDropdown: Looking for "${stateName}"...`);

        // Strategy 1: Find <li role="option"> containing <span data-value="StateName">
        const allOptions = document.querySelectorAll('li[role="option"]');
        for (const li of allOptions) {
            const dataValueSpan = li.querySelector(`span[data-value="${stateName}"]`);
            if (dataValueSpan && li.getBoundingClientRect().width > 0) {
                debugLog(`Strategy 1: Found li with span[data-value="${stateName}"], clicking li...`);
                simulateClick(li);
                await delay(300);
                simulateClick(dataValueSpan);
                await delay(200);
                return true;
            }
        }

        // Strategy 2: Find <li role="option"> containing <span title="StateName">
        for (const li of allOptions) {
            const titleSpan = li.querySelector(`span[title="${stateName}"]`);
            if (titleSpan && li.getBoundingClientRect().width > 0) {
                debugLog(`Strategy 2: Found li with span[title="${stateName}"], clicking li...`);
                simulateClick(li);
                await delay(300);
                simulateClick(titleSpan);
                await delay(200);
                return true;
            }
        }

        // Strategy 3: Find any visible <li role="option"> whose label text matches exactly
        for (const li of allOptions) {
            const labelSpan = li.querySelector('span[class*="label"]');
            if (labelSpan && labelSpan.textContent.trim() === stateName && li.getBoundingClientRect().width > 0) {
                debugLog(`Strategy 3: Found li with label text "${stateName}", clicking li...`);
                simulateClick(li);
                await delay(300);
                return true;
            }
        }

        // Strategy 4: Fallback - mousedown/mouseup/click on matching li
        for (const li of allOptions) {
            const dataValueSpan = li.querySelector(`span[data-value="${stateName}"]`);
            if (dataValueSpan && li.getBoundingClientRect().width > 0) {
                const rect = li.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                li.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
                await delay(100);
                li.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
                await delay(100);
                li.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
                await delay(300);
                debugLog(`Strategy 4: Mousedown approach for "${stateName}"`);
                return true;
            }
        }

        debugLog(`selectStateFromDropdown: "${stateName}" NOT FOUND in dropdown`);
        return false;
    }

    // ===== OPEN DROPDOWN, VERIFY AGENT, AND SELECT STATE =====

    async function openDropdownAndSelectState(stateCell, agentName, targetState) {
        try {
            const clickTarget = findDropdownTrigger(stateCell);
            debugLog(`Opening dropdown for ${agentName}, target: ${targetState}`);
            simulateClick(clickTarget || stateCell);
            await delay(1500);

            const isCorrectAgent = verifyAgentFromRow(stateCell, agentName);
            if (!isCorrectAgent) {
                addStatusMessage(`\u{1F6AB} WRONG AGENT: Dropdown opened for wrong row, expected ${agentName}. Closing...`);
                closeOpenDropdown();
                await delay(500);
                return false;
            }
            addStatusMessage(`\u{2705} Verified: ${agentName} confirmed before state change`);

            let success = await selectStateFromDropdown(targetState);

            if (!success) {
                debugLog(`First attempt failed for ${agentName}, retrying...`);
                closeOpenDropdown();
                await delay(1000);

                const freshCell = findAgentStateCell(agentName);
                if (freshCell) {
                    const retry = findDropdownTrigger(freshCell);
                    simulateClick(retry || freshCell);
                    await delay(1500);

                    const isCorrectRetry = verifyAgentFromRow(freshCell, agentName);
                    if (!isCorrectRetry) {
                        addStatusMessage(`\u{1F6AB} WRONG AGENT on retry: expected ${agentName}. Closing...`);
                        closeOpenDropdown();
                        await delay(500);
                        return false;
                    }

                    success = await selectStateFromDropdown(targetState);
                }
            }

            if (!success) {
                debugLog(`Second attempt failed for ${agentName}, trying mousedown approach...`);
                closeOpenDropdown();
                await delay(1000);

                const freshCell2 = findAgentStateCell(agentName);
                if (freshCell2) {
                    const retry2 = findDropdownTrigger(freshCell2);
                    simulateClick(retry2 || freshCell2);
                    await delay(1500);

                    const isCorrectRetry2 = verifyAgentFromRow(freshCell2, agentName);
                    if (!isCorrectRetry2) {
                        addStatusMessage(`\u{1F6AB} WRONG AGENT on 3rd attempt: expected ${agentName}. Closing...`);
                        closeOpenDropdown();
                        await delay(500);
                        return false;
                    }

                    const allOptions = document.querySelectorAll('li[role="option"]');
                    for (const li of allOptions) {
                        const span = li.querySelector(`span[data-value="${targetState}"]`);
                        if (span && li.getBoundingClientRect().width > 0) {
                            const rect = li.getBoundingClientRect();
                            const x = rect.left + rect.width / 2;
                            const y = rect.top + rect.height / 2;
                            li.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
                            await delay(100);
                            li.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
                            await delay(100);
                            li.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
                            await delay(300);
                            success = true;
                            debugLog(`Mousedown approach succeeded for ${agentName} -> ${targetState}`);
                            break;
                        }
                    }
                }
            }

            if (success && VERIFY_STATE_CHANGE !== 'off') {
                // v0.9.3.12: a click is not proof. Re-read the row and confirm the new state.
                let confirmed = false;
                for (let attempt = 0; attempt < 3 && !confirmed; attempt++) {
                    await delay(1500);
                    const cellNow = findAgentStateCell(agentName);
                    const stateNow = cellNow ? cellNow.textContent.trim() : '';
                    confirmed = stateNow === targetState || stateNow.indexOf(targetState) === 0;
                    if (!confirmed) debugLog(`VERIFY STATE ${agentName}: expected ${targetState}, row shows "${stateNow}" (attempt ${attempt + 1})`);
                }
                if (!confirmed) {
                    sessionCounters.totalUnconfirmed = (sessionCounters.totalUnconfirmed || 0) + 1;
                    if (VERIFY_STATE_CHANGE === 'strict') {
                        addStatusMessage(`\u{26A0}\u{FE0F} ${agentName}: click sent but row does not show ${targetState} — NOT counted as moved`);
                        success = false;
                    } else {
                        addStatusMessage(`\u{26A0}\u{FE0F} UNCONFIRMED: ${agentName} -> ${targetState} (row not updated yet; check CAMP)`);
                    }
                }
            }
            if (success) {
                addStatusMessage(`\u{2705} ${agentName} -> ${targetState}`);
            } else {
                addStatusMessage(`\u{26A0}\u{FE0F} Failed: ${agentName} -> ${targetState}`);
                closeOpenDropdown();
            }

            await delay(1000);
            return success;
        } catch (error) {
            addStatusMessage(`\u{274C} Error: ${agentName} -> ${targetState}: ${error.message}`);
            closeOpenDropdown();
            return false;
        }
    }

    // ===== CHANGE AGENT STATE TO OFFLINE =====

    async function changeAgentStateToOffline(stateCell, agentName) {
        return await openDropdownAndSelectState(stateCell, agentName, 'Offline');
    }

    // ===== CHANGE AGENT STATE TO AVAILABLE =====

    async function changeAgentStateToAvailable(stateCell, agentName) {
        return await openDropdownAndSelectState(stateCell, agentName, 'Available');
    }

    // ===== DROPDOWN HELPERS =====

    function findDropdownTrigger(stateCell) {
        const btn = stateCell.querySelector('button[class*="button-trigger"]') || stateCell.querySelector('[data-testid="aux-dropdown"] button');
        if (btn) return btn;

        const selectors = ['button', '[role="button"]', '[role="combobox"]', '[class*="trigger"]', '[class*="select"]', '[class*="dropdown"]', '[tabindex="0"]'];
        for (const s of selectors) {
            const el = stateCell.querySelector(s);
            if (el && el.getBoundingClientRect().width > 0 && !el.hasAttribute('data-testid')) return el;
        }
        const divs = stateCell.querySelectorAll('div');
        for (const d of divs) { if (d.getBoundingClientRect().width > 20) return d; }
        return null;
    }

    function closeOpenDropdown() {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        setWorkerTimeout(() => { document.body.click(); }, 200);
    }

    function isInFloatingContext(element) {
        let parent = element.parentElement, depth = 0;
        while (parent && depth < 20) {
            const style = window.getComputedStyle(parent);
            const role = parent.getAttribute('role');
            const cn = getClassName(parent).toLowerCase();
            const z = parseInt(style.zIndex);
            if (style.position === 'fixed' || style.position === 'absolute' || (z && z > 100) ||
                role === 'listbox' || role === 'menu' || role === 'dialog' || role === 'presentation' ||
                cn.includes('portal') || cn.includes('overlay') || cn.includes('popover') ||
                cn.includes('dropdown') || cn.includes('popup') || cn.includes('floating') || cn.includes('menu') ||
                parent.hasAttribute('data-portal') || parent.hasAttribute('data-overlay')) {
                if (parent !== banner && !banner.contains(parent)) return true;
            }
            parent = parent.parentElement; depth++;
        }
        return false;
    }


    // ===== MAIN MONITORING CYCLE =====


    // ===== v0.9.3.12: CYCLE WRAPPER + WATCHDOG =====
    // The wrapper guarantees the next cycle is always scheduled, even if the body throws.
    // cycleGen discards a stale (hung) cycle if the watchdog had to restart the loop.

    function scheduleNextCycle(ms, gen) {
        if (gen !== cycleGen) return; // stale cycle: ignore
        if (!isMonitoring) return;
        if (monitoringTimeout) clearWorkerTimeout(monitoringTimeout);
        cycleScheduledGen = gen;
        monitoringTimeout = setWorkerTimeout(monitoringCycle, ms);
    }

    async function monitoringCycle() {
        if (!isMonitoring) return;
        const myGen = ++cycleGen;
        cycleInProgress = true;
        lastActivityAt = Date.now();

        // LOW #10: refresh the Excel config every WEBHOOK_CACHE_DURATION (non-blocking).
        if (Date.now() - lastWebhookAttempt > WEBHOOK_CACHE_DURATION) {
            lastWebhookAttempt = Date.now();
            refreshWebhooks().then(function(ok) {
                if (ok) addStatusMessage('🔄 LMIR config refreshed (' + webhookSource + ')');
                else uiWarn('⚠️ Webhook config refresh failed, keeping current config');
                if (!ok || webhookSource === 'cache') warmSharePointAndRetry('refresh failed');
            });
        }

        try {
            await monitoringCycleBody(myGen);
        } catch (error) {
            reportBg('❌ Cycle error: ' + (error && error.message ? error.message : error) + ' — next cycle in 60s', error);
        } finally {
            if (myGen === cycleGen) {
                cycleInProgress = false;
                if (isMonitoring && cycleScheduledGen !== myGen) {
                    scheduleNextCycle(60000, myGen);
                }
            }
        }
    }

    // Watchdog: if the bot is "running" but nothing has happened for 6 minutes
    // (hung cycle or dead timer worker), restart the loop and say so in the panel.
    const WATCHDOG_STALL_MS = 6 * 60 * 1000;
    setInterval(function() {
        if (!isMonitoring) return;
        if (Date.now() - lastActivityAt < WATCHDOG_STALL_MS) return;
        reportBg('🐕 Watchdog: no activity for 6 min (cycle stuck or timer stopped). Restarting monitoring loop...');
        cycleGen++; // invalidate the stuck cycle
        try { recreateTimerWorker(); } catch (e) { reportBg('❌ Could not recreate timer worker: ' + (e && e.message ? e.message : e)); }
        cycleInProgress = false;
        if (monitoringTimeout) { clearWorkerTimeout(monitoringTimeout); monitoringTimeout = null; }
        lastActivityAt = Date.now();
        monitoringCycle();
    }, 60000);

    async function monitoringCycleBody(myGen) {
        if (!isMonitoring || myGen !== cycleGen) return;

        cycleCount++;

        const sessionOk = await checkAndResumeSession();
        if (myGen !== cycleGen) return;
        if (!sessionOk) {
            addStatusMessage('\u26A0\uFE0F Session could not be resumed, retrying in 30s...');
            scheduleNextCycle(30000, myGen);
            return;
        }

        addStatusMessage('\uD83D\uDD01 === Cycle start ===');

        // ===== AUTO-DISCONNECT OUTSIDE OPERATION HOURS =====
        if (isOutsideOperationHours()) {
            addStatusMessage('⛔ FUERA DE HORARIO OPERATIVO - Desconectando todos los agentes...');

            const table = findRelevantTable();
            if (table) {
                const idx = findColumnIndexes(table);
                if (idx.agent === -1 || idx.state === -1 || idx.team === -1) throw new Error('Missing required columns (Agent/State/Team) in outside-hours check');
                const rows = table.querySelectorAll('tbody tr');
                let movedCount = 0;
                let failedCount = 0;

                for (const row of rows) {
                    const cells = row.querySelectorAll('td');
                    if (cells.length >= 5) {
                        const agentText = cells[idx.agent].textContent.trim();
                        const agentLogin = agentText.replace(/@amazon.*$/i, '').trim().toLowerCase();
                        const currentState = cells[idx.state].textContent.trim();

                        // Skip si ya está Offline
                        if (currentState === 'Offline') continue;

                        addStatusMessage(`⏳ Moving ${agentLogin} to Offline (fuera de horario)...`);
                        const stateCell = cells[idx.state];
                        const success = await openDropdownAndSelectState(stateCell, agentText, 'Offline');

                        if (success) {
                            movedCount++;
                            const teamName = cells[idx.team].textContent.trim();
                            logDisconnection(agentLogin, 'Offline', currentState, 'Outside Hours', teamName);
                            sendMovementLog(agentLogin, currentState, 'Offline', 'Outside Operation Hours', teamName);
                            addStatusMessage(`✅ ${agentLogin} → Offline`);
                        } else {
                            failedCount++;
                            addStatusMessage(`❌ Failed: ${agentLogin}`);
                        }

                        // Esperar 3.5s entre cada agente
                        await delay(3500);
                        if (!isMonitoring || myGen !== cycleGen) return;
                    }
                }

                addStatusMessage(`⛔ Fuera de horario: ${movedCount} desconectados, ${failedCount} fallidos`);
            } else {
                addStatusMessage('⚠️ Table not found (outside hours check)');
            }

            addStatusMessage('⏳ Next cycle in 60s...');
            scheduleNextCycle(60000, myGen);
            return;
        }

        // ===== CHECK REFRESH STOPPED =====
        const refreshStoppedEl = document.querySelector('div.awsui_child_18582_66aol_97 a.awsui_disabled_vjswe_10957_198');
        const refreshStoppedByText = refreshStoppedEl && refreshStoppedEl.textContent.trim().includes('Refresh Stopped');
        const isRefreshStopped = refreshStoppedEl && refreshStoppedByText;
        // v0.9.3.17: quick fix first. Click CAMP's "Submit" and wait for "Next Refresh in: N seconds".
        function rsFindSubmit() {
            const vis = function (e) { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const all = Array.from(document.querySelectorAll('a, button')).filter(function (e) { return e.textContent.trim() === 'Submit' && vis(e); });
            return all.find(function (e) { return e.tagName === 'A' && e.closest('p'); })   // the link in the refresh message
                || all.find(function (e) { return e.tagName === 'A'; })
                || all[0] || null;                                                         // fallback: the report's Submit button
        }
        function rsStillStopped() {
            const el = document.querySelector('div.awsui_child_18582_66aol_97 a.awsui_disabled_vjswe_10957_198');
            if (el && el.textContent.trim().includes('Refresh Stopped')) return true;
            return Array.from(document.querySelectorAll('a, button')).some(function (x) { return x.textContent.trim() === 'Refresh Stopped'; });
        }
        function rsNextRefreshVisible() {
            return Array.from(document.querySelectorAll('div, span, p')).some(function (e) {
                const t = e.textContent;
                if (t.length > 60 || !/^\s*Next Refresh in:?\s*\d+/i.test(t)) return false;
                const r = e.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            });
        }
        if (isRefreshStopped) {
            addStatusMessage('\uD83D\uDEA8 CAMP Refresh Stopped detected! Trying Submit first...');
            const rsBtn = rsFindSubmit();
            let rsFixed = false;
            if (rsBtn) {
                rpClick(rsBtn);
                for (let i = 0; i < 15 && !rsFixed; i++) {
                    await delay(1000);
                    if (!isMonitoring || myGen !== cycleGen) return;
                    rsFixed = !rsStillStopped() && rsNextRefreshVisible();
                }
            } else {
                addStatusMessage('\u26A0\uFE0F Submit not found on the page');
            }
            if (rsFixed) {
                addStatusMessage('\u2705 Submit worked: "Next Refresh" is back, no alert needed. Next cycle in 5s...');
                scheduleNextCycle(5000, myGen);
                return;
            }
            addStatusMessage('\u274C Still Refresh Stopped after Submit: sending alert');

            slackPost(OMS_WEBHOOK, ':warning: *CAMP connection problem* (Bot: ' + slackEsc(BOT_OPERATOR) + ')\nCAMP shows *"Refresh Stopped"*: the metrics table is NOT updating. The bot tried *Submit* and it did not recover. Please check the CAMP session and refresh it.\nTime: ' + slackTime());
            addStatusMessage('\u23F3 Next cycle in 60s...');
            scheduleNextCycle(60000, myGen);
            return;
        }

        clickAgentHeader();

        await delay(3000);
        if (!isMonitoring || myGen !== cycleGen) return;
        await checkAndResumeSession();
        if (!isMonitoring || myGen !== cycleGen) return;
        clickCampPauseButton();

        await delay(3000);
        if (!isMonitoring || myGen !== cycleGen) return;
        await checkAndResumeSession();
        if (!isMonitoring || myGen !== cycleGen) return;

        try {
            await processTableData();
            if (myGen !== cycleGen) return;
        } catch (error) {
            addStatusMessage(`\u274C Error: ${error.message}`);
        }

        await delay(3000);
        if (!isMonitoring || myGen !== cycleGen) return;
        const playFound = clickCampPlayButton();
        if (!playFound) {
            addStatusMessage('\u26A0\uFE0F Play button not found - bypassing, ending cycle...');
        }

        if (!isMonitoring || myGen !== cycleGen) return;
        addStatusMessage('\u23F3 Next cycle in 60s...');
        scheduleNextCycle(60000, myGen);
    }

    // ===== PROCESS TABLE DATA (LMIR) =====
    async function processTableData() {
        const _gen = cycleGen;
        const table = findRelevantTable();
        if (!table) { addStatusMessage('\u{26A0}\u{FE0F} Table not found'); return; }

        const idx = findColumnIndexes(table);
        if (idx.agent === -1 || idx.team === -1 || idx.state === -1 || idx.duration === -1 || idx.profile === -1) {
            addStatusMessage('\u{274C} Missing required columns');
            return;
        }
        if (idx.missedContacts === -1) {
            addStatusMessage('\u{26A0}\u{FE0F} "Missed Contacts" column not found - Missed logic will default to Offline');
        }

        let allAlerts = [];          // over the limit in an AUTO_OFFLINE state (AutoClick queue)
        let notifyAlerts = [];       // notification only (Email 30-60 min, Available)
        let offlineAlerts = [];
        let availableAlerts = [];
        let stateChangeQueue = [];
        const notifySeen = new Set();
        const emailActiveAlerts = [];
        const emailActiveSeen = new Set();
        const emailColsOk = idx.emailActive !== -1 && idx.emailDuration !== -1;
        const rows = table.querySelectorAll('tbody tr');

        rows.forEach(row => {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 5) {
                const rawState = cells[idx.state].textContent.trim();
                const state = STATE_ALIASES[rawState] || rawState;
                const durationText = cells[idx.duration].textContent.trim();
                const duration = parseTimeToSeconds(durationText);
                const agentName = cells[idx.agent].textContent.trim();
                const team = cells[idx.team].textContent.trim();

                // ===== v1.1.8: ACTIVE EMAIL (any state, alert only) =====
                if (emailColsOk && cells.length > Math.max(idx.emailActive, idx.emailDuration)) {
                    const emActive = parseInt(cells[idx.emailActive].textContent.trim(), 10) || 0;
                    const emText = cells[idx.emailDuration].textContent.trim() || '00:00:00';
                    const emSec = parseTimeToSeconds(emText);
                    let emLimit = null;
                    if (emActive >= EMAIL_ACTIVE_MULTI_MIN) emLimit = '2+ Emails';
                    else if (emActive === 1 && emSec > EMAIL_ACTIVE_SINGLE_THRESHOLD) emLimit = '> ' + formatSeconds(EMAIL_ACTIVE_SINGLE_THRESHOLD);
                    if (emLimit) {
                        const emKey = slackLogin(agentName);
                        emailActiveSeen.add(emKey);
                        if (Date.now() - (emailActiveLastAlert[emKey] || 0) >= NOTIFY_REPEAT_MS) {
                            emailActiveLastAlert[emKey] = Date.now();
                            emailActiveAlerts.push({ agent: agentName, team, state, active: emActive, duration: emText, limit: emLimit });
                        }
                        debugLog(`${agentName} Active Email - Active: ${emActive} | Email-Contact Duration: ${emText} | Rule: ${emLimit}`);
                    }
                }

                let effectiveDuration = duration;
                let effectiveDurationText = durationText;

                // ===== DOUBLE-CHECK - Compare Duration vs dedicated time column =====
                // Double-check: System
                if (state === 'System' && idx.outageTime !== -1) {
                    const outageTimeText = cells[idx.outageTime].textContent.trim();
                    const outageSeconds = parseTimeToSeconds(outageTimeText);
                    if (outageSeconds > effectiveDuration) {
                        effectiveDuration = outageSeconds;
                        effectiveDurationText = outageTimeText;
                    }
                    debugLog(`${agentName} System - Duration: ${durationText} (${duration}s) | Outage Time: ${outageTimeText} (${outageSeconds}s) | Using: ${effectiveDurationText}`);
                }
// Double-check: Break
                if (state === 'Break' && idx.breakTime !== -1) {
                    const breakTimeText = cells[idx.breakTime].textContent.trim();
                    const breakSeconds = parseTimeToSeconds(breakTimeText);
                    if (breakSeconds > effectiveDuration) {
                        effectiveDuration = breakSeconds;
                        effectiveDurationText = breakTimeText;
                    }
                    debugLog(`${agentName} Break - Duration: ${durationText} (${duration}s) | Break Time: ${breakTimeText} (${breakSeconds}s) | Using: ${effectiveDurationText}`);
                }
// Double-check: Break2
                if (state === 'Break2' && idx.break2Time !== -1) {
                    const break2TimeText = cells[idx.break2Time].textContent.trim();
                    const break2Seconds = parseTimeToSeconds(break2TimeText);
                    if (break2Seconds > effectiveDuration) {
                        effectiveDuration = break2Seconds;
                        effectiveDurationText = break2TimeText;
                    }
                    debugLog(`${agentName} Break2 - Duration: ${durationText} (${duration}s) | Break2 Time: ${break2TimeText} (${break2Seconds}s) | Using: ${effectiveDurationText}`);
                }

  // Double-check: Break3
                if (state === 'Break3' && idx.break3Time !== -1) {
                    const break3TimeText = cells[idx.break3Time].textContent.trim();
                    const break3Seconds = parseTimeToSeconds(break3TimeText);
                    if (break3Seconds > effectiveDuration) {
                        effectiveDuration = break3Seconds;
                        effectiveDurationText = break3TimeText;
                    }
                    debugLog(`${agentName} Break3 - Duration: ${durationText} (${duration}s) | Break3 Time: ${break3TimeText} (${break3Seconds}s) | Using: ${effectiveDurationText}`);
                }
// Double-check: Lunch
                if (state === 'Lunch' && idx.lunchTime !== -1) {
                    const lunchTimeText = cells[idx.lunchTime].textContent.trim();
                    const lunchSeconds = parseTimeToSeconds(lunchTimeText);
                    if (lunchSeconds > effectiveDuration) {
                        effectiveDuration = lunchSeconds;
                        effectiveDurationText = lunchTimeText;
                    }
                    debugLog(`${agentName} Lunch - Duration: ${durationText} (${duration}s) | Lunch Time: ${lunchTimeText} (${lunchSeconds}s) | Using: ${effectiveDurationText}`);
                }

                if (state === 'Personal' && idx.personalTime !== -1) {
                    const personalTimeText = cells[idx.personalTime].textContent.trim();
                    const personalSeconds = parseTimeToSeconds(personalTimeText);
                    if (personalSeconds > effectiveDuration) {
                        effectiveDuration = personalSeconds;
                        effectiveDurationText = personalTimeText;
                    }
                    debugLog(`${agentName} Personal - Duration: ${durationText} (${duration}s) | Personal Time: ${personalTimeText} (${personalSeconds}s) | Using: ${effectiveDurationText}`);
                }

                // ===== LMIR THRESHOLDS =====
                let threshold = 0;
                let offline = false;
                const login = agentName.replace(/@amazon.*$/i, '').trim().toLowerCase();
                if (state === 'Email') {
                    if (effectiveDuration > EMAIL_OFFLINE_THRESHOLD) { threshold = EMAIL_OFFLINE_THRESHOLD; offline = true; }
                    else if (effectiveDuration > EMAIL_NOTIFY_THRESHOLD) { threshold = EMAIL_NOTIFY_THRESHOLD; }
                } else if (state === 'Break' || state === 'Break2' || state === 'Break3') {
                    threshold = getBreakThreshold(agentName, state);
                    offline = true;
                } else if (state === 'Personal') {
                    threshold = ACCOMMODATION_AGENTS.includes(login) ? ACCOMMODATION_PERSONAL_THRESHOLD : AUX_THRESHOLDS['Personal'];
                    offline = true;
                } else {
                    threshold = AUX_THRESHOLDS[state] || 0;
                    offline = AUTO_OFFLINE_STATES.includes(state);
                }
                if (!threshold || effectiveDuration <= threshold) return;   // not monitored or under the limit

                if (!offline) {
                    const key = login + '|' + state;
                    notifySeen.add(key);
                    if (Date.now() - (notifyLastAlert[key] || 0) >= NOTIFY_REPEAT_MS) {
                        notifyLastAlert[key] = Date.now();
                        notifyAlerts.push({ agent: agentName, team, state, duration: effectiveDurationText, threshold: formatSeconds(threshold) });
                    }
                    return;
                }

                let missedContactsValue = 0;
                if (idx.missedContacts !== -1) missedContactsValue = parseInt(cells[idx.missedContacts].textContent.trim()) || 0;
                allAlerts.push({ agent: agentName, team, state, profile: cells[idx.profile].textContent.trim(),
                    duration: effectiveDurationText, threshold: formatSeconds(threshold), action: 'pending', missedContacts: missedContactsValue });
                stateChangeQueue.push({ agentName, state, duration: effectiveDurationText, team, alertIndex: allAlerts.length - 1, missedContacts: missedContactsValue });
            }
        });
        // agents back under the limit: forget them, so a new long stretch notifies at once
        Object.keys(notifyLastAlert).forEach(k => { if (!notifySeen.has(k)) delete notifyLastAlert[k]; });
        Object.keys(emailActiveLastAlert).forEach(k => { if (!emailActiveSeen.has(k)) delete emailActiveLastAlert[k]; });
        if (!emailColsOk && !emailActiveColsWarned) { emailActiveColsWarned = true; uiWarn('\u26A0\uFE0F Active Email alert OFF: add the CAMP columns "Email-Active Contacts" and "Email-Contact Duration" to the table'); }
        if (emailActiveAlerts.length > 0) {
            sendEmailActiveAlert(emailActiveAlerts);
            sessionCounters.totalManagerAlerts++;
            addStatusMessage(`\u{1F4E7} Active Email: ${emailActiveAlerts.length} Specialist(s) alerted (OMs)`);
        }

        // notifications go out before AutoClick (AutoClick can end the cycle early)
        if (notifyAlerts.length > 0) {
            sendNotifyAlerts(notifyAlerts);
            sessionCounters.totalManagerAlerts++;
            addStatusMessage(`\u{1F514} ${notifyAlerts.length} notification(s) sent (Specialists + OMs)`);
        }

        // ===== AUTOCLICK PROCESSING =====

        if (stateChangeQueue.length > 0 && autoClickEnabled) {
            addStatusMessage(`\u{1F525} AutoClick: ${stateChangeQueue.length} agent(s) - Sequential mode...`);

            for (let i = 0; i < stateChangeQueue.length; i++) {
                const item = stateChangeQueue[i];

                if (i > 0) {
                    addStatusMessage(`\u{23F3} Waiting before next agent (${i + 1}/${stateChangeQueue.length})...`);
                    await delay(3500);
                    if (_gen !== cycleGen || !isMonitoring) return;
                }

                await checkAndResumeSession();
                if (_gen !== cycleGen || !isMonitoring) return;

                const freshCell = findAgentStateCell(item.agentName);
                if (!freshCell) {
                    allAlerts[item.alertIndex].action = '\u{274C} Not found';
                    sessionCounters.totalFailed++;
                    continue;
                }

                // ===== MISSED CONDITIONAL LOGIC =====
                if (item.state === 'Missed') {
                    if (MISSED_ALWAYS_OFFLINE || item.missedContacts >= 2) {   // LMIR: Missed -> Offline even with 0 Missed Contacts
                        const success = await changeAgentStateToOffline(freshCell, item.agentName);
                        allAlerts[item.alertIndex].action = success ? `\u{2705} Offline (Missed: ${item.missedContacts})` : '\u{274C} Failed';
                        if (success) {
                            offlineAlerts.push(allAlerts[item.alertIndex]);
                            logDisconnection(item.agentName, item.state, item.duration, 'Offline', item.team);
                            sendMovementLog(item.agentName, 'Missed', 'Offline', 'Missed 2+', item.team, item.duration);

                            sessionCounters.totalDisconnected++;
                        } else {
                            sessionCounters.totalFailed++;
                        }
                    } else {
                        const success = await changeAgentStateToAvailable(freshCell, item.agentName);
                        allAlerts[item.alertIndex].action = success ? '\u{1F7E2} Available (Missed: 0)' : '\u{274C} Failed';
                        if (success) {
                            logDisconnection(item.agentName, item.state, item.duration, 'Available', item.team);
                            sendMovementLog(item.agentName, 'Missed', 'Available', 'Missed <2', item.team, item.duration);

                            sessionCounters.totalMovedToAvailable++;
                            availableAlerts.push(allAlerts[item.alertIndex]);
                        } else {
                            sessionCounters.totalFailed++;
                        }
                    }
                } else {
                    const success = await changeAgentStateToOffline(freshCell, item.agentName);
                    allAlerts[item.alertIndex].action = success ? '\u{2705} Offline' : '\u{274C} Failed';
                    if (success) {
                        offlineAlerts.push(allAlerts[item.alertIndex]);
                        logDisconnection(item.agentName, item.state, item.duration, 'Offline', item.team);
                        sendMovementLog(item.agentName, item.state, 'Offline', 'AUX Threshold', item.team, item.duration);

                        sessionCounters.totalDisconnected++;
                    } else {
                        sessionCounters.totalFailed++;
                    }
                }
            }
        } else if (stateChangeQueue.length > 0 && !autoClickEnabled) {
            for (const item of stateChangeQueue) allAlerts[item.alertIndex].action = '\u{26A0}\u{FE0F} AutoClick OFF';
            addStatusMessage(`\u{2139}\u{FE0F} ${stateChangeQueue.length} violation(s) - AutoClick OFF`);
        }

        // v1.1.10: repeat stuck AUX alerts only every 10 min per Specialist+state
        const auxSeen = new Set();
        const nowAux = Date.now();
        const dueAlerts = allAlerts.filter(a => {
            const moved = /^(\u2705|\u{1F7E2})/u.test(String(a.action || ''));
            const key = slackLogin(a.agent) + '|' + a.state;
            if (moved) { delete auxLastAlert[key]; return true; }
            auxSeen.add(key);
            if (nowAux - (auxLastAlert[key] || 0) >= NOTIFY_REPEAT_MS) { auxLastAlert[key] = nowAux; return true; }
            return false;
        });
        Object.keys(auxLastAlert).forEach(k => { if (!auxSeen.has(k)) delete auxLastAlert[k]; });
        if (allAlerts.length > dueAlerts.length) addStatusMessage(`\u{23F1}\u{FE0F} ${allAlerts.length - dueAlerts.length} AUX alert(s) skipped (already sent in the last 10 min)`);
        if (dueAlerts.length > 0) {
            sendManagersAlert(dueAlerts);
            sessionCounters.totalManagerAlerts++;
            addStatusMessage(`\u{1F6A8} ${allAlerts.length} violation(s) found`);
        } else if (allAlerts.length === 0 && notifyAlerts.length === 0 && emailActiveAlerts.length === 0) {
            addStatusMessage('\u{2705} No violations');
        }
        if (offlineAlerts.length > 0) {
            sendSpecialistsOffline(offlineAlerts);
            sessionCounters.totalTeamAlerts++;
        }
        if (availableAlerts.length > 0) {
            sendSpecialistsAvailable(availableAlerts);
        }
    }

    // ===== SLACK ALERTS (LMIR) - monospace table + cc line (mentions do not work inside code blocks) =====
    function lmirTable(headers, rows) {
        const all = [headers].concat(rows.map(r => r.map(c => String(c == null ? '' : c))));
        const w = headers.map((h, i) => Math.max.apply(null, all.map(r => r[i].length)));
        const fmt = r => r.map((c, i) => i === r.length - 1 ? c : c.padEnd(w[i] + 2)).join('').replace(/\s+$/, '');
        return '```\n' + all.map(fmt).map(slackEsc).join('\n') + '\n```';
    }
    function lmirCc(alerts) {
        const seen = [];
        alerts.forEach(a => { const l = slackLogin(a.agent); if (l && !seen.includes(l)) seen.push(l); });
        return 'cc: ' + seen.map(l => slackWho(l)).join(' ');
    }
    // v1.1.9 (like SDS buildMentions): bot operator + OM of each Specialist = the CAMP Team (fallback: OM column in the Excel)
    function lmirOmOf(a) {
        const t = normalizeTeamName(a.team).replace(/@amazon.*$/, '');
        if (/^[a-z0-9]{2,20}$/.test(t) && t !== 'n/a') return t;
        return SPEC_TO_OM[slackLogin(a.agent)] || '';
    }
    function lmirOmCc(alerts) {
        const out = [];
        const add = l => { l = slackLogin(l); if (l && /^[a-z0-9]{2,20}$/.test(l) && !out.includes(l)) out.push(l); };
        add(BOT_OPERATOR);
        alerts.forEach(a => add(lmirOmOf(a)));
        return out.length ? '\ncc: ' + out.map(l => slackWho(l)).join(' ') : '';
    }
    function lmirAuxTable(alerts, withAction) {
        const h = ['Login', 'State', 'Duration', 'Limit'];
        if (withAction) h.push('Action');
        return lmirTable(h, alerts.map(a => {
            const r = [slackLogin(a.agent), a.state, a.duration, a.threshold];
            if (withAction) r.push(a.action);
            return r;
        }));
    }
    // notification only -> both channels
    function sendNotifyAlerts(alerts) {
        const table = lmirAuxTable(alerts, false);
        const body = table + '\n' + lmirCc(alerts);
        slackPost(OMS_WEBHOOK, (OMS_MENTION ? OMS_MENTION + ' ' : '') + ':bell: *AUX duration notification* - ' + slackTime() + ' (Bot: ' + slackEsc(BOT_OPERATOR) + ')\nThese Specialists are over the notification limit (no state change):\n' + table + lmirOmCc(alerts));   // OMs: operator + OM
        slackPost(SPECIALISTS_WEBHOOK, ':bell: *Reminder* - ' + slackTime() + '\nYou have been in this state longer than expected. Please review it and move to the right state:\n' + body +
            (alerts.some(a => a.state === 'Email') ? '\n_Email: after ' + formatSeconds(EMAIL_OFFLINE_THRESHOLD) + ' the bot moves you to Offline._' : ''));
    }
    // v1.1.8: active Email -> OMs only (alert, no state change)
    function sendEmailActiveAlert(alerts) {
        slackPost(OMS_WEBHOOK, (OMS_MENTION ? OMS_MENTION + ' ' : '') + ':e-mail: *Active Email alert* - ' + slackTime() + ' (Bot: ' + slackEsc(BOT_OPERATOR) + ')\n' +
            'These Specialists have an Email open too long (1 Email: more than ' + formatSeconds(EMAIL_ACTIVE_SINGLE_THRESHOLD) + ') or 2 or more Emails open at the same time. Please check if they need support:\n' +
            lmirTable(['Login', 'State', 'Active Emails', 'Email Duration', 'Rule'], alerts.map(a => [slackLogin(a.agent), a.state, a.active, a.duration, a.limit])) + lmirOmCc(alerts));
    }
    // over the limit in an AUTO_OFFLINE state -> OMs (with the action taken)
    function sendManagersAlert(alerts) {
        slackPost(OMS_WEBHOOK, (OMS_MENTION ? OMS_MENTION + ' ' : '') + ':rotating_light: *AUX duration alerts* - ' + slackTime() + ' (Bot: ' + slackEsc(BOT_OPERATOR) + ')\nHigh AUX usage or Missed Contact detected for these Specialists:\n' + lmirAuxTable(alerts, true) + lmirOmCc(alerts));   // OMs: operator + OM
    }
    // moved to Offline -> Specialists
    function sendSpecialistsOffline(alerts) {
        const missed = alerts.filter(a => a.state === 'Missed');
        const other = alerts.filter(a => a.state !== 'Missed');
        if (other.length) slackPost(SPECIALISTS_WEBHOOK, ':no_entry: *You were moved to Offline* for high AUX usage. If you were going to be Available, make sure your next state stays *Available*.\n' + lmirAuxTable(other, false) + '\n' + lmirCc(other));
        if (missed.length) slackPost(SPECIALISTS_WEBHOOK, ':no_entry: *You were moved to Offline* for Missed Contacts. Please go to *Available*; if you are having issues, contact your manager.\n' +
            lmirTable(['Login', 'Missed Contacts', 'Duration'], missed.map(a => [slackLogin(a.agent), a.missedContacts, a.duration])) + '\n' + lmirCc(missed));
    }
    // Missed with 0 Missed Contacts -> back to Available -> Specialists
    function sendSpecialistsAvailable(alerts) {
        slackPost(SPECIALISTS_WEBHOOK, ':large_yellow_circle: *You were moved to Available* after a Missed Contact. Make sure you are ready to take contacts; if it happens again you will be moved to *Offline*.\n' + lmirAuxTable(alerts, false) + '\n' + lmirCc(alerts));
    }

    // v1.1.4: every movement is written to the SharePoint list LMIR_Heimdall_Movements_Log (site Yalnunez), same as SDS/Stores.
    // Columns: Date(Title) | Time | Specialist(Agent) | OM(Team = team as shown in CAMP) | From | To | Duration | Action | BotOperator
    var LMIR_SP_SITE = 'https://amazon.sharepoint.com/sites/Yalnunez';
    var LMIR_MOVES_LIST = 'LMIR_Heimdall_Movements_Log';
    var LMIR_MOVES_TYPE = 'SP.Data.LMIR_x005f_Heimdall_x005f_Movements_x005f_LogListItem';
    function lmirColombiaStamp() {
        const now = new Date();
        const co = new Date(now.getTime() + (now.getTimezoneOffset() - 300) * 60000);
        const p2 = n => String(n).padStart(2, '0');
        let h = co.getHours(); const ampm = h >= 12 ? 'PM' : 'AM'; h = h % 12; if (h === 0) h = 12;
        return { date: co.getFullYear() + '-' + p2(co.getMonth() + 1) + '-' + p2(co.getDate()), time: p2(h) + ':' + p2(co.getMinutes()) + ':' + p2(co.getSeconds()) + ' ' + ampm };
    }
    function sendMovementLog(agentLogin, fromState, toState, action, team, duration) {
        debugLog('Movement: ' + agentLogin + ' ' + fromState + ' -> ' + toState + ' (' + action + ')');
        const st = lmirColombiaStamp();
        const item = {
            '__metadata': { 'type': LMIR_MOVES_TYPE },
            'Title': st.date, 'Time': st.time, 'Agent': String(agentLogin || ''), 'Team': String(team || 'N/A'),
            'From': String(fromState || ''), 'To': String(toState || ''), 'Duration': String(duration || 'N/A'),
            'Action': String(action || ''), 'BotOperator': String(BOT_OPERATOR || '')
        };
        gmRequest({
            method: 'POST', url: LMIR_SP_SITE + '/_api/contextinfo', headers: { 'Accept': 'application/json;odata=verbose' },
            onload: function (d) {
                let digest = '';
                try { if (d.status === 200) digest = JSON.parse(d.responseText).d.GetContextWebInformation.FormDigestValue; } catch (e) { }
                if (!digest) { reportBg('\u{274C} Movements log: SharePoint digest failed (HTTP ' + d.status + '); open SharePoint in another tab'); return; }
                gmRequest({
                    method: 'POST', url: LMIR_SP_SITE + "/_api/web/lists/getbytitle('" + LMIR_MOVES_LIST + "')/items",
                    headers: { 'Content-Type': 'application/json;odata=verbose', 'Accept': 'application/json;odata=verbose', 'X-RequestDigest': digest },
                    data: JSON.stringify(item),
                    onload: function (r) {
                        if (r.status >= 200 && r.status < 300) debugLog('SP list log: ' + agentLogin + ' ' + fromState + ' -> ' + toState);
                        else reportBg('\u{274C} Movements log: SharePoint list write HTTP ' + r.status, r.responseText ? r.responseText.substring(0, 300) : '');
                    },
                    onerror: function () { reportBg('\u{274C} Movements log: SharePoint list network error'); }
                });
            },
            onerror: function () { reportBg('\u{274C} Movements log: SharePoint digest network error'); }
        });
    }
    // ===== EVENT LISTENERS =====

    startBtn.addEventListener('click', () => {
        if (!webhooksLoaded) { addStatusMessage('\u{274C} LMIR config (Excel) not loaded: open the LMIR Excel in SharePoint and reload CAMP'); return; }
        if (!hdOperatorAllowed(BOT_OPERATOR)) { addStatusMessage('\u{26A0}\u{FE0F} Enter a valid operator login first'); hdAskOperator(); return; }   // v0.9.3.17
        if (!isMonitoring) {
            isMonitoring = true;
            sessionCounters = { totalDisconnected: 0, totalMovedToAvailable: 0, totalFailed: 0, totalManagerAlerts: 0, totalTeamAlerts: 0, totalUnconfirmed: 0 };
            disconnectionLog = [];
            sessionLogSent = false;
            cycleCount = 0;
            notifyLastAlert = {}; auxLastAlert = {};
            emailActiveLastAlert = {}; emailActiveColsWarned = false;
            addStatusMessage('\u{25B6}\u{FE0F} Monitoring started');
            if (!autoClickEnabled) setAutoClick(true); // v0.9.3.13: AutoClick ON by default at Start; the user can turn it OFF afterwards
            if (!debugMode) setDebugMode(true); // v0.9.3.13: Debug ON by default at Start; the user can turn it OFF afterwards
            // v0.9.3.12: no heartbeat here; cycle 1 writes it (two parallel CREATEs made duplicate rows)
            startBtn.disabled = true;
            pauseBtn.disabled = false;
            // v0.9.3.17: 250 rows before the first cycle, so every agent is on one page
            const myToken = ++_rpStartToken;
            rpSet250Rows().catch(function (e) {
                reportBg('❌ 250 rows error: ' + (e && e.message ? e.message : e), e);
            }).then(function () {
                if (isMonitoring && myToken === _rpStartToken) monitoringCycle();
            });
        }
    });

    pauseBtn.addEventListener('click', () => {
        if (isMonitoring) {
            isMonitoring = false;
            if (monitoringTimeout) { clearWorkerTimeout(monitoringTimeout); monitoringTimeout = null; }
            addStatusMessage('\u{23F8}\u{FE0F} Monitoring paused');
            sendLogToWebhook();
            startBtn.disabled = false;
            pauseBtn.disabled = true;
        }
    });

    // ===== v0.9.3.17: 250 ROWS AT START (Table Preferences > "250 rows" > Confirm) =====
    var _rpStartToken = 0;
    var RP_ROWS_LABEL = '250 rows';
    function rpSleep(ms) { return delay(ms); }
    // full pointer sequence (Cloudscape needs it); view must be the real window inside Tampermonkey
    function rpClick(el) {
        if (!el) return false;
        try { el.scrollIntoView({ block: 'center' }); } catch (e) { /* not scrollable */ }
        const r = el.getBoundingClientRect();
        const o = { bubbles: true, cancelable: true, view: document.defaultView, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
        let clickSent = false;
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(function (t) {
            try {
                el.dispatchEvent(t.indexOf('pointer') === 0 ? new PointerEvent(t, o) : new MouseEvent(t, o));
                if (t === 'click') clickSent = true;
            } catch (e) { /* sandboxed engine: native click below */ }
        });
        if (!clickSent) { try { el.click(); } catch (e) { return false; } }
        return true;
    }
    // the gear of the agents table (the page has one per table)
    function rpPrefsButton(table) {
        const btns = Array.from(document.querySelectorAll('button[aria-label="Table Preferences"]'));
        for (let i = 0; i < btns.length; i++) {
            let c = btns[i];
            for (let up = 0; up < 25 && c; up++) {
                c = c.parentElement;
                if (!c) break;
                const th = c.querySelector('table thead');
                if (th) { if (c.contains(table) || /State/.test(th.textContent)) return btns[i]; break; }
            }
        }
        return null;
    }
    function rpPrefsDialog() {
        return Array.from(document.querySelectorAll('[role="dialog"]')).find(function (d) {
            const r = d.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && d.querySelector('button[class*="confirm-button"]') && /Table Preferences/i.test(d.textContent);
        }) || null;
    }
    async function rpSet250Rows() {
        const table = findRelevantTable();
        if (!table) { addStatusMessage('\u26A0\uFE0F 250 rows: agents table not on screen, skipped'); return false; }
        const gear = rpPrefsButton(table);
        if (!gear) { addStatusMessage('\u26A0\uFE0F 250 rows: Table Preferences button not found, skipped'); return false; }
        addStatusMessage('\u2699\uFE0F Setting ' + RP_ROWS_LABEL + '...');
        rpClick(gear);
        let dlg = null;
        for (let i = 0; i < 8 && !dlg; i++) { await rpSleep(1000); dlg = rpPrefsDialog(); }
        if (!dlg) { addStatusMessage('\u26A0\uFE0F 250 rows: preferences dialog did not open'); return false; }
        const label = Array.from(dlg.querySelectorAll('label')).find(function (l) { return l.textContent.trim() === RP_ROWS_LABEL; });
        if (!label) {
            const cancel = Array.from(dlg.querySelectorAll('button')).find(function (b) { return b.textContent.trim() === 'Cancel'; });
            if (cancel) rpClick(cancel);
            addStatusMessage('\u26A0\uFE0F 250 rows: option not found, dialog closed');
            return false;
        }
        rpClick(label);
        await rpSleep(1500);
        const confirmBtn = dlg.querySelector('button[class*="confirm-button"]') ||
            Array.from(dlg.querySelectorAll('button')).find(function (b) { return b.textContent.trim() === 'Confirm'; });
        if (!confirmBtn) { addStatusMessage('\u26A0\uFE0F 250 rows: Confirm not found'); return false; }
        rpClick(confirmBtn);
        await rpSleep(2000);
        const t = findRelevantTable();
        addStatusMessage('\u2705 ' + RP_ROWS_LABEL + ' set (' + (t ? t.querySelectorAll('tbody tr').length : '?') + ' rows on screen)');
        return true;
    }

    pauseBtn.disabled = true;
    addStatusMessage('LMIR v1.1.10 Developed by yalnunez');
    hdIntegrityInit();   // v0.9.3.17

})();
