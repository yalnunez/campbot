// ==UserScript==
// @name         Stores VCSCOL Camp bot by yalnunez
// @namespace    tampermonkey.net/
// @version      0.9.3.30
// @updateURL    https://raw.githubusercontent.com/yalnunez/campbot/main/camp-aux-monitor-stores-vcscol.user.js
// @downloadURL  https://raw.githubusercontent.com/yalnunez/campbot/main/camp-aux-monitor-stores-vcscol.user.js
// @description  VCS COL Camp bot - Monitor CAMP AUX durations, send alerts to OM webhooks by team, auto-change state - Sequential AutoClick (3.5s), System/Break/Break2/Break3/Lunch/Personal double-check via dedicated columns, Missed double-check via Missed Contacts column, On Contact alerts every 5 min, AWS UI Cloudscape dropdown fix, Post-dropdown agent verification, Multi-OM webhook routing, BOT_OPERATOR prompt, System Issue manual button, Event logs on close/refresh/ remote deactivation, Long Email contact alert (Email-Active Contacts + Email-Contact Duration), Unlock Email Stuck (warns CSA + TM, release done by the Heimdall Unlock Worker tab, ON/OFF button)
// @author       @yalnunez
// @match        https://prod-iad.camp.wwcs.amazon.dev/*
// @match        https://prod-fra.camp.wwcs.amazon.dev/*
// @exclude      https://prod-fra.camp.wwcs.amazon.dev/unlock-email-contacts*
// @exclude      https://prod-iad.camp.wwcs.amazon.dev/unlock-email-contacts*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @connect      hooks.chime.aws
// @connect      hooks.slack.com
// @connect      amazon.sharepoint.com
// @connect      cdn.sheetjs.com
// @noframes
// ==/UserScript==

(function () {
    'use strict';
    if (/^\/unlock-email-contacts/i.test(location.pathname)) return;   // Unlock Worker page: no Heimdall here

    // ===== SILENT-FAILURE HARDENING HELPERS =====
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
    // ===== CHIME OR SLACK BY WEBHOOK URL =====
    // Messages are written in Chime format ({Content: '/md ...'}). For a hooks.slack.com URL they are converted here.
    // Slack mention added to the '@operator @team' line: '<!here>' = active members, '<!channel>' = everyone, '' = none
    var SLACK_GROUP_MENTION = '';   // no @channel; people are mentioned with their Slack ID
    // login -> Slack member ID, from the Excel tab 'Slack_IDs' (A = login, B = Slack ID)
    var SLACK_IDS = {};
    try { SLACK_IDS = JSON.parse(GM_getValue('cached_SLACK_IDS', '{}')) || {}; } catch (e) { SLACK_IDS = {}; }
    function hdLoadSlackIds(workbook) {
        const ws = workbook && workbook.Sheets && workbook.Sheets['Slack_IDs'];
        if (!ws) return;   // tab missing: keep the IDs already known (mentions stay @login)
        const m = {};
        XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }).forEach(function (r) {
            const l = String(r[0] || '').trim().toLowerCase().replace(/@amazon.*$/, ''), id = String(r[1] || '').trim();
            if (/^[a-z][a-z0-9]{1,29}$/.test(l) && /^[UW][A-Z0-9]{6,}$/.test(id)) m[l] = id;
        });
        SLACK_IDS = m; GM_setValue('cached_SLACK_IDS', JSON.stringify(m));
        console.log('[Heimdall] Slack IDs loaded: ' + Object.keys(m).length);
    }
    function hdIsSlack(url) { return /^https:\/\/hooks\.slack\.com\//i.test(String(url || '')); }
    function hdChimeToSlack(content) {
        let t = String(content == null ? '' : content).replace(/^\/md\s*\n?/, '');
        const esc = x => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');   // after aligning columns
        const lines = t.split('\n'), out = [];
        for (let i = 0; i < lines.length; i++) {
            if (!/^\s*\|.*\|\s*$/.test(lines[i])) {
                if (/^\s*@[a-z][a-z0-9]{1,29}(\s+@[a-z][a-z0-9]{1,29})*\s*$/.test(lines[i])) {   // mentions line -> Slack IDs
                    const who = lines[i].trim().split(/\s+/).map(t => { const id = SLACK_IDS[t.substring(1)]; return id ? '<@' + id + '>' : esc(t); }).join(' ');
                    out.push((SLACK_GROUP_MENTION ? SLACK_GROUP_MENTION + ' ' : '') + who); continue;
                }
                out.push(esc(lines[i]).replace(/\*\*(.+?)\*\*/g, '*$1*')); continue;
            }
            const rows = [];
            while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
                const cells = lines[i].trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim().replace(/\*\*/g, ''));
                if (!cells.every(c => /^:?-{2,}:?$/.test(c))) rows.push(cells);
                i++;
            }
            i--;
            const n = Math.max.apply(null, rows.map(r => r.length));
            const w = []; for (let c = 0; c < n; c++) w[c] = Math.max.apply(null, rows.map(r => (r[c] || '').length));
            out.push('```\n' + rows.map(r => { const x = []; for (let c = 0; c < n; c++) x.push(c === n - 1 ? (r[c] || '') : (r[c] || '').padEnd(w[c] + 2)); return esc(x.join('').replace(/\s+$/, '')); }).join('\n') + '\n```');
        }
        return out.join('\n');
    }
    // body for a webhook: Chime JSON string -> Slack JSON string when the URL is Slack
    function hdWebhookBody(url, data) {
        if (!hdIsSlack(url) || typeof data !== 'string') return data;
        try { const o = JSON.parse(data); if (o && typeof o.Content === 'string' && o.text === undefined) return JSON.stringify({ text: hdChimeToSlack(o.Content) }); } catch (e) { /* not JSON: leave it */ }
        return data;
    }
    // tab-close send: Slack needs a form-encoded payload (no CORS preflight)
    function hdBeacon(url, content) {
        if (!url || !navigator.sendBeacon) return false;
        if (hdIsSlack(url)) return navigator.sendBeacon(url, new Blob(['payload=' + encodeURIComponent(JSON.stringify({ text: hdChimeToSlack(content) }))], { type: 'application/x-www-form-urlencoded' }));
        return navigator.sendBeacon(url, new Blob([JSON.stringify({ Content: content })], { type: 'text/plain;charset=UTF-8' }));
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
            reportBg('❌ Request skipped: empty URL (check the Webhook_Config Excel)');
            finish(opts && opts.onerror, { error: 'EMPTY_URL' });
            return;
        }
        const timeoutMs = opts.timeout || GM_REQUEST_TIMEOUT_MS;
        const wrapped = Object.assign({}, opts, {
            data: hdWebhookBody(opts.url, opts.data),   // Slack or Chime by URL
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

let BOT_OPERATOR = '';   // asked by hdAskOperator once the Excel is loaded (must be a listed Team Member)


// ===== SHAREPOINT CONFIG =====
var EXCEL_DIRECT_URL = 'https://amazon.sharepoint.com/:x:/r/sites/SDSColombia/_layouts/15/Doc.aspx?sourcedoc=%7BC7BB19DD-35B8-493E-9DD8-285DFDDC8B82%7D&file=Stores%20Heimdall%20Webhook%20Config.xlsx&action=default&mobileredirect=true';
var EXCEL_DOWNLOAD_URL = 'https://amazon.sharepoint.com/sites/SDSColombia/_api/web/GetFileByServerRelativeUrl(\'/sites/SDSColombia/Shared%20Documents/Heimdall%20Bot%20(Camp%20Bot)/Stores%20Heimdall%20Webhook%20Config.xlsx\')/$value';
var BOT_VERTICAL = 'Stores'; // ← En el bot de SDS, cambiar esta línea a 'SDS'
var BOT_STATUS_LIST = 'Heimdall_Bot_Status';
var SP_YALNUNEZ = 'https://amazon.sharepoint.com/sites/Yalnunez';

// ===== DYNAMIC WEBHOOK VARIABLES =====
var MANAGERS_WEBHOOKS = {};
var TM_TO_OM = {};
var TEAM_WEBHOOKS = {};
var MOVEMENTS_WEBHOOK = '';
var LOG_WEBHOOK_URL = '';
var TEAM_MEMBERS = [];   // logins of the TEAM WEBHOOKS section (allowed bot operators)
var webhooksLoaded = false;
var lastWebhookLoad = 0;
var WEBHOOK_CACHE_DURATION = 30 * 60 * 1000;
var webhookSource = 'none';
var lastWebhookError = '';

// ===== LOAD FROM SHAREPOINT (API v1.0 + SheetJS) =====
function loadWebhooksFromSharePoint() {
    return new Promise(function(resolve, reject) {
        console.log('[Heimdall] 📡 Cargando webhooks desde SharePoint...');

        // Paso 1: Cargar la librería SheetJS si no está cargada
        if (typeof XLSX === 'undefined') {
            console.log('[Heimdall] 📦 Cargando librería SheetJS...');
            var script = document.createElement('script');
            script.src = 'https://cdn.sheetjs.com/xlsx-0.20.0/package/dist/xlsx.full.min.js';
            script.onload = function() {
                console.log('[Heimdall] ✅ SheetJS cargada');
                downloadAndParseExcel(resolve, reject);
            };
            script.onerror = function() {
                console.error('[Heimdall] ❌ No se pudo cargar SheetJS');
                reject('SHEETJS_LOAD_ERROR');
            };
            document.head.appendChild(script);
        } else {
            downloadAndParseExcel(resolve, reject);
        }
    });
}

function downloadAndParseExcel(resolve, reject) {
    gmRequest({
        method: 'GET',
        url: EXCEL_DOWNLOAD_URL,
        responseType: 'arraybuffer',
        timeout: 60000,
        headers: {
            'Accept': 'application/octet-stream'
        },
        onload: function(response) {
            try {
                if (response.status === 200) {
                    console.log('[Heimdall] 📥 Excel descargado, parseando...');

                    // Parsear el Excel con SheetJS
                    var data = new Uint8Array(response.response);
                    var workbook = XLSX.read(data, { type: 'array' });

                    // Buscar la hoja Webhook_Config
                    var sheetName = 'Webhook_Config';
                    if (!workbook.SheetNames.includes(sheetName)) {
                        // Si no existe, usar la primera hoja
                        sheetName = workbook.SheetNames[0];
                        console.warn('[Heimdall] ⚠️ Hoja "Webhook_Config" no encontrada. Usando: ' + sheetName);
                    }

                    var sheet = workbook.Sheets[sheetName];
                    var rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

                    parseWebhookData(rows);

                    try { hdLoadSlackIds(workbook); } catch (e) { console.warn("[Heimdall] Slack_IDs tab unreadable", e); }
                    hdLoadCfgB(workbook);
                    webhooksLoaded = true;
                    lastWebhookLoad = Date.now();
                    console.log('[Heimdall] ✅ Webhooks cargados desde SharePoint');
                    console.log('[Heimdall]    Managers: ' + Object.keys(MANAGERS_WEBHOOKS).length);
                    console.log('[Heimdall]    TM→OM: ' + Object.keys(TM_TO_OM).length);
                    console.log('[Heimdall]    Team webhooks: ' + Object.keys(TEAM_WEBHOOKS).length);
                    webhookSource = 'SharePoint';
                    resolve(true);

                } else if (response.status === 401 || response.status === 403) {
                    console.warn('[Heimdall] ⚠️ No autenticado en SharePoint. Abre el Excel en otra pestaña.');
                    reject('AUTH_REQUIRED');
                } else {
                    console.error('[Heimdall] ❌ Error HTTP ' + response.status);
                    reject('HTTP_' + response.status);
                }
            } catch (e) {
                console.error('[Heimdall] ❌ Error parseando Excel:', e);
                reject(e && e.message && e.message.indexOf('INVALID_CONFIG') === 0 ? e.message : 'PARSE_ERROR');
            }
        },
        onerror: function(error) {
            console.error('[Heimdall] ❌ Error de conexión:', error);
            reject('CONNECTION_ERROR');
        }
    });
}

    // ===== PARSER (igual que antes) =====
    function parseWebhookData(rows) {
        var _prev = { m: MANAGERS_WEBHOOKS, t: TM_TO_OM, w: TEAM_WEBHOOKS, mv: MOVEMENTS_WEBHOOK, lg: LOG_WEBHOOK_URL, p: PWD_AGENTS, a: ACCOMMODATION_AGENTS, tmm: TEAM_MEMBERS };
        TEAM_MEMBERS = [];
        MANAGERS_WEBHOOKS = {};
        TM_TO_OM = {};
        TEAM_WEBHOOKS = {};
        MOVEMENTS_WEBHOOK = '';
        LOG_WEBHOOK_URL = '';
        PWD_AGENTS = [];
        ACCOMMODATION_AGENTS = [];
        var currentSection = null;

        for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            var cellA = (row[0] || '').toString().trim();
            var cellB = (row[1] || '').toString().trim();
            var cellC = (row[2] || '').toString().trim();

            if (cellA === 'MANAGERS WEBHOOKS') { currentSection = 'MANAGERS'; continue; }
            if (cellA === 'TM TO OM MAPPING') { currentSection = 'TM_TO_OM'; continue; }
            if (cellA === 'TEAM WEBHOOKS') { currentSection = 'TEAM_WEBHOOKS'; continue; }
            if (cellA === 'SPECIAL WEBHOOKS') { currentSection = 'SPECIAL'; continue; }
            if (cellA === 'PWD_AGENTS') { currentSection = 'PWD_AGENTS'; continue; }
            if (cellA === 'ACCOMMODATION_AGENTS') { currentSection = 'ACCOMMODATION_AGENTS'; continue; }

            if (!cellA || cellA === 'Manager (OM)' || cellA === 'Team Member (TM)' ||
                cellA === 'Team Member' || cellA === 'Webhook Name' || cellA.indexOf('⚠️') === 0) {
                continue;
            }

            switch (currentSection) {
                case 'MANAGERS':
                    if (cellA && cellB && cellB.indexOf('https://') === 0) {
                        MANAGERS_WEBHOOKS[cellA.toLowerCase()] = cellB;
                    }
                    break;
                case 'TM_TO_OM':
                    if (cellA && cellB) {
                        TM_TO_OM[cellA.toLowerCase()] = cellB.toLowerCase();
                    }
                    break;
                case 'TEAM_WEBHOOKS':
                    // TEAM WEBHOOKS is the TM->OM source. The OM is taken from col B even
                    // when the row has no webhook yet, so a TM never loses its OM. A legacy
                    // TM TO OM MAPPING section (if still present) keeps priority.
                    if (cellA) {
                        var _tmKey = cellA.toLowerCase();
                        if (TEAM_MEMBERS.indexOf(_tmKey) < 0) TEAM_MEMBERS.push(_tmKey);   // allowed operator
                        if (cellB && !TM_TO_OM[_tmKey]) {
                            TM_TO_OM[_tmKey] = cellB.toLowerCase();
                        }
                        if (cellC && cellC.indexOf('https://') === 0) {
                            TEAM_WEBHOOKS[_tmKey] = cellC;
                        }
                    }
                    break;
                case 'SPECIAL':
                    if (cellA === 'MOVEMENTS_WEBHOOK' && cellC) { MOVEMENTS_WEBHOOK = cellC; }
                    if (cellA === 'LOG_WEBHOOK_URL' && cellC) { LOG_WEBHOOK_URL = cellC; }
                    break;
                case 'PWD_AGENTS':
                    if (cellA) {
                        PWD_AGENTS.push(cellA.toLowerCase().replace(/@amazon.*$/, '').replace(/[\u00a0\s]+/g, ''));
                    }
                    break;
                case 'ACCOMMODATION_AGENTS':
                    if (cellA) {
                        ACCOMMODATION_AGENTS.push(cellA.toLowerCase().replace(/@amazon.*$/, '').replace(/[\u00a0\s]+/g, ''));
                    }
                    break;
            }
        }

        // never accept (or cache) an empty/broken config
        var _nM = Object.keys(MANAGERS_WEBHOOKS).length, _nT = Object.keys(TM_TO_OM).length, _nW = Object.keys(TEAM_WEBHOOKS).length;
        if (_nM === 0 || _nT === 0 || _nW === 0) {
            MANAGERS_WEBHOOKS = _prev.m; TM_TO_OM = _prev.t; TEAM_WEBHOOKS = _prev.w; MOVEMENTS_WEBHOOK = _prev.mv; LOG_WEBHOOK_URL = _prev.lg; PWD_AGENTS = _prev.p; ACCOMMODATION_AGENTS = _prev.a; TEAM_MEMBERS = _prev.tmm;
            throw new Error('INVALID_CONFIG: Managers=' + _nM + ', TM->OM=' + _nT + ', Team webhooks=' + _nW + ' (check sheet name and section headers)');
        }
        if (!MOVEMENTS_WEBHOOK) console.warn('[Heimdall] ⚠️ MOVEMENTS_WEBHOOK empty: alerts for teams without OM will not be sent');
        if (!LOG_WEBHOOK_URL) console.warn('[Heimdall] ⚠️ LOG_WEBHOOK_URL empty: session log will not be sent');
        GM_setValue('cached_MANAGERS_WEBHOOKS', JSON.stringify(MANAGERS_WEBHOOKS));
        GM_setValue('cached_TM_TO_OM', JSON.stringify(TM_TO_OM));
        GM_setValue('cached_TEAM_WEBHOOKS', JSON.stringify(TEAM_WEBHOOKS));
        GM_setValue('cached_TEAM_MEMBERS', JSON.stringify(TEAM_MEMBERS));
        GM_setValue('cached_MOVEMENTS_WEBHOOK', MOVEMENTS_WEBHOOK);
        GM_setValue('cached_LOG_WEBHOOK_URL', LOG_WEBHOOK_URL);
        GM_setValue('cached_PWD_AGENTS', JSON.stringify(PWD_AGENTS));
        GM_setValue('cached_ACCOMMODATION_AGENTS', JSON.stringify(ACCOMMODATION_AGENTS));
        GM_setValue('cached_timestamp', Date.now());
        console.log('[Heimdall] 💾 Webhooks + PWD/Accommodation guardados en cache local');
        console.log('[Heimdall] 👁️ PWD_AGENTS cargados: ' + PWD_AGENTS.length);
        console.log('[Heimdall] 👁️ ACCOMMODATION_AGENTS cargados: ' + ACCOMMODATION_AGENTS.length);
    }

    // ===== FALLBACK: CACHE LOCAL =====

    function loadWebhooksFromCache() {
        try {
            // parse into locals first; only replace the live config if the cache is valid
            var m = JSON.parse(GM_getValue('cached_MANAGERS_WEBHOOKS', '{}'));
            var tm = JSON.parse(GM_getValue('cached_TM_TO_OM', '{}'));
            var tw = JSON.parse(GM_getValue('cached_TEAM_WEBHOOKS', '{}'));
            var pwd = JSON.parse(GM_getValue('cached_PWD_AGENTS', '[]'));
            var acc = JSON.parse(GM_getValue('cached_ACCOMMODATION_AGENTS', '[]'));
            var hasData = Object.keys(m).length > 0 && Object.keys(tm).length > 0 && Object.keys(tw).length > 0;
            if (!hasData) {
                console.error('[Heimdall] ❌ Cache local vacío o incompleto: se mantiene la configuración actual');
                return false;
            }
            MANAGERS_WEBHOOKS = m; TM_TO_OM = tm; TEAM_WEBHOOKS = tw;
            MOVEMENTS_WEBHOOK = GM_getValue('cached_MOVEMENTS_WEBHOOK', '');
            LOG_WEBHOOK_URL = GM_getValue('cached_LOG_WEBHOOK_URL', '');
            PWD_AGENTS = pwd; ACCOMMODATION_AGENTS = acc;
            try { TEAM_MEMBERS = JSON.parse(GM_getValue('cached_TEAM_MEMBERS', '[]')); } catch (e2) { TEAM_MEMBERS = []; }
            if (!TEAM_MEMBERS.length) TEAM_MEMBERS = Object.keys(tm).concat(Object.keys(tw)).filter(function (x, i, arr) { return arr.indexOf(x) === i; });
            webhooksLoaded = true;
            console.log('[Heimdall] 📦 Webhooks cargados desde cache local');
            console.log('[Heimdall] 📦 PWD_AGENTS desde cache: ' + PWD_AGENTS.length);
            console.log('[Heimdall] 📦 ACCOMMODATION_AGENTS desde cache: ' + ACCOMMODATION_AGENTS.length);
            return true;
        } catch (e) {
            console.error('[Heimdall] ❌ Error cargando cache:', e);
            return false;
        }
    }

// ===== INICIALIZACIÓN =====
function initializeWebhooks() {
    if (webhooksLoaded && (Date.now() - lastWebhookLoad) < WEBHOOK_CACHE_DURATION) {
        return Promise.resolve(true);
    }
    return loadWebhooksFromSharePoint().catch(function(error) {
        console.warn('[Heimdall] ⚠️ Falló SharePoint (' + error + '). Intentando cache...');
        lastWebhookError = String(error);
        if (loadWebhooksFromCache()) { webhookSource = 'cache'; return true; }
        console.error('[Heimdall] ❌ No hay webhooks disponibles.');
        return false;
    });
}

function refreshWebhooks() {
    lastWebhookLoad = 0;
    return initializeWebhooks();
}

// ===== NORMALIZE TEAM NAME =====
function normalizeTeamName(raw) {
    if (!raw) return '';
    var name = String(raw).replace(/[\u00a0\u2007\u202f\s]+/g, ' ').trim().toLowerCase();

    // Mapeo de prefijos a nombres específicos
    // Si el prefijo tiene un valor asignado, se reemplaza todo el team por ese valor
    var prefixMap = {
        'es dart': 'velasher'
    };

    // Primero verificar si algún prefijo mapeado aplica
    for (var prefix in prefixMap) {
        if (name.startsWith(prefix)) {
            return prefixMap[prefix];
        }
    }

    // Si no, solo quitar el prefijo "team" (con espacio, NBSP, "_", "-" o ":") y devolver el alias base
    name = name.replace(/^team(?:[\s_:\-]+|(?=[a-z]))/, '').trim();

    return name;
}
// team list check: "TEAM andystbu", "team andystbu" and "andystbu" are the same team (list entries normalized too)
function hdTeamIn(list, rawTeam) {
    var k = normalizeTeamName(rawTeam);
    if (!k) return false;
    for (var i = 0; i < list.length; i++) { if (normalizeTeamName(list[i]) === k) return true; }
    return false;
}

    

function writeMovementToExcel(agentLogin, fromState, toState, action, team, duration) {
    if (!webhooksLoaded) {
        uiWarn('⚠️ Webhooks not loaded: movement log to SharePoint skipped');
        return;
    }

    var now = new Date();
    var colombiaOffset = -5 * 60;
    var localOffset = now.getTimezoneOffset();
    var colombiaTime = new Date(now.getTime() + (localOffset + colombiaOffset) * 60000);

    var dateStr = colombiaTime.getFullYear() + '-' +
                  String(colombiaTime.getMonth() + 1).padStart(2, '0') + '-' +
                  String(colombiaTime.getDate()).padStart(2, '0');

    var hours = colombiaTime.getHours();
    var ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    if (hours === 0) hours = 12;
    var timeStr = String(hours).padStart(2, '0') + ':' +
                  String(colombiaTime.getMinutes()).padStart(2, '0') + ':' +
                  String(colombiaTime.getSeconds()).padStart(2, '0') + ' ' + ampm;

    var om = TM_TO_OM[(team || '').trim().toLowerCase()] || TM_TO_OM[normalizeTeamName(team || '')] || 'N/A';

    gmRequest({
        method: 'POST',
        url: SP_YALNUNEZ + '/_api/contextinfo',
        headers: { 'Accept': 'application/json;odata=verbose' },
        onload: function(digestResp) {
            try {
                if (digestResp.status !== 200) {
                    reportBg('❌ Failed to get digest: HTTP ' + digestResp.status);
                    return;
                }
                var digestData = JSON.parse(digestResp.responseText);
                var digest = digestData.d.GetContextWebInformation.FormDigestValue;

                gmRequest({
                    method: 'POST',
                    url: SP_YALNUNEZ + "/_api/web/lists/getbytitle('Stores_Heimdall_Movements_Log')/items",
                    headers: {
                        'Content-Type': 'application/json;odata=verbose',
                        'Accept': 'application/json;odata=verbose',
                        'X-RequestDigest': digest
                    },
                    data: JSON.stringify({
                        '__metadata': { 'type': 'SP.Data.Stores_x005f_Heimdall_x005f_Movements_x005f_LogListItem' },
                        'Title': dateStr,
                        'Time': timeStr,
                        'Agent': agentLogin,
                        'Team': team || 'N/A',
                        'OM': om,
                        'From': fromState,
                        'To': toState,
                        'Duration': duration || 'N/A',
                        'Action': action,
                        'BotOperator': BOT_OPERATOR
                    }),
                    onload: function(response) {
                        if (response.status >= 200 && response.status < 300) {
                            debugLog('📊 SP List log: ' + agentLogin + ' ' + fromState + ' → ' + toState);
                        } else {
                            reportBg('❌ SP List write HTTP ' + response.status, response.responseText ? response.responseText.substring(0, 500) : '');
                        }
                    },
                    onerror: function() { reportBg('❌ SP List write network error'); }
                });
            } catch (e) { reportBg('❌ Error getting digest:', e); }
        },
        onerror: function() { reportBg('❌ Digest request network error'); }
    });
}

// ===== HEARTBEAT DE ESTADO (una fila por operador, se actualiza) =====
// bot version in column "BotVersion" (single line of text). Missing column -> retried without it.
var HB_VERSION_FIELD = 'BotVersion';      // column display name
var _hbVerProp = null;                     // real REST property name (resolved from the list fields)
var _hbVerResolvedAt = 0;
var _hbNoVersionField = false, _hbNoVersionAt = 0;
var HB_VER_RETRY_MS = 10 * 60 * 1000;      // v2: retry the version field every 10 min (column may be created while the bot runs)
function hbBotVersion() { try { return String(GM_info.script.version || ''); } catch (e) { return ''; } }
// v2: look up the column by display name OR internal name -> EntityPropertyName (handles renamed columns like field_1)
function hbResolveVersionProp(done) {
    if (_hbVerProp && Date.now() - _hbVerResolvedAt < HB_VER_RETRY_MS) { done(_hbVerProp); return; }
    var url = SP_YALNUNEZ + "/_api/web/lists/getbytitle('" + BOT_STATUS_LIST + "')/fields?$select=Title,InternalName,EntityPropertyName&$filter=Hidden eq false";
    gmRequest({
        method: 'GET', url: url, headers: { 'Accept': 'application/json;odata=verbose' },
        onload: function (r) {
            var prop = null;
            try {
                if (r.status === 200) {
                    var want = HB_VERSION_FIELD.toLowerCase();
                    (JSON.parse(r.responseText).d.results || []).forEach(function (f) {
                        if (prop) return;
                        if (String(f.Title || '').trim().toLowerCase() === want || String(f.InternalName || '').toLowerCase() === want)
                            prop = f.EntityPropertyName || f.InternalName;
                    });
                }
            } catch (e) { console.error('[Heimdall] BotVersion field lookup parse error:', e); }
            _hbVerProp = prop; _hbVerResolvedAt = Date.now();
            if (prop) console.log('[Heimdall] BotVersion column -> property "' + prop + '"');
            done(prop);
        },
        onerror: function () { done(_hbVerProp); }
    });
}
function hbSend(opts, buildPayload, label) {
    if (_hbNoVersionField && Date.now() - _hbNoVersionAt >= HB_VER_RETRY_MS) _hbNoVersionField = false;
    var userOnload = opts.onload;
    function sendWithout() {
        opts.data = buildPayload(null);
        opts.onload = userOnload;
        gmRequest(opts);
    }
    if (_hbNoVersionField) { sendWithout(); return; }
    hbResolveVersionProp(function (prop) {
        if (!prop) {
            _hbNoVersionField = true; _hbNoVersionAt = Date.now();
            uiWarn('⚠️ Heartbeat: column "' + HB_VERSION_FIELD + '" not found in ' + BOT_STATUS_LIST + ', version not written (add the column)', 'hb-nover');
            sendWithout();
            return;
        }
        opts.data = buildPayload(prop);
        opts.onload = function (r) {
            if (r.status === 400) {
                _hbNoVersionField = true; _hbNoVersionAt = Date.now(); _hbVerProp = null;
                var body = r.responseText ? String(r.responseText).substring(0, 200) : '';
                console.warn('[Heimdall] Heartbeat ' + label + ' with "' + prop + '" -> 400: ' + body);
                uiWarn('⚠️ Heartbeat: SharePoint rejected column "' + prop + '" (HTTP 400), version not written. Retrying in 10 min', 'hb-nover');
                sendWithout();
                return;
            }
            userOnload(r);
        };
        gmRequest(opts);
    });
}
function writeHeartbeat(status) {
    gmRequest({
        method: 'POST',
        url: SP_YALNUNEZ + '/_api/contextinfo',
        headers: { 'Accept': 'application/json;odata=verbose' },
        onload: function(digestResp) {
            try {
                if (digestResp.status !== 200) {
                    reportBg('❌ Heartbeat digest HTTP ' + digestResp.status);
                    return;
                }
                var digest = JSON.parse(digestResp.responseText).d.GetContextWebInformation.FormDigestValue;

                // Timestamp en hora Colombia (UTC-5)
                var now = new Date();
                var colTime = new Date(now.getTime() + (now.getTimezoneOffset() - 300) * 60000);
                var ts = colTime.getFullYear() + '-' +
                         String(colTime.getMonth() + 1).padStart(2, '0') + '-' +
                         String(colTime.getDate()).padStart(2, '0') + ' ' +
                         colTime.toLocaleTimeString('en-US', { hour12: true });

                var me = BOT_OPERATOR.trim().toLowerCase();

                // Paso 1: Buscar si ya existe la fila de este operador
                var findUrl = SP_YALNUNEZ + "/_api/web/lists/getbytitle('" + BOT_STATUS_LIST +
                              "')/items?$select=Id,Title&$filter=Title eq '" + me + "'&$orderby=Id asc&$top=20";

                gmRequest({
                    method: 'GET',
                    url: findUrl,
                    headers: { 'Accept': 'application/json;odata=verbose' },
                    onload: function(findResp) {
                        var existingId = null;
                        var lookupOk = false;
                        try {
                            if (findResp.status === 200) {
                                var results = JSON.parse(findResp.responseText).d.results;
                                lookupOk = true;
                                if (results && results.length > 0) existingId = results[0].Id;
                                if (results && results.length > 1) uiWarn('⚠️ ' + results.length + ' status rows for ' + me + ' in ' + BOT_STATUS_LIST + ': delete the duplicates (updating the oldest)');
                            }
                        } catch (e) { console.error('[Heimdall] ❌ Heartbeat lookup parse error:', e); }
                        if (!lookupOk) {
                            // do NOT create a new row when the lookup failed (avoids duplicate rows that break the kill switch)
                            reportBg('⚠️ Heartbeat lookup failed (HTTP ' + findResp.status + '): skipped this cycle');
                            return;
                        }

                        var buildPayload = function (withVersion) {
                            var item = {
                                '__metadata': { 'type': 'SP.Data.Heimdall_x005f_Bot_x005f_StatusListItem' },
                                'Title': BOT_OPERATOR,
                                'Status': status,
                                'LastSeen': ts,
                                'Vertical': BOT_VERTICAL
                            };
                            if (withVersion) item[withVersion] = hbBotVersion(); // withVersion = REST property name or null
                            return JSON.stringify(item);
                        };

                        if (existingId) {
                            // Ya existe → ACTUALIZAR esa fila (MERGE)
                            hbSend({
                                method: 'POST',
                                url: SP_YALNUNEZ + "/_api/web/lists/getbytitle('" + BOT_STATUS_LIST + "')/items(" + existingId + ")",
                                headers: {
                                    'Content-Type': 'application/json;odata=verbose',
                                    'Accept': 'application/json;odata=verbose',
                                    'X-RequestDigest': digest,
                                    'X-HTTP-Method': 'MERGE',
                                    'IF-MATCH': '*'
                                },
                                onload: function(r) {
                                    if (r.status >= 200 && r.status < 300) debugLog('💓 Heartbeat MERGE: ' + status + ' (' + BOT_VERTICAL + ')');
                                    else reportBg('❌ Heartbeat MERGE HTTP ' + r.status);
                                },
                                onerror: function() { reportBg('❌ Heartbeat MERGE network error'); }
                            }, buildPayload, 'MERGE');
                        } else {
                            // No existe → CREAR fila nueva
                            hbSend({
                                method: 'POST',
                                url: SP_YALNUNEZ + "/_api/web/lists/getbytitle('" + BOT_STATUS_LIST + "')/items",
                                headers: {
                                    'Content-Type': 'application/json;odata=verbose',
                                    'Accept': 'application/json;odata=verbose',
                                    'X-RequestDigest': digest
                                },
                                onload: function(r) {
                                    if (r.status >= 200 && r.status < 300) debugLog('💓 Heartbeat CREATE: ' + status + ' (' + BOT_VERTICAL + ')');
                                    else reportBg('❌ Heartbeat CREATE HTTP ' + r.status, r.responseText ? r.responseText.substring(0, 300) : '');
                                },
                                onerror: function() { reportBg('❌ Heartbeat CREATE network error'); }
                            }, buildPayload, 'CREATE');
                        }
                    },
                    onerror: function() { reportBg('❌ Heartbeat find network error'); }
                });
            } catch (e) { reportBg('❌ Heartbeat error:', e); }
        },
        onerror: function() { reportBg('❌ Heartbeat digest network error'); }
    });
}
// ===== LEER KILL SWITCH (Status del operador en la lista) =====
function checkRemoteStatus(callback) {
    var me = BOT_OPERATOR.trim().toLowerCase();
    var url = SP_YALNUNEZ + "/_api/web/lists/getbytitle('" + BOT_STATUS_LIST +
              "')/items?$select=Id,Title,Status&$filter=Title eq '" + me + "'&$top=20";
    gmRequest({
        method: 'GET',
        url: url,
        headers: { 'Accept': 'application/json;odata=verbose' },
        onload: function(r) {
            try {
                if (r.status !== 200) { uiWarn('⚠️ Kill switch unreadable (HTTP ' + r.status + '): continuing ON'); callback('ON'); return; } // si falla, no apagar
                var results = JSON.parse(r.responseText).d.results;
                if (results && results.length > 0) {
                    if (results.length > 1) uiWarn('⚠️ ' + results.length + ' status rows for ' + me + ' in ' + BOT_STATUS_LIST + ': delete the duplicates');
                    var anyOff = results.some(function(x) { return (x.Status || 'ON').toString().trim().toUpperCase() === 'OFF'; });
                    callback(anyOff ? 'OFF' : 'ON');
                } else {
                    callback('ON'); // sin fila = no apagar
                }
            } catch(e) { uiWarn('⚠️ Kill switch response unreadable: continuing ON'); callback('ON'); }
        },
        onerror: function() { uiWarn('⚠️ Kill switch unreachable (network/timeout): continuing ON'); callback('ON'); } // si falla la red, no apagar
    });
}
// ===== SHAREPOINT WARM-UP (only when the webhook Excel fails) =====
// Opening the Excel in SharePoint refreshes the SharePoint session; then the config download usually works.
var _spWarmLastAt = 0, _spWarmRunning = false;
var SP_WARM_MIN_GAP_MS = 10 * 60 * 1000;   // at most one background tab every 10 minutes
var SP_WARM_WAIT_MS = 20000;               // time the Excel tab stays open before retrying
function warmSharePointAndRetry(why) {
    if (_spWarmRunning || Date.now() - _spWarmLastAt < SP_WARM_MIN_GAP_MS) return Promise.resolve(false);
    if (typeof GM_openInTab !== 'function') { uiWarn('⚠️ GM_openInTab not available: open the webhooks Excel manually'); return Promise.resolve(false); }
    _spWarmRunning = true;
    _spWarmLastAt = Date.now();
    var tab = null;
    try { tab = GM_openInTab(EXCEL_DIRECT_URL, { active: false, insert: true, setParent: true }); }
    catch (e) { _spWarmRunning = false; reportBg('❌ Could not open the webhooks Excel tab: ' + (e && e.message ? e.message : e), e); return Promise.resolve(false); }
    uiWarn('📂 Webhooks failed (' + why + '): opened the Excel in a background tab, retrying in ' + (SP_WARM_WAIT_MS / 1000) + 's...', 'sp-warm-open');
    return new Promise(function (resolve) {
        setTimeout(function () {
            refreshWebhooks().then(function (ok) {
                var fromSP = ok && webhookSource === 'SharePoint';
                if (fromSP) uiWarn('✅ Webhooks loaded from SharePoint after opening the Excel', 'sp-warm-ok');
                else uiWarn('⚠️ Webhooks still not loading from SharePoint (' + (ok ? 'using cache' : 'none') + '); will retry later', 'sp-warm-fail');
                resolve(fromSP);
            }, function () { resolve(false); }).then(function () {
                try { if (tab && typeof tab.close === 'function') tab.close(); } catch (e) { /* tab already closed by the user */ }
                _spWarmRunning = false;
            });
        }, SP_WARM_WAIT_MS);
    });
}
// ===== CARGAR WEBHOOKS (sin bloquear el UI) =====
initializeWebhooks().then(function(ready) {
    if (ready) {
        console.log('[Heimdall] ✅ Webhooks listos');
        setTimeout(function () { hdAskOperator(); }, 0);   // login prompt only once the Team Member list is known
        if (webhookSource === 'cache') {
            uiWarn('⚠️ Using cached webhooks: SharePoint failed (' + lastWebhookError + ').');
            warmSharePointAndRetry('using cache at load');
        }
    } else {
        console.warn('[Heimdall] ⚠️ Webhooks no disponibles');
        uiWarn('⚠️ Heimdall: webhooks could not be loaded (SharePoint). Opening the Excel in a background tab to retry...');
        warmSharePointAndRetry('not loaded at load').then(function(ok) {
            // the warm-up did not fix it: fall back to the original pop-up so the operator acts
            if (!ok && !webhooksLoaded) alert('⚠️ Heimdall: No se pudieron cargar los webhooks.\nAbre el Excel en SharePoint y recarga CAMP.\n\n' + EXCEL_DIRECT_URL);
        });
    }
});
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
    // single place that sets AutoClick (button toggle + auto-ON at Start)
    function setAutoClick(enabled) {
        autoClickEnabled = enabled;
        autoClickBtn.textContent = autoClickEnabled ? '\u{1F7E2} AutoClick ON' : '\u{1F534} AutoClick OFF';
        autoClickBtn.style.background = autoClickEnabled ? '#28a745' : '#ff4d4d';
        addStatusMessage(autoClickEnabled ? 'AutoClick ENABLED' : 'AutoClick DISABLED');
    }
    autoClickBtn.addEventListener('click', () => {
        setAutoClick(!autoClickEnabled);
    });

    // Unlock Email button (automatic release of stuck ENDED emails); ON at Start, like AutoClick
    let unlockEnabled = false;
    const unlockBtn = document.createElement('button');
    unlockBtn.style.cssText = `padding: 8px 15px; cursor: pointer; background: #ff4d4d; color: white; border: 2px solid white; border-radius: 4px; font-weight: bold;`;
    unlockBtn.textContent = '\u{1F512} Unlock Email OFF';
    function setUnlockEmail(enabled) {
        unlockEnabled = enabled;
        unlockBtn.textContent = unlockEnabled ? '\u{1F513} Unlock Email ON' : '\u{1F512} Unlock Email OFF';
        unlockBtn.style.background = unlockEnabled ? '#28a745' : '#ff4d4d';
        addStatusMessage(unlockEnabled ? 'Unlock Email ENABLED' : 'Unlock Email DISABLED (stuck emails will NOT be released)');
    }
    unlockBtn.addEventListener('click', () => {
        setUnlockEmail(!unlockEnabled);
    });

    const debugMode = true;   // debug log always ON (no panel button)

    controls.appendChild(startBtn);
    controls.appendChild(pauseBtn);
    controls.appendChild(autoClickBtn);
    controls.appendChild(unlockBtn);   // Debug button removed
    setTimeout(function () { try { controls.appendChild(uwLabel); } catch (e) { /* label only */ } }, 0);   // Unlock Worker status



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
    const optMeeting = document.createElement('option');   // manual change to Meeting
    optMeeting.value = 'Meeting';
    optMeeting.textContent = 'Meeting';
    stateSelect.appendChild(optSystem);
    stateSelect.appendChild(optOffline);
    stateSelect.appendChild(optMeeting);
    const optRelease = document.createElement('option');   // manual Unlock Email: the login is sent to the Unlock Worker tab
    optRelease.value = 'ReleaseEmail';
    optRelease.textContent = 'Release Email (Unlock Worker)';
    stateSelect.appendChild(optRelease);
    stateSelect.addEventListener('change', function () { manualBtn.textContent = stateSelect.value === 'ReleaseEmail' ? 'Release Email' : 'Change State'; });

    const manualBtn = document.createElement('button');
    manualBtn.style.cssText = `padding: 8px 15px; cursor: pointer; background: #ff8c00; color: white; border: 2px solid white; border-radius: 4px; font-weight: bold; font-size: 11px;`;
    manualBtn.textContent = 'Change State';
    manualBtn.addEventListener('click', async () => {
        const login = manualInput.value.trim().toLowerCase();
        const targetState = stateSelect.value;
        if (targetState === 'ReleaseEmail') {   // manual Release Email -> Unlock Worker (never the operator's mass actions)
            if (!login) { addStatusMessage('\u26A0\uFE0F Enter an agent login first'); return; }
            if (unlockManualRelease(login)) manualInput.value = '';
            return;
        }
        if (!login) {
            addStatusMessage('\u{26A0}\u{FE0F} Enter an agent login first');
            return;
        }

        // ===== DISCONNECT ALL / MEETING ALL (operator's own login) =====
        if (login === BOT_OPERATOR.trim().toLowerCase()) {
            // Meeting selected -> everyone to Meeting; anything else -> Disconnect All (Offline), as before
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
                        sendMovementLog(agentLogin, currentState, massState, massLabel, cells[idx.team].textContent.trim());   // CAMP team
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

            // Enviar alerta al OM
            const operatorOM = TM_TO_OM[BOT_OPERATOR.trim().toLowerCase()];
            const alertUrl = operatorOM ? MANAGERS_WEBHOOKS[operatorOM] : MOVEMENTS_WEBHOOK;

            gmRequest({
                method: 'POST',
                url: alertUrl,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({
                    Content: massState === 'Meeting'
                        ? `/md\n\u{1F4C5} **Meeting All Ejecutado**\n\n**${BOT_OPERATOR}** movió a **${movedCount} agentes** a Meeting.\nFallidos: ${failedCount}\n\nHora: ${new Date().toLocaleTimeString()}`
                        : `/md\n\u{1F6A8} **Disconnect All Ejecutado**\n\n**${BOT_OPERATOR}** desconectó a **${movedCount} agentes** a Offline.\nFallidos: ${failedCount}\n\nHora: ${new Date().toLocaleTimeString()}`
                }),
                onload: (r) => { addStatusMessage(r.status < 300 ? `\u{1F4E4} ${massLabel} alert sent` : `\u{274C} Alert HTTP ${r.status}`); },
                onerror: () => { addStatusMessage(`\u{274C} ${massLabel} alert failed`); }
            });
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
        let moveTeam = 'N/A', moveFrom = 'Manual';

        for (const row of rows) {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 5) {
                const agentText = cells[idx.agent].textContent.trim();
                const agentLogin = agentText.replace(/@amazon.*$/i, '').trim().toLowerCase();
                if (agentLogin === login) {
                    targetCell = cells[idx.state];
                    agentFullName = agentText;
                    moveTeam = idx.team !== -1 ? cells[idx.team].textContent.trim() : 'N/A';
                    moveFrom = targetCell.textContent.trim() || 'Manual';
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
            sendMovementLog(login, moveFrom, targetState, 'Manual Change', moveTeam);
            manualInput.value = '';

            // Enviar alerta al OM del operador
            const operatorOM = TM_TO_OM[BOT_OPERATOR.trim().toLowerCase()];
            const alertUrl = operatorOM ? MANAGERS_WEBHOOKS[operatorOM] : MOVEMENTS_WEBHOOK;

            gmRequest({
                method: 'POST',
                url: alertUrl,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({
                    Content: `/md\n\u{2699}\u{FE0F} **Cambio Manual de Estado**\n\n**${BOT_OPERATOR}** movió a **${login}** a estado **${targetState}** manualmente.\n\nHora: ${new Date().toLocaleTimeString()}`
                }),
                onload: (r) => { addStatusMessage(r.status < 300 ? `\u{1F4E4} Manual change alert sent [${operatorOM || 'fallback'}]` : `\u{274C} Alert HTTP ${r.status}`); },
                onerror: () => { addStatusMessage('\u{274C} Manual change alert failed'); }
            });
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
    // ║              AUX THRESHOLDS CONFIGURATION                    ║
    // ║  Defines max allowed duration (in seconds) per AUX state.   ║
    // ║  If an agent exceeds the threshold, the bot takes action.   ║
    // ╚══════════════════════════════════════════════════════════════╝

    const AUX_THRESHOLDS = {
        'Available': 10800,// 3:00:00 - Alert only (no disconnect)
        'Meeting': 10800,// 3:00:00 - Alert only (no disconnect)
        'Training': 10800,// 3:00:00 - Alert only (no disconnect)
        'Project': 10800,// 3:00:00 - Alert only (no disconnect)
        'Missed': 90,// 0:01:30 - Disconnect to Offline
        'Email': 90,// 0:01:30 - Disconnect to Offline
        'Break': 915,// 0:15:15 - Disconnect to Offline
        'Break2': 915,// 0:15:15 - Disconnect to Offline
        'Break3': 615,// 0:10:15 - Disconnect to Offline
        'Personal': 1575,// 0:26:15 - Disconnect to Offline
        'Lunch': 3615,// 1:00:15 - Disconnect to Offline
        'System': 600,// 0:10:00 - Disconnect to Offline
        'On Contact': 1800,// 0:30:00 - Alert only (no disconnect)
        'UpcomingOffline': 60// 0:01:00 - Disconnect to Offline
    };
    // ╔══════════════════════════════════════════════════════════════╗
    // ║           OPERATION HOURS — Auto-Disconnect Outside Hours    ║
    // ╚══════════════════════════════════════════════════════════════╝

    const OPERATION_HOURS = {
        startHour: 1,
        startMinute: 0,
        endHour: 23,
        endMinute: 0,
        graceMinutes: 10
    };

   function isOutsideOperationHours() {
        const now = new Date();
        // Convertir a hora Colombia (UTC-5)
        const colombiaOffset = -5 * 60;
        const localOffset = now.getTimezoneOffset();
        const colombiaTime = new Date(now.getTime() + (localOffset + colombiaOffset) * 60000);

        const hours = colombiaTime.getHours();
        const minutes = colombiaTime.getMinutes();
        const currentTotalMinutes = hours * 60 + minutes;

        // Límite inferior: 02:55 (startHour - graceMinutes)
        const lowerLimit = (OPERATION_HOURS.startHour * 60 + OPERATION_HOURS.startMinute) - OPERATION_HOURS.graceMinutes;
        // Límite superior: 23:05 (endHour + graceMinutes)
        const upperLimit = (OPERATION_HOURS.endHour * 60 + OPERATION_HOURS.endMinute) + OPERATION_HOURS.graceMinutes;

        // Fuera de operación si es ANTES de 02:55 O DESPUÉS de 23:05
        return (currentTotalMinutes < lowerLimit || currentTotalMinutes > upperLimit);
    }

    // ╔══════════════════════════════════════════════════════════════╗
    // ║              PWD AGENTS — Extended Break                     ║
    // ║  Agents with disability accommodation get 20:15 (1215s)     ║
    // ║  for Break and Break2 instead of the standard 15:15 (915s). ║
    // ║  🔄 Loaded dynamically from SharePoint Excel                ║
    // ╚══════════════════════════════════════════════════════════════╝

    var PWD_AGENTS = [];
    const PWD_BREAK_THRESHOLD = 1215; // 0:20:15


    function getBreakThreshold(agentName, state) {
        const login = agentName.replace(/@amazon.*$/i, '').trim().toLowerCase();

        // 1. Check ACCOMMODATION first (custom per Break/Break2)
        if (ACCOMMODATION_AGENTS.includes(login)) {
            if (state === 'Break') return ACCOMMODATION_BREAK1_THRESHOLD;// 30:15
            if (state === 'Break2') return ACCOMMODATION_BREAK2_THRESHOLD;// 30:15
            if (state === 'Break3') return ACCOMMODATION_BREAK3_THRESHOLD;// 30:15
        }

        // 2. Check PWD (same extended threshold for both breaks)
        if (PWD_AGENTS.includes(login)) return PWD_BREAK_THRESHOLD; // 20:15

        // 3. Default threshold (respeta el umbral propio de cada estado)
        return AUX_THRESHOLDS[state] !== undefined ? AUX_THRESHOLDS[state] : AUX_THRESHOLDS.Break;
    }

    // ╔══════════════════════════════════════════════════════════════╗
    // ║     ACCOMMODATION AGENTS — Custom Break Thresholds          ║
    // ║  These agents have special accommodation:                   ║
    // ║  Break1 = 35:15 (2115s) instead of 15:15 (915s)            ║
    // ║  Break2 = 30:15 (1815s) instead of 15:15 (915s)            ║
    // ║  Break3 = 35:15 (2115s) instead of 10:15 (615s)            ║
    // ║  Personal = 36:15 (2175s) instead of 6:15 (375s)           ║
    // ║  🔄 Loaded dynamically from SharePoint Excel                ║
    // ╚══════════════════════════════════════════════════════════════╝

    var ACCOMMODATION_AGENTS = [];
    const ACCOMMODATION_BREAK1_THRESHOLD = 2115; // 0:35:15
    const ACCOMMODATION_BREAK2_THRESHOLD = 1815; // 0:30:15
    const ACCOMMODATION_BREAK3_THRESHOLD = 2115; // 0:35:15
    const ACCOMMODATION_PERSONAL_THRESHOLD = 2175; // 0:36:15



    // ╔══════════════════════════════════════════════════════════════╗
    // ║           NEW HIRE AGENTS — Extended On Contact              ║
    // ║  New hires get 60:00 (3600s) for On Contact alerts instead  ║
    // ║  of the standard 30:00 (1800s). Alert only, no disconnect.  ║
    // ╚══════════════════════════════════════════════════════════════╝

      const NEW_HIRE_TMS = [   // editable list (not in the Excel): add or remove here
          'camargis',
          'claraaqu',
          'cruizher',
          'florezhi',
          'gonzylau',
          'jcaldani',
          'llandine',
          'luribesa',
          'robayotl',
          'sandreac',
          'rdrkat',
          'svilaura'
      ];
    const NEW_HIRE_ON_CONTACT_THRESHOLD = 3600; // 1:00:00


    // ╔══════════════════════════════════════════════════════════════╗
    // ║           EMAIL EXTENDED TMs — No Disconnect on Email        ║
    // ║  Para estos TMs, el estado Email NO desconecta al agente.   ║
    // ║  En su lugar, solo se notifica al OM cuando el agente       ║
    // ║  supera los 15 minutos (900) en Email.                    ║
    // ║  El bot lee la columna "Team" para determinar si aplica.    ║
    // ╚══════════════════════════════════════════════════════════════╝

    const EMAIL_EXTENDED_TMS = [   // editable list (not in the Excel): add or remove here
        'elsbolan',
        'andystbu',
        'TEAM andystbu',
        'jugarzo',
        'jumurcia',
        'lauracrc',
        'leipaula',
        'romecin',
        'valgarzo',
        'brayandv',
        'kelyrami',
        'gulaurac',
        'olarta',
        'dabroche',
        'anuarado',
        'ilauraca',
        'josealso',
        'gsarmiec',
        'rivediaj',
        'dianapam',
        'ranbello',
        'juborjav',
        'acordead',
        'ynicolca',
        'juamartt',
        'lopeglui',
        'legnayoh',
        'rendonbe',
        'didiazva',
        'fqvn',
        'jonleoj',
        'cxfriasa',
        'araujh',
        'sebasus',
        'storresg',
        'aradan',
        'jdiazhur',
        'scstano',
        'jorgmune',
        'alopzg',
        'ramariaj',
        'perginna',
        'adouglyg',
        'glafonso',
        'mosquchr',
        'chrixp',
        'fonjairo',
        'lunarva',
        'javdiazp',
        'catanolc',
        'sfrancn',
        'jenargue',
        'jeshin',
        'narancri',
        'ES DART',
        'jorgenll',
        'gsamierc',
        'galveesl',
	'jesusfav',
        'velasher'
    ];
    const EMAIL_EXTENDED_THRESHOLD = 900; // 0:15:00

    // ╔══════════════════════════════════════════════════════════════╗
    // ║   UPCOMING OFFLINE EXTENDED TMs — No Disconnect, Alert Only  ║
    // ║  Para estos TMs, el estado UpcomingOffline NO desconecta.   ║
    // ║  En su lugar, solo se notifica cuando el agente supera      ║
    // ║  los 10 minutos (600s) en UpcomingOffline.                  ║
    // ╚══════════════════════════════════════════════════════════════╝

    const UPCOMING_OFFLINE_EXTENDED_TMS = [   // editable list (not in the Excel): add or remove here
        'kelyrami',
        'gulaurac',
        'olarta',
        'dabroche',
        'anuarado',
        'ilauraca',
        'josealso',
        'gsarmiec',
        'rivediaj',
        'dianapam',
        'ranbello',
        'juborjav',
        'acordead',
        'ynicolca',
        'juamartt',
        'lopeglui',
        'legnayoh',
        'rendonbe',
        'didiazva',
        'jeshin',
        'narancri',
        'ES DART',
        'fqvn',
        'isblanco',
        'dirubio',
        'alvazlu'
    ];
    const UPCOMING_OFFLINE_EXTENDED_THRESHOLD = 600; // 0:10:00

    // ╔══════════════════════════════════════════════════════════════╗
    // ║           AUTO-OFFLINE STATES                                ║
    // ║  States where the bot will automatically disconnect agents   ║
    // ║  to Offline when threshold is exceeded (via AutoClick).      ║
    // ║  States NOT listed here are alert-only (no state change).   ║
    // ╚══════════════════════════════════════════════════════════════╝

    const AUTO_OFFLINE_STATES = ['Missed', 'Break', 'Break2', 'Break3', 'Personal', 'Lunch', 'System', 'Email', 'UpcomingOffline'];   // editable list (not in the Excel)

    // ╔══════════════════════════════════════════════════════════════╗
    // ║     NO DISCONNECT AGENTS — Alert Only, No Auto-Offline      ║
    // ║  These agents will NOT be moved to Offline automatically    ║
    // ║  in any AUTO_OFFLINE_STATE. The bot will only send the      ║
    // ║  alert to the OM when the threshold is exceeded.            ║
    // ╚══════════════════════════════════════════════════════════════╝

    const NO_DISCONNECT_AGENTS = [   // editable list (not in the Excel): add or remove here
        'calvotga',
        'kevcsti',
        'solacind',
        'ylopezar',
        'urenseba',
        'offek',
        'jaenc',
        'castcata',
        'migulate',
        'sjimener',
        'alfresa',
        'saljus',
        'gabrsanu',
        'durakimb',
        'hidjenni',
        'ssanchea',
        'rdmich',
        'wendolc',
        'zssegura'
    ];


    // ╔══════════════════════════════════════════════════════════════╗
    // ║   CONFIG CONSISTENCY                                          ║
    // ╚══════════════════════════════════════════════════════════════╝
    // long-contact limits (also rows in the Excel 'Thresholds' sheet). Declared here, before any compliance check.
    const EMAIL_LONG_SINGLE_THRESHOLD = 1200;    // 0:20:00 Email-Contact Duration with 1 active Email
    const EMAIL_LONG_MULTI_THRESHOLD = 2400;     // 0:40:00 Email-Contact Duration with 2 active Emails
    const EMAIL_LONG_TRIPLE_THRESHOLD = 3600;    // 1:00:00 Email-Contact Duration with 3+ active Emails
    const LONG_ALERT_REPEAT_SECONDS = 600;       // 0:10:00 reminder per agent (all alert-only states + long Email)
    const HD_CB_SHEET = atob('VGhyZXNob2xkcw==');
    const HD_CB_CACHE_KEY = 'cached_cfgb_v1';
    const HD_REQUIRED_AUX = ['Available', 'Meeting', 'Training', 'Project', 'Missed', 'Email', 'Break', 'Break2', 'Break3', 'Personal', 'Lunch', 'System', 'On Contact', 'UpcomingOffline'];
    const HD_SCALARS = ['PWD_BREAK_THRESHOLD', 'ACCOMMODATION_BREAK1_THRESHOLD', 'ACCOMMODATION_BREAK2_THRESHOLD', 'ACCOMMODATION_BREAK3_THRESHOLD',
        'ACCOMMODATION_PERSONAL_THRESHOLD', 'NEW_HIRE_ON_CONTACT_THRESHOLD', 'EMAIL_EXTENDED_THRESHOLD', 'UPCOMING_OFFLINE_EXTENDED_THRESHOLD'];
    // optional keys: checked only when the Excel has them
    const HD_SCALARS_OPT = ['EMAIL_LONG_SINGLE_THRESHOLD', 'EMAIL_LONG_MULTI_THRESHOLD', 'EMAIL_LONG_TRIPLE_THRESHOLD', 'LONG_ALERT_REPEAT_SECONDS'];
    const HD_LISTS_IN_SCRIPT = ['NEW_HIRE_TMS', 'EMAIL_EXTENDED_TMS', 'UPCOMING_OFFLINE_EXTENDED_TMS', 'AUTO_OFFLINE_STATES', 'NO_DISCONNECT_AGENTS'];
    const HD_OPERATION = { OPERATION_START_HOUR: ['startHour', 23], OPERATION_START_MINUTE: ['startMinute', 59], OPERATION_END_HOUR: ['endHour', 23],
        OPERATION_END_MINUTE: ['endMinute', 59], OPERATION_GRACE_MINUTES: ['graceMinutes', 240] };
    // HD-CORE-BEGIN
    function hdCanon(v) {
        if (Array.isArray(v)) return '[' + v.map(hdCanon).sort().join(',') + ']';
        if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + hdCanon(v[k]); }).join(',') + '}';
        return JSON.stringify(v);
    }
    function hdHash(str) {
        let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
        for (let i = 0; i < str.length; i++) {
            const ch = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
        h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
        h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return 'HD-' + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0').toUpperCase();
    }
    function hdIntegrityParts() {
        const o = { AUX_THRESHOLDS: AUX_THRESHOLDS, OPERATION_HOURS: OPERATION_HOURS };
        o.PWD_BREAK_THRESHOLD = PWD_BREAK_THRESHOLD;
        o.ACCOMMODATION_BREAK1_THRESHOLD = ACCOMMODATION_BREAK1_THRESHOLD;
        o.ACCOMMODATION_BREAK2_THRESHOLD = ACCOMMODATION_BREAK2_THRESHOLD;
        o.ACCOMMODATION_BREAK3_THRESHOLD = ACCOMMODATION_BREAK3_THRESHOLD;
        o.ACCOMMODATION_PERSONAL_THRESHOLD = ACCOMMODATION_PERSONAL_THRESHOLD;
        o.NEW_HIRE_ON_CONTACT_THRESHOLD = NEW_HIRE_ON_CONTACT_THRESHOLD;
        o.EMAIL_EXTENDED_THRESHOLD = EMAIL_EXTENDED_THRESHOLD;
        o.UPCOMING_OFFLINE_EXTENDED_THRESHOLD = UPCOMING_OFFLINE_EXTENDED_THRESHOLD;
        const opt = { EMAIL_LONG_SINGLE_THRESHOLD: EMAIL_LONG_SINGLE_THRESHOLD, EMAIL_LONG_MULTI_THRESHOLD: EMAIL_LONG_MULTI_THRESHOLD, EMAIL_LONG_TRIPLE_THRESHOLD: EMAIL_LONG_TRIPLE_THRESHOLD, LONG_ALERT_REPEAT_SECONDS: LONG_ALERT_REPEAT_SECONDS };
        const refV = (typeof hdRef !== 'undefined' && hdRef && hdRef.values) ? hdRef.values : {};
        Object.keys(opt).forEach(function (k) { if (k in refV) o[k] = opt[k]; });
        return o;
    }
    function hdComputeFrom(values) {
        const parts = {};
        Object.keys(values).forEach(function (k) { parts[k] = hdHash(k + '=' + hdCanon(values[k])); });
        return { total: hdHash(hdCanon(values)), parts: parts, values: values };
    }
    function hdIntegrityCompute() { return hdComputeFrom(hdIntegrityParts()); }
    // seconds from a cell: 915 | "915" | "15:15" (m:ss) | "0:15:15" (h:mm:ss) | Excel time value (fraction of a day)
    function hdSeconds(v) {
        if (typeof v === 'number') {
            if (v > 0 && v < 1) return Math.round(v * 86400);
            return Number.isInteger(v) && v >= 0 && v <= 172800 ? v : null;
        }
        const t = String(v == null ? '' : v).trim();
        if (/^\d+$/.test(t)) { const n = parseInt(t, 10); return n <= 172800 ? n : null; }
        const m = t.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
        if (!m) return null;
        return m[3] !== undefined ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (+m[1]) * 60 + (+m[2]);
    }
    function hdParseCfgRows(rows) {
        const aux = {}, op = {}, sc = {}, errors = [], seen = {};
        for (let i = 0; i < rows.length; i++) {
            const key = String(rows[i][0] == null ? '' : rows[i][0]).trim();
            const raw = rows[i][1];
            if (!key || key === 'Setting' || key.charAt(0) === '#') continue;
            const where = ' (fila ' + (i + 1) + ')';
            if (HD_LISTS_IN_SCRIPT.indexOf(key) >= 0) continue;
            if (seen[key]) { errors.push(key + ' repetido' + where); continue; }
            seen[key] = true;
            if (key.indexOf('AUX_') === 0) {
                const sec = hdSeconds(raw);
                if (sec === null) errors.push(key + ': valor inválido "' + raw + '"' + where); else aux[key.substring(4)] = sec;
            } else if (HD_OPERATION[key]) {
                const n = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw).trim()) ? parseInt(String(raw).trim(), 10) : NaN);
                if (!Number.isInteger(n) || n < 0 || n > HD_OPERATION[key][1]) errors.push(key + ': valor inválido "' + raw + '"' + where); else op[HD_OPERATION[key][0]] = n;
            } else if (HD_SCALARS.indexOf(key) >= 0 || HD_SCALARS_OPT.indexOf(key) >= 0) {
                const sec = hdSeconds(raw);
                if (sec === null) errors.push(key + ': valor inválido "' + raw + '"' + where); else sc[key] = sec;
            } else {
                errors.push('clave desconocida "' + key + '"' + where);
            }
        }
        HD_REQUIRED_AUX.forEach(function (k) { if (!(k in aux) && !errors.some(function (e) { return e.indexOf('AUX_' + k + ':') === 0; })) errors.push('falta AUX_' + k); });
        Object.keys(HD_OPERATION).forEach(function (k) { if (!(HD_OPERATION[k][0] in op) && !seen[k]) errors.push('falta ' + k); });
        HD_SCALARS.forEach(function (k) { if (!(k in sc) && !seen[k]) errors.push('falta ' + k); });
        if (errors.length) return { errors: errors };
        const values = { AUX_THRESHOLDS: aux, OPERATION_HOURS: op };
        HD_SCALARS.forEach(function (k) { values[k] = sc[k]; });
        HD_SCALARS_OPT.forEach(function (k) { if (k in sc) values[k] = sc[k]; });
        return { values: values };
    }
    // HD-CORE-END

    var hdRefReady = false, hdRefSource = '', hdRef = null, hdCfgErrKey = '';
    var hdIntegrityBlocked = false, hdIntegrityAlertedKey = '', hdIntegrityBar = null, hdBarMode = '';
    function hdDeepFreeze(o) { if (o && typeof o === 'object') { Object.keys(o).forEach(function (k) { hdDeepFreeze(o[k]); }); Object.freeze(o); } return o; }
    function hdSetRef(values, source) {
        const v = JSON.parse(JSON.stringify(values));
        hdRef = hdComputeFrom(v);
        hdRefReady = true; hdRefSource = source;
        if (source === 'Excel') GM_setValue(HD_CB_CACHE_KEY, JSON.stringify({ v: v, s: hdHash('hd-cb-v1|' + hdCanon(v)) }));
    }
    // called with the parsed workbook; never throws (a bad sheet must not break the webhook load)
    function hdLoadCfgB(workbook) {
        try {
            if (!workbook.Sheets[HD_CB_SHEET]) { hdCfgProblem(['no existe la hoja de referencia "' + HD_CB_SHEET + '"']); return false; }
            const res = hdParseCfgRows(XLSX.utils.sheet_to_json(workbook.Sheets[HD_CB_SHEET], { header: 1, defval: '' }));
            if (res.errors) { hdCfgProblem(res.errors); return false; }
            hdCfgErrKey = '';
            hdSetRef(res.values, 'Excel');
            setTimeout(function () { hdIntegrityCheck('excel'); }, 0);   // check right away, do not wait for the 60 s timer
            return true;
        } catch (e) {
            hdCfgProblem(['error leyendo la hoja de referencia: ' + (e && e.message ? e.message : e)]);
            return false;
        }
    }
    function hdLoadRefCache() {
        if (hdRefReady) return true;
        try {
            const c = JSON.parse(GM_getValue(HD_CB_CACHE_KEY, '') || 'null');
            if (!c || !c.v) return false;
            if (c.s !== hdHash('hd-cb-v1|' + hdCanon(c.v))) {
                GM_setValue(HD_CB_CACHE_KEY, '');
                hdSendAdminAlert('cache', '\u{26D4} **Heimdall Compliance Alert: copia local de la referencia alterada**',
                    'La copia de la referencia guardada en Tampermonkey fue modificada a mano. Se descartó; el bot espera el Excel.');
                return false;
            }
            hdSetRef(c.v, 'copia local');
            return true;
        } catch (e) { return false; }
    }
    function hdCfgProblem(errors) {
        const key = errors.join('|');
        uiWarn('\u{26A0}\u{FE0F} Webhook config error (HD-2). Contact your POC.', 'hd-cfg-err');
        if (hdCfgErrKey === key) return;
        hdCfgErrKey = key;
        hdSendAdminAlert('sheet|' + key, '\u{26A0}\u{FE0F} **Heimdall: hoja de referencia del Excel con errores**',
            errors.map(function (e) { return '- ' + e; }).join('\n') + '\n\n' + (hdRefReady ? 'El bot sigue con la referencia anterior (' + hdRefSource + ').' : 'El bot no puede iniciar hasta que se corrija.'));
    }
    function hdShowBanner(mode) {
        if (!mode) { if (hdIntegrityBar) { hdIntegrityBar.remove(); hdIntegrityBar = null; } hdBarMode = ''; return; }
        if (hdIntegrityBar && hdBarMode === mode && document.body.contains(hdIntegrityBar)) return;
        if (hdIntegrityBar) hdIntegrityBar.remove();
        hdBarMode = mode;
        hdIntegrityBar = document.createElement('div');
        const red = mode === 'compliance';
        hdIntegrityBar.style.cssText = 'position: fixed; top: 0; left: 0; right: 0; z-index: 2147483647; color: #fff; font: bold 15px Arial, sans-serif; ' +
            'padding: 12px 16px; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,0.4); ' + (red ? 'background: #c62828; border-bottom: 3px solid #7f0000;' : 'background: #e67e22; border-bottom: 3px solid #a04000;');
        hdIntegrityBar.innerHTML = red
            ? '\u{26D4} COMPLIANCE ALERT: This script was modified without authorization. Please update it from the official source and avoid editing it.' +
              '<div style="font-size: 12px; font-weight: normal; margin-top: 4px;">Heimdall is blocked and cannot be started. The administrator has been notified.</div>'
            : '\u{23F3} Loading the Heimdall webhooks...' +
              '<div style="font-size: 12px; font-weight: normal; margin-top: 4px;">If this takes more than a minute, open the Heimdall Webhook Config Excel in SharePoint once. The bot can start once the webhooks are loaded.</div>';
        document.body.appendChild(hdIntegrityBar);
    }
    // the alert is sent the moment the problem is detected.
    // - uses the webhook saved from the last Excel load if the Excel is not loaded yet
    // - the alert is kept in Tampermonkey storage until the webhook confirms it (retry every 15 s, and on the next CAMP load)
    // - if the tab is closed while it is still pending, a last attempt goes out with sendBeacon
    var HD_ALERT_PENDING_KEY = 'hd_alert_pending_v1';
    var _hdAlertSending = false, _hdAlertRetryT = null;
    function hdAlertUrl() {
        return LOG_WEBHOOK_URL || MOVEMENTS_WEBHOOK || GM_getValue('cached_LOG_WEBHOOK_URL', '') || GM_getValue('cached_MOVEMENTS_WEBHOOK', '');
    }
    function hdPendingAlert() {
        try { const p = JSON.parse(GM_getValue(HD_ALERT_PENDING_KEY, '') || 'null'); return p && p.content ? p : null; } catch (e) { return null; }
    }
    // operator login in admin alerts (waits up to 2 min for the login; fallback = last login in this browser)
    var HD_OP_WAIT_MS = 2 * 60 * 1000;
    function hdOperatorLabel() {
        if (BOT_OPERATOR) return BOT_OPERATOR;
        const last = String(GM_getValue('hd_last_operator', '') || '');
        return last ? '(sin login; último login en este navegador: ' + last + ')' : '(sin login)';
    }
    function hdAlertText(p) { return String(p.content).split('{{HD_OP}}').join(hdOperatorLabel()); }
    function hdFlushAlert() {
        const p = hdPendingAlert();
        if (!p || _hdAlertSending) return;
        if (!BOT_OPERATOR && p.content.indexOf('{{HD_OP}}') >= 0 && Date.now() - (p.ts || 0) < HD_OP_WAIT_MS) { hdRetryAlertSoon(); return; }   // wait for the login
        const url = hdAlertUrl();
        if (!url) { hdRetryAlertSoon(); return; }
        _hdAlertSending = true;
        gmRequest({
            method: 'POST', url: url,
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify({ Content: hdAlertText(p) }),
            timeout: 15000,
            onload: function (r) {
                _hdAlertSending = false;
                if (r.status < 300) {
                    GM_setValue('hd_integrity_alert_v1', JSON.stringify({ key: p.key, ts: Date.now() }));
                    const now = hdPendingAlert();
                    if (now && now.key === p.key) GM_setValue(HD_ALERT_PENDING_KEY, '');
                } else hdRetryAlertSoon();
            },
            onerror: function () { _hdAlertSending = false; hdRetryAlertSoon(); },
            ontimeout: function () { _hdAlertSending = false; hdRetryAlertSoon(); }
        });
    }
    function hdRetryAlertSoon() {
        if (_hdAlertRetryT) return;
        _hdAlertRetryT = setTimeout(function () { _hdAlertRetryT = null; hdFlushAlert(); }, 15000);
    }
    function hdBeaconAlert() {
        const p = hdPendingAlert(), url = hdAlertUrl();
        if (!p || !url || !navigator.sendBeacon) return;
        try { hdBeacon(url, hdAlertText(p)); } catch (e) { /* best effort */ }
    }
    window.addEventListener('pagehide', hdBeaconAlert);
    window.addEventListener('beforeunload', hdBeaconAlert);
    function hdSendAdminAlert(key, title, body) {
        if (hdIntegrityAlertedKey === key) { hdFlushAlert(); return; }
        try {
            const last = JSON.parse(GM_getValue('hd_integrity_alert_v1', '{}') || '{}');
            if (last.key === key && Date.now() - (last.ts || 0) < 30 * 60 * 1000) { hdIntegrityAlertedKey = key; return; }   // same alert already delivered < 30 min ago
        } catch (e) { /* bad value: send */ }
        const pend = hdPendingAlert();
        hdIntegrityAlertedKey = key;
        if (!(pend && pend.key === key)) {
            let bot = 'Heimdall', ver = '';
            try { bot = GM_info.script.name; ver = GM_info.script.version; } catch (e) { /* GM_info not available */ }
            const content = '/md\n' + title + '\n\n**Bot:** ' + bot + (ver ? ' v' + ver : '') + '\n**Operador:** {{HD_OP}}' +
                '\n**Hora:** ' + new Date().toLocaleString() + '\n\n' + body;
            GM_setValue(HD_ALERT_PENDING_KEY, JSON.stringify({ key: key, content: content, ts: Date.now() }));
        }
        hdFlushAlert();
    }
    function hdBlock(msg) {
        if (isMonitoring) {
            isMonitoring = false;
            if (monitoringTimeout) { clearWorkerTimeout(monitoringTimeout); monitoringTimeout = null; }
            addStatusMessage('\u{1F6D1} Monitoring stopped: ' + msg);
        }
        startBtn.disabled = true;
        pauseBtn.disabled = true;
    }
    // "script value -> reference value" for each altered entry (admin alert only)
    function hdDiffLines(cur, ref) {
        const out = [];
        Object.keys(Object.assign({}, cur.values, ref.values)).forEach(function (k) {
            if (cur.parts[k] === ref.parts[k]) return;
            const a = cur.values[k], b = ref.values[k];
            if (a && b && typeof a === 'object' && typeof b === 'object') {
                Object.keys(Object.assign({}, a, b)).forEach(function (s) {
                    if (a[s] !== b[s]) out.push('- **' + k + ' / ' + s + '**: script `' + a[s] + '` vs Excel `' + b[s] + '`');
                });
            } else out.push('- **' + k + '**: script `' + JSON.stringify(a) + '` vs Excel `' + JSON.stringify(b) + '`');
        });
        return out.length ? out.join('\n') : '- (sin detalle)';
    }
    // true = hardcoded values match the reference: the bot may start
    function hdIntegrityCheck(trigger) {
        if (!hdRefReady) {
            hdShowBanner('waiting');
            hdBlock('webhooks not loaded');
            if (trigger !== 'periodic') uiWarn('\u{23F3} Loading webhooks... the bot can start once they are loaded', 'hd-wait');
            return false;
        }
        let cur = null;
        try { cur = hdIntegrityCompute(); } catch (e) { cur = null; }
        if (cur && cur.total === hdRef.total) {
            if (hdIntegrityBlocked || hdBarMode) {
                hdIntegrityBlocked = false;
                hdShowBanner('');
                if (!isMonitoring) startBtn.disabled = false;
                addStatusMessage('\u{2705} Webhooks loaded: Heimdall ready');
            }
            return true;
        }
        if (!hdIntegrityBlocked) {
            hdIntegrityBlocked = true;
            addStatusMessage('\u{26D4} COMPLIANCE: unauthorized modification detected, monitoring blocked');
        }
        hdBlock('compliance check');
        hdShowBanner('compliance');
        if (!BOT_OPERATOR) setTimeout(hdAskOperator, 0);   // login before the alert goes out
        hdSendAdminAlert('edit|' + (cur ? cur.total : 'x') + '|' + hdRef.total, '\u{26D4} **Heimdall Compliance Alert: código del bot adulterado sin autorización**',
            'Los umbrales del script no coinciden con la referencia (' + hdRefSource + ').\n\n**Valores alterados:**\n' + (cur ? hdDiffLines(cur, hdRef) : '- (no se pudo calcular)') +
            '\n\nEl bot quedó bloqueado (no puede iniciar).');
        return false;
    }

    // allowed operators = Team Member column of TEAM WEBHOOKS in the webhook Excel
    function hdOperatorAllowed(login) {
        login = String(login || '').trim().toLowerCase();
        return !!login && TEAM_MEMBERS.indexOf(login) >= 0;
    }
    function hdNotListedMsg(login) {
        return 'The login "' + login + '" is not in the Heimdall Bot database. Please verify that it is spelled correctly or contact your POC.';
    }
    // HD-ASK-OPERATOR-BEGIN
    var _hdAsking = false;
    function hdBotLabel() { try { return GM_info.script.name + ' v' + GM_info.script.version; } catch (e) { return 'Heimdall'; } }
    function hdAskOperator() {
        if (_hdAsking || hdOperatorAllowed(BOT_OPERATOR)) return;
        if (!TEAM_MEMBERS.length) { try { TEAM_MEMBERS = JSON.parse(GM_getValue('cached_TEAM_MEMBERS', '[]')) || []; } catch (e) { TEAM_MEMBERS = []; } }
        if (!TEAM_MEMBERS.length) { uiWarn('\u{23F3} Waiting for the Heimdall Excel to verify the operator login...', 'hd-op-wait'); return; }
        _hdAsking = true;
        try {
            while (true) {
                const v = (prompt(hdBotLabel() + ': enter your login to start the bot:') || '').trim().toLowerCase();
                if (!v) { alert('You must enter your login to use the bot.'); continue; }
                if (!hdOperatorAllowed(v)) { alert('\u{26D4} ' + hdNotListedMsg(v)); continue; }
                BOT_OPERATOR = v;
                GM_setValue('hd_last_operator', v);
                hdFlushAlert();   // a pending admin alert goes out now, with the login
                addStatusMessage('\u{1F464} Operator: ' + v);
                break;
            }
        } finally { _hdAsking = false; }
    }
    // HD-ASK-OPERATOR-END
    function hdIntegrityInit() {
        hdDeepFreeze(AUX_THRESHOLDS); hdDeepFreeze(OPERATION_HOURS);
        hdFlushAlert();   // an alert left pending by a closed tab goes out now
        hdLoadRefCache();
        hdIntegrityCheck('load');
        setInterval(function () { hdIntegrityCheck('periodic'); if (!BOT_OPERATOR && webhooksLoaded) hdAskOperator(); }, 60 * 1000);
    }

    // ╔══════════════════════════════════════════════════════════════╗
    // ║           SESSION VARIABLES                                  ║
    // ╚══════════════════════════════════════════════════════════════╝

    let isMonitoring = false;
    let cycleCount = 0;
    let monitoringTimeout = null;
    let disconnectionLog = [];


    // ===== On Contact reminder every 5 min per agent (was: alternating cycles) =====
    const ON_CONTACT_REPEAT_MS = LONG_ALERT_REPEAT_SECONDS * 1000;
    let onContactLastAlert = {};   // agent -> ms of last On Contact alert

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

    // after each state change, re-read the row to confirm it. If CAMP does not
    // refresh the row while paused and the panel shows many 'UNCONFIRMED' while CAMP shows the agent moved, set this to 'off'.
    //   'warn'   = default: move still counted, but a warning is shown if the row does not confirm it
    //   'strict' = an unconfirmed move is NOT counted (no team alert, no movement log)
    //   'off'    = no verification (old behavior)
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
    // used by the watchdog. Pending delays of the dead worker are dropped,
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
    function sendLogToWebhook() {
        if (sessionLogSent) return;
        if (disconnectionLog.length === 0 && sessionCounters.totalDisconnected === 0 && sessionCounters.totalManagerAlerts === 0) return;

        const summary = `/md\n**CAMP Monitor - Event Log Report**\nSession: ${new Date().toLocaleString()}\n\n` +
            `**RESUMEN DE SESION**\n\n` +
            `| Metric | Count |\n|--------|-------|\n` +
            `| Total Disconnected (Offline) | ${sessionCounters.totalDisconnected} |\n` +
            `| Total Moved to Available | ${sessionCounters.totalMovedToAvailable} |\n` +
            `| Total Failed Attempts | ${sessionCounters.totalFailed} |\n` +
            `| Unconfirmed Moves (verify) | ${sessionCounters.totalUnconfirmed || 0} |\n` +
            `| Manager Alerts Sent | ${sessionCounters.totalManagerAlerts} |\n` +
            `| Team Alerts Sent | ${sessionCounters.totalTeamAlerts} |\n`;

        let detail = '';
        if (disconnectionLog.length > 0) {
            const rows = disconnectionLog.map(e => `| ${e.time} | ${e.agent} | ${e.team} | ${e.state} | ${e.duration} | ${e.action} |`).join('\n');
detail = `
**DETALLE DE EVENTOS**

| Time | Agent | Team | State | Duration | Action |
|------|-------|------|-------|----------|--------|
${rows}`;
        } else {
            detail = '\nNo individual events logged.';
        }

        const content = { Content: `${summary}${detail}` };
        sessionLogSent = true;

        if (typeof GM_xmlhttpRequest !== 'undefined') {
            gmRequest({
                method: 'POST', url: LOG_WEBHOOK_URL,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(content),
                onload: (r) => { debugLog('Log Webhook:', r.status); if (r.status >= 300) { sessionLogSent = false; reportBg('❌ Session log HTTP ' + r.status); } },
                onerror: (e) => { sessionLogSent = false; reportBg('❌ Session log not sent (network/timeout)', e); }
            });
        } else {
            hdBeacon(LOG_WEBHOOK_URL, content.Content);
        }
    }

    window.addEventListener('beforeunload', () => { sendLogToWebhook(); });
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
        let idx = { agent: -1, team: -1, state: -1, duration: -1, profile: -1, outageTime: -1, breakTime: -1, break2Time: -1, break3Time: -1, lunchTime: -1, personalTime: -1, missedContacts: -1, emailActive: -1, emailDuration: -1, emailState: -1 };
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
            else if (t === 'Email-Active Contacts') idx.emailActive = i;
            else if (t === 'Email-Contact Duration') idx.emailDuration = i;
            else if (t === 'Email-Contact State') idx.emailState = i;     // Unlock Email Stuck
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
                // a click is not proof. Re-read the row and confirm the new state.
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


    // ===== CYCLE WRAPPER + WATCHDOG =====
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
        if (!hdIntegrityCheck('cycle')) return;   // compliance block
        const myGen = ++cycleGen;
        cycleInProgress = true;
        lastActivityAt = Date.now();

        // LOW #10: refresh the Excel config every WEBHOOK_CACHE_DURATION (non-blocking).
        if (Date.now() - lastWebhookAttempt > WEBHOOK_CACHE_DURATION) {
            lastWebhookAttempt = Date.now();
            refreshWebhooks().then(function(ok) {
                if (ok) addStatusMessage('🔄 Webhook config refreshed (' + webhookSource + ')');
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

           // ===== KILL SWITCH: revisar desde el ciclo 5 en adelante =====
        cycleCount++;
        if (cycleCount < 5) {
            // Primeros 4 ciclos: escribir ON para "reclamar" el estado, sin revisar kill switch
            writeHeartbeat('ON');
        } else {
            // Ciclo 5+: revisar el Status remoto
            var remoteStatus = await new Promise(function(resolve) {
                checkRemoteStatus(function(status) { resolve(status); });
            });
            if (myGen !== cycleGen) return; // replaced by watchdog while waiting
            if (remoteStatus === 'OFF') {
                addStatusMessage('🛑 Bot pausado remotamente desde el dashboard.');
                isMonitoring = false;
                if (monitoringTimeout) { clearWorkerTimeout(monitoringTimeout); monitoringTimeout = null; }
                startBtn.disabled = false;
                pauseBtn.disabled = true;
                return;
            }
            // Sigue activo → actualizar LastSeen
            writeHeartbeat('ON');
        }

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
        // quick fix first. Click CAMP's "Submit" and wait for "Next Refresh in: N seconds".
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

            const operatorOM = TM_TO_OM[BOT_OPERATOR.trim().toLowerCase()];
            const refreshUrl = operatorOM ? MANAGERS_WEBHOOKS[operatorOM] : LOG_WEBHOOK_URL;

            gmRequest({
                method: 'POST',
                url: refreshUrl,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({
                    Content: `/md\n\u26A0\uFE0F **Problema de Conexión CAMP Detectado** (Bot: ${BOT_OPERATOR})\n\n${buildMentions([])}\nCAMP está mostrando **"Refresh Stopped"** — la tabla de métricas NO se está actualizando. El bot intentó **Submit** y no se recuperó.\n\nPor favor revisen la sesión de CAMP y refresquen si es necesario.\n\nHora: ${new Date().toLocaleTimeString()}`
                }),
                onload: (r) => { addStatusMessage(r.status < 300 ? `\uD83D\uDCE4 Refresh Stopped alert sent [${operatorOM || 'fallback'}]` : '\u274C Alert HTTP ' + r.status); },
                onerror: () => { addStatusMessage('\u274C Refresh Stopped alert failed'); }
            });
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

        // Unlock Email Stuck: warnings + requests to the Unlock Worker tab (this tab never leaves Metrics)
        try { unlockStuckEmails(); } catch (error) { addStatusMessage('\u274C Unlock error: ' + (error && error.message ? error.message : error)); }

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

    // ===== UNLOCK EMAIL STUCK =====
    // Heimdall only DETECTS stuck emails: it warns the CSA + TM, and when the email is still stuck UNLOCK_WAIT_MS later it sends
    // the CSA to the "Heimdall Unlock Worker" tab (https://prod-fra.camp.wwcs.amazon.dev/unlock-email-contacts), which does the release
    // one CSA at a time and answers with the result. This tab never leaves Metrics. Every notification is sent from here.
    // Rule: Email-Active Contacts >= 1, Email-Contact Duration > 20 min, State != On Contact, Email-Contact State ENDED or PAUSED.
    const UNLOCK_MIN_DURATION_SEC = 1200;            // > 20 min
    const UNLOCK_WAIT_MS = 10 * 60 * 1000;           // warning first; release only if still stuck 10 min later
    const UNLOCK_RETRY_MS = 15 * 60 * 1000;          // same login is not sent again for 15 min (CAMP can lag after a release)
    const UNLOCK_WORKER_URL = location.origin + '/unlock-email-contacts';   // Worker on the same CAMP site (prod-fra or prod-iad)
    let unlockQueue = [];          // CSAs due for release, filled by processTableData each cycle
    let unlockLastTry = {};        // login -> ms of the last request sent to the Worker
    let unlockColsWarned = false;
    let unlockWarned = {};         // login -> {ts, team}: CSA already warned, waiting UNLOCK_WAIT_MS
    let unlockWarnQueue = [];      // warnings to send at the end of this cycle
    let unlockMatchNow = {};       // logins that match the rule in this cycle (CSAs that recovered are forgotten)
    let unlockSeenRows = 0;        // rows with the columns read in this cycle (0 = table not read: do not forget anybody)
    let unlockNoWorkerLast = {};   // login -> ms of the last "Worker not connected" notice

    function unlockRuleMatch(active, durationSec, state, emailState) {
        return (active >= 1) && (durationSec > UNLOCK_MIN_DURATION_SEC) &&
            String(state || '').trim().toLowerCase() !== 'on contact' &&
            ['ENDED', 'PAUSED'].indexOf(String(emailState || '').trim().toUpperCase()) !== -1;
    }
    function unlockCollect(cells, idx, agentName, team, state) {
        if (!unlockEnabled) return;   // Unlock Email button OFF
        if (idx.emailActive === -1 || idx.emailDuration === -1 || idx.emailState === -1) return;
        if (cells.length <= Math.max(idx.emailActive, idx.emailDuration, idx.emailState)) return;
        const active = parseInt(cells[idx.emailActive].textContent.trim(), 10) || 0;
        const durText = cells[idx.emailDuration].textContent.trim() || '00:00:00';
        const emState = cells[idx.emailState].textContent.trim();
        unlockSeenRows++;
        if (!unlockRuleMatch(active, parseTimeToSeconds(durText), state, emState)) return;
        const login = String(agentName || '').replace(/@amazon.*$/i, '').trim().toLowerCase();
        if (!login || unlockQueue.some(function (q) { return q.login === login; })) return;
        unlockMatchNow[login] = true;
        if (Date.now() - (unlockLastTry[login] || 0) < UNLOCK_RETRY_MS) { debugLog('Unlock: ' + login + ' sent recently, skipped'); return; }
        const warned = unlockWarned[login];
        if (!warned) {   // first detection: warn the CSA + TM, release only if still stuck UNLOCK_WAIT_MS later
            unlockWarned[login] = { ts: Date.now(), team: team };
            unlockWarnQueue.push({ login: login, team: team, state: state, duration: durText });
            debugLog('Unlock: ' + login + ' warned, release in ' + Math.round(UNLOCK_WAIT_MS / 60000) + ' min if still stuck');
            return;
        }
        if (Date.now() - warned.ts < UNLOCK_WAIT_MS) { debugLog('Unlock: ' + login + ' waiting (' + Math.round((Date.now() - warned.ts) / 1000) + 's of ' + Math.round(UNLOCK_WAIT_MS / 1000) + 's)'); return; }
        unlockQueue.push({ login: login, team: team, state: state, duration: durText, active: active });
        debugLog('Unlock due: ' + login + ' | Active ' + active + ' | ' + durText + ' | ' + state + ' | Email-Contact State ' + emState);
    }

    // ----- link with the Unlock Worker tab (BroadcastChannel: same CAMP site, nothing leaves the browser) -----
    const UW_CHANNEL = 'heimdall-unlock-worker';
    const UW_ALIVE_MS = 45000;                     // connected = "alive" received in the last 45 s
    const UW_RESULT_TIMEOUT_MS = 15 * 60 * 1000;   // no answer in 15 min -> given up, sent again on a later cycle
    const uwMyId = 'hd-' + Math.random().toString(36).slice(2, 10);
    let uwChan = null, uwWorker = '', uwLastAlive = 0, uwPending = {}, uwWasAlive = false;
    const uwLabel = document.createElement('span');
    uwLabel.style.cssText = 'padding: 8px 6px; font-weight: bold; font-size: 11px; align-self: center;';
    function uwAlive() { return !!uwWorker && Date.now() - uwLastAlive < UW_ALIVE_MS; }
    function uwSetLabel() {
        const a = uwAlive();
        uwLabel.textContent = a ? '\u{1F517} Unlock Worker: connected' : '\u26AA Unlock Worker: not connected';
        uwLabel.style.color = a ? '#28a745' : '#ffc107';
    }
    function uwBotName() { try { return GM_info.script.name; } catch (e) { return 'Heimdall'; } }
    function uwOnMessage(m) {
        if (m.type === 'alive') {
            if (!uwAlive() || uwWorker === m.worker) { uwWorker = m.worker; uwLastAlive = Date.now(); }
        } else if (m.type === 'bye' && m.worker === uwWorker) {
            uwLastAlive = 0;
        } else if (m.type === 'result' && m.to === uwMyId && uwPending[m.id]) {
            const item = uwPending[m.id].item;
            delete uwPending[m.id];
            if (m.n > 0) {
                delete unlockWarned[item.login];
                addStatusMessage('\u2705 Unlock Worker: ' + item.login + ' - ' + m.n + ' email(s) released');
                try { sendMovementLog(item.login, item.manual ? item.state : 'Email Stuck', 'Release', item.manual ? 'Manual Release Email' : 'Unlocked Email Stuck', item.team || 'N/A', item.duration); } catch (e) { /* log only */ }
                const rel = [{ login: item.login, team: item.team, state: item.state, duration: item.duration, n: m.n, manual: !!item.manual }];
                if (item.manual && !item.team) { addStatusMessage('\u2139\uFE0F Release Email: ' + item.login + ' has no team in the table, team alert not sent (OM alert only)'); try { unlockSendOMAlerts(rel); } catch (e) { addStatusMessage('\u274C Unlock OM alert error: ' + (e && e.message ? e.message : e)); } }
                else try { unlockSendAlerts(rel); } catch (e) { addStatusMessage('\u274C Unlock alert error: ' + (e && e.message ? e.message : e)); }
            } else if (m.n === 0) {
                addStatusMessage('\u2139\uFE0F Unlock Worker: ' + item.login + ' has no locked email contacts' + (m.note ? ' (' + m.note + ')' : ''));
            } else {
                addStatusMessage('\u274C Unlock Worker: release failed for ' + item.login + (m.note ? ' (' + m.note + ')' : '') + (item.manual ? '. Try again from the panel' : '. Sent again in ' + Math.round(UNLOCK_RETRY_MS / 60000) + ' min if still stuck'));
            }
        }
    }
    function uwSend(items) {
        const sent = [];
        items.forEach(function (item) {
            if (Object.keys(uwPending).some(function (id) { return uwPending[id].item.login === item.login; })) return;   // already waiting for this login
            const id = uwMyId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
            unlockLastTry[item.login] = Date.now();
            uwPending[id] = { item: item, ts: Date.now() };
            uwChan.postMessage({ type: 'request', id: id, from: uwMyId, to: uwWorker, bot: uwBotName(), login: item.login });
            sent.push(item.login);
        });
        if (sent.length) addStatusMessage('\u{1F517} Unlock Email: sent to the Unlock Worker (one at a time): ' + sent.join(', '));
    }
    // Manual "Release Email" from the panel: one login straight to the Worker (no rule, no 10-min wait, works with Unlock Email ON or OFF)
    function unlockManualRelease(raw) {
        const login = String(raw || '').replace(/@amazon.*$/i, '').trim().toLowerCase();
        if (!/^[a-z][a-z0-9]{1,29}$/.test(login)) { addStatusMessage('\u274C Release Email: invalid login "' + raw + '"'); return false; }
        if (!uwChan || !uwAlive()) { addStatusMessage('\u274C Release Email: the Unlock Worker is not connected. Open ' + UNLOCK_WORKER_URL + ' and turn the Worker ON'); return false; }
        if (Object.keys(uwPending).some(function (id) { return uwPending[id].item.login === login; })) { addStatusMessage('\u2139\uFE0F Release Email: ' + login + ' is already in line at the Worker'); return false; }
        const item = { login: login, team: '', state: 'N/A', duration: 'N/A', manual: true };
        try {   // team / state / duration from the Metrics table, for the alert and the movement log
            const table = findRelevantTable();
            if (table) {
                const idx = findColumnIndexes(table);
                table.querySelectorAll('tbody tr').forEach(function (row) {
                    const c = row.querySelectorAll('td');
                    if (idx.agent === -1 || c.length <= idx.agent) return;
                    if (c[idx.agent].textContent.replace(/@amazon.*$/i, '').trim().toLowerCase() !== login) return;
                    if (idx.team !== -1 && c[idx.team]) item.team = c[idx.team].textContent.trim();
                    if (idx.state !== -1 && c[idx.state]) item.state = c[idx.state].textContent.trim();
                    if (idx.emailDuration !== -1 && c[idx.emailDuration]) item.duration = c[idx.emailDuration].textContent.trim();
                });
            }
        } catch (e) { /* table not readable: release is still sent */ }
        if (!item.team) addStatusMessage('\u26A0\uFE0F Release Email: ' + login + ' not found in the table; release sent anyway');
        addStatusMessage('\u{1F513} Release Email (manual): ' + login);
        uwSend([item]);
        return true;
    }
    function uwTick() {
        const a = uwAlive();
        if (a !== uwWasAlive) {
            uwWasAlive = a;
            addStatusMessage(a ? '\u{1F517} Unlock Worker connected: stuck emails are released in the Worker tab'
                               : '\u26AA Unlock Worker not connected: stuck emails will NOT be released (open ' + UNLOCK_WORKER_URL + ')');
        }
        uwSetLabel();
        Object.keys(uwPending).forEach(function (id) {
            if (Date.now() - uwPending[id].ts > UW_RESULT_TIMEOUT_MS) {
                addStatusMessage('\u26A0\uFE0F Unlock Worker: no answer for ' + uwPending[id].item.login + ', sent again later if still stuck');
                delete uwPending[id];
            }
        });
    }
    (function uwInit() {
        uwSetLabel();
        if (typeof BroadcastChannel === 'undefined') { uwLabel.textContent = '\u26AA Unlock Worker: not supported by this browser'; return; }
        try {
            uwChan = new BroadcastChannel(UW_CHANNEL);
            uwChan.onmessage = function (ev) { try { uwOnMessage(ev.data || {}); } catch (e) { reportBg('\u274C Unlock Worker message error: ' + (e && e.message ? e.message : e), e); } };
            uwChan.postMessage({ type: 'ping', from: uwMyId });
        } catch (e) { uwChan = null; return; }
        setInterval(function () { try { uwTick(); } catch (e) { /* label only */ } }, 10000);
    })();

    // Runs every cycle after processTableData: warnings, forget recovered CSAs, send due CSAs to the Worker. Never navigates.
    function unlockStuckEmails() {
        if (!unlockEnabled) { unlockQueue = []; unlockWarnQueue = []; unlockWarned = {}; return; }   // Unlock Email button OFF
        unlockFlushWarnings();
        if (unlockSeenRows > 0) {   // CSAs that are no longer stuck: forget them (a new episode warns again)
            Object.keys(unlockWarned).forEach(function (l) { if (!unlockMatchNow[l]) { debugLog('Unlock: ' + l + ' is no longer stuck, warning cleared'); delete unlockWarned[l]; } });
        }
        if (!unlockQueue.length) return;
        const items = unlockQueue;
        unlockQueue = [];
        if (uwChan && uwAlive()) { uwSend(items); return; }
        // Worker tab not connected: no release. Panel warning + one notice per CSA every 15 min.
        uiWarn('\u26A0\uFE0F Unlock Email: ' + items.length + ' CSA(s) need a release but the Unlock Worker is not connected. Open ' + UNLOCK_WORKER_URL + ' in another tab and turn the Worker ON.', 'unlock-noworker');
        const due = items.filter(function (i) { return Date.now() - (unlockNoWorkerLast[i.login] || 0) >= UNLOCK_RETRY_MS; });
        due.forEach(function (i) { unlockNoWorkerLast[i.login] = Date.now(); });
        if (due.length) { try { unlockSendNoWorker(due); } catch (e) { addStatusMessage('\u274C Unlock notice error: ' + (e && e.message ? e.message : e)); } }
    }
    function unlockFlushWarnings() {
        if (!unlockWarnQueue.length) return;
        const list = unlockWarnQueue; unlockWarnQueue = [];
        try { unlockSendWarnings(list); } catch (e) { addStatusMessage('\u274C Unlock warning error: ' + (e && e.message ? e.message : e)); }
    }

    // ----- Unlock Email notifications (team webhook of the TM) -----
    function unlockPostTeam(team, body, label, channel) {
        const url = TEAM_WEBHOOKS[team] || TEAM_WEBHOOKS[normalizeTeamName(team)];
        if (!url) { uiWarn('\u26A0\uFE0F Unlock Email: no webhook for team "' + team + '": ' + label + ' NOT sent'); return; }
        const data = channel ? (hdIsSlack(url) ? JSON.stringify({ text: '<!channel> ' + hdChimeToSlack(body) }) : JSON.stringify({ Content: '/md\n@All\n' + body }))
                             : JSON.stringify({ Content: '/md\n' + body });
        gmRequest({
            method: 'POST', url: url, headers: { 'Content-Type': 'application/json' }, data: data,
            onload: function (r) { addStatusMessage(r.status >= 200 && r.status < 300 ? '\u{1F4E4} Unlock Email ' + label + ' sent [' + team + ']' : '\u274C Unlock Email ' + label + ' [' + team + '] HTTP ' + r.status); },
            onerror: function () { addStatusMessage('\u274C Unlock Email ' + label + ' [' + team + '] network error'); }
        });
    }
    function unlockByTeam(list, fn) {
        const byTeam = {};
        list.forEach(function (a) { const t = String(a.team || '').toLowerCase().trim(); (byTeam[t] = byTeam[t] || []).push(a); });
        Object.keys(byTeam).forEach(function (t) { fn(t, byTeam[t]); });
    }
    // first detection: warn the CSA and the TM
    function unlockSendWarnings(list) {
        const time = new Date().toLocaleTimeString();
        unlockByTeam(list, function (team, items) {
            const rows = items.map(function (a) { return '| ' + a.login + ' | ' + a.state + ' | ' + a.duration + ' |'; }).join('\n');
            unlockPostTeam(team, '**\u26A0\uFE0F Email atascado** - ' + time + ' (Bot: ' + BOT_OPERATOR + ')\n\n' + items.map(function (a) { return '@' + a.login; }).join(' ') + '\n' + buildMentions([team]) +
                '\nTu email aparece atascado (Email-Contact State = ENDED o PAUSED), pero sigue contando como activo. Por favor ciérralo. Si en **10 minutos** sigue igual, el bot hará el **Unlock Email** para liberarlo.\n\n| Agent | State | Email-Contact Duration |\n|-------|-------|------------------------|\n' + rows, 'warning', false);
        });
    }
    // release done by the Worker -> @channel
    function unlockSendAlerts(list) {
        const time = new Date().toLocaleTimeString();
        unlockByTeam(list, function (team, items) {
            const rows = items.map(function (a) { return '| ' + a.login + ' | ' + a.state + ' | ' + a.n + ' | ' + a.duration + ' |'; }).join('\n');
            unlockPostTeam(team, '**\u{1F513} Unlock Email: release exitoso** - ' + time + ' (Bot: ' + BOT_OPERATOR + ')\n\n' + items.map(function (a) { return '@' + a.login; }).join(' ') + '\n' + buildMentions([team]) +
                '\nYa se liberó el email atascado (Email-Contact State = ENDED o PAUSED) de los CSAs mencionados. Ya pueden recibir emails con normalidad:\n\n| Agent | State | Emails liberados | Email-Contact Duration |\n|-------|-------|------------------|------------------------|\n' + rows +
                '\n\n\u2705 El release lo hizo el Unlock Worker (otra pestaña de CAMP); el monitoreo no se interrumpió.', 'release alert', true);
        });
        unlockSendOMAlerts(list);
    }
    // same release, to the OM of each team (fallback MOVEMENTS_WEBHOOK when the team has no OM); manual release without team -> OM of the operator
    function unlockSendOMAlerts(list) {
        const time = new Date().toLocaleTimeString();
        const byOM = {}, noOM = [];
        list.forEach(function (a) {
            const om = a.team ? (TM_TO_OM[String(a.team).trim().toLowerCase()] || TM_TO_OM[normalizeTeamName(a.team)]) : TM_TO_OM[BOT_OPERATOR.trim().toLowerCase()];
            if (om) (byOM[om] = byOM[om] || []).push(a); else noOM.push(a);
        });
        const table = function (items) {
            return '| Agent | Team | State | Emails liberados | Email-Contact Duration | Tipo |\n|-------|------|-------|------------------|------------------------|------|\n' +
                items.map(function (a) { return '| ' + a.login + ' | ' + (a.team || 'N/A') + ' | ' + a.state + ' | ' + a.n + ' | ' + a.duration + ' | ' + (a.manual ? 'Manual' : 'Automático') + ' |'; }).join('\n');
        };
        const post = function (url, body, label) {
            gmRequest({
                method: 'POST', url: url, headers: { 'Content-Type': 'application/json' }, data: JSON.stringify({ Content: '/md\n' + body }),
                onload: function (r) { addStatusMessage(r.status >= 200 && r.status < 300 ? '\u{1F4E4} Unlock Email OM alert sent [' + label + ']' : '\u274C Unlock Email OM alert [' + label + '] HTTP ' + r.status); },
                onerror: function () { addStatusMessage('\u274C Unlock Email OM alert [' + label + '] network error'); }
            });
        };
        Object.keys(byOM).forEach(function (om) {
            const url = MANAGERS_WEBHOOKS[om];
            if (!url) { uiWarn('\u26A0\uFE0F No manager webhook for OM "' + om + '": Unlock Email OM alert NOT sent'); return; }
            const items = byOM[om];
            post(url, '**\u{1F513} Unlock Email: release realizado** - ' + time + ' (Bot: ' + BOT_OPERATOR + ')\n\n' + buildMentions(items.map(function (a) { return a.team; }).filter(Boolean)) +
                '\nSe liberó el email atascado de los siguientes CSAs (Email-Contact State = ENDED o PAUSED, o release manual desde el panel):\n\n' + table(items), om);
        });
        if (noOM.length) {
            if (!MOVEMENTS_WEBHOOK) { uiWarn('\u26A0\uFE0F MOVEMENTS_WEBHOOK empty: Unlock Email OM alert NOT sent for ' + noOM.map(function (a) { return a.login; }).join(', ')); return; }
            post(MOVEMENTS_WEBHOOK, '**\u{1F513} Unlock Email: release realizado (Sin OM asignado)** - ' + time + '\n\n' + table(noOM), 'fallback');
        }
    }
    // release due but the Worker tab is not connected
    function unlockSendNoWorker(list) {
        const time = new Date().toLocaleTimeString();
        unlockByTeam(list, function (team, items) {
            const rows = items.map(function (a) { return '| ' + a.login + ' | ' + a.state + ' | ' + a.duration + ' |'; }).join('\n');
            unlockPostTeam(team, '**\u26A0\uFE0F Unlock Email NO realizado** - ' + time + ' (Bot: ' + BOT_OPERATOR + ')\n\n' + buildMentions([team]) +
                '\nEstos CSAs siguen con el email atascado, pero **no se hizo el Unlock Email** porque el Unlock Worker no está conectado. Abran ' + UNLOCK_WORKER_URL + ' en otra pestaña y activen el Worker, o hagan el release manualmente.\n\n| Agent | State | Email-Contact Duration |\n|-------|-------|------------------------|\n' + rows, 'no-worker notice', false);
        });
    }
    // Unlock Email OFF -> note at the end of the long Email alert
    function unlockOffNote() {
        return unlockEnabled ? '' : '\n\n\u26A0\uFE0F **Unlock Email apagado:** no se realizará el Unlock Email (release automático del email) porque la función está apagada.';
    }

    // ===== PROCESS TABLE DATA =====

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

        let allAlerts = [];
        let offlineAlerts = [];
        let availableAlerts = [];
        let stateChangeQueue = [];
        let currentOnContactViolations = new Set();
        let emailLongAlerts = [];
        const emailLongSeen = new Set();       // agents currently over the Email limit
        const emailColsOk = idx.emailActive !== -1 && idx.emailDuration !== -1;
        if (!emailColsOk && !emailLongColsWarned) {
            emailLongColsWarned = true;
            uiWarn('\u{26A0}\u{FE0F} Columns "Email-Active Contacts" / "Email-Contact Duration" not found in CAMP: long Email alert is OFF (add both columns to the table)', 'email-long-cols');
        }
        unlockQueue = []; unlockMatchNow = {}; unlockSeenRows = 0;   // Unlock Email Stuck
        if (idx.emailState === -1 && !unlockColsWarned) { unlockColsWarned = true; uiWarn('\u26A0\uFE0F Unlock Email Stuck OFF: add the CAMP column "Email-Contact State" to the table', 'unlock-cols'); }
        const rows = table.querySelectorAll('tbody tr');

        rows.forEach(row => {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 5) {
                const state = cells[idx.state].textContent.trim();
                const durationText = cells[idx.duration].textContent.trim();
                const duration = parseTimeToSeconds(durationText);
                const agentName = cells[idx.agent].textContent.trim();
                unlockCollect(cells, idx, agentName, cells[idx.team].textContent.trim(), cells[idx.state].textContent.trim());

                let effectiveDuration = duration;
                let effectiveDurationText = durationText;

                // ===== LONG EMAIL CONTACT (any state, alert only) =====
                if (emailColsOk && cells.length > Math.max(idx.emailActive, idx.emailDuration)) {
                    const emActive = parseInt(cells[idx.emailActive].textContent.trim(), 10);
                    const emText = cells[idx.emailDuration].textContent.trim();
                    const emLimit = emailLongLimit(emActive, parseTimeToSeconds(emText));
                    if (emLimit !== null) {
                        emailLongSeen.add(agentName);
                        if (Date.now() - (emailLongLastAlert[agentName] || 0) >= EMAIL_LONG_REPEAT_MS) {
                            emailLongAlerts.push({ agent: agentName, team: cells[idx.team].textContent.trim(), state,
                                active: emActive, duration: emText, threshold: formatSeconds(emLimit) });
                        }
                        debugLog(`${agentName} Email long - Active: ${emActive} | Email-Contact Duration: ${emText} | Limit: ${formatSeconds(emLimit)}`);
                    }
                }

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

                // ===== CHECK THRESHOLD VIOLATION (PWD/Accommodations for Break/Break2/Break3, New Hires for On Contact, Extended TMs for Email/UpcomingOffline) =====
                let effectiveThreshold;
                if (state === 'Break' || state === 'Break2' || state === 'Break3') {
                    // Break/Break2/Break3: umbral custom según PWD o Accommodation
                    effectiveThreshold = getBreakThreshold(agentName, state);
                    } else if (state === 'Personal') {
                    // Accommodation agents obtienen 36 min en Personal, resto el estándar (6:15)
                    const loginCheckPersonal = agentName.replace(/@amazon.*$/i, '').trim().toLowerCase();
                    if (ACCOMMODATION_AGENTS.includes(loginCheckPersonal)) {
                        effectiveThreshold = ACCOMMODATION_PERSONAL_THRESHOLD;// 36:00
                    } else {
                        effectiveThreshold = AUX_THRESHOLDS['Personal'];// 6:15
                    }
                } else if (state === 'On Contact') {
                    // On Contact: New Hires obtienen umbral extendido (60 min), resto el estándar (30 min)
                    const teamCheck = cells[idx.team].textContent.trim().toLowerCase();
                    const teamCheckNorm = normalizeTeamName(cells[idx.team].textContent);
                    effectiveThreshold = (hdTeamIn(NEW_HIRE_TMS, teamCheckNorm))
                        ? NEW_HIRE_ON_CONTACT_THRESHOLD
                    : AUX_THRESHOLDS['On Contact'];


                } else if (state === 'Email') {
                    // Email: TMs extendidos obtienen 30 min (solo alerta), resto 1:30 (desconecta)
                    const teamCheckEmail = cells[idx.team].textContent.trim().toLowerCase();
                    const teamCheckEmailNorm = normalizeTeamName(cells[idx.team].textContent);
                    if (hdTeamIn(EMAIL_EXTENDED_TMS, teamCheckEmailNorm)) {


                        // TM en la lista: threshold de 30 min, solo alerta (no desconecta)
                        effectiveThreshold = EMAIL_EXTENDED_THRESHOLD;
                    } else {
                        // TM normal: threshold estándar de 1:30, desconecta a Offline
                        effectiveThreshold = AUX_THRESHOLDS['Email'];
                    }
                } else if (state === 'UpcomingOffline') {
                    // UpcomingOffline: TMs extendidos obtienen 10 min (solo alerta), resto el estándar (desconecta)
                    const teamCheckUpcoming = cells[idx.team].textContent.trim().toLowerCase();
                    const teamCheckUpcomingNorm = normalizeTeamName(cells[idx.team].textContent);
                    if (hdTeamIn(UPCOMING_OFFLINE_EXTENDED_TMS, teamCheckUpcomingNorm)) {


                        // TM en la lista: threshold de 10 min, solo alerta (no desconecta)
                        effectiveThreshold = UPCOMING_OFFLINE_EXTENDED_THRESHOLD;
                    } else {
                        // TM normal: threshold estándar, desconecta a Offline
                        effectiveThreshold = AUX_THRESHOLDS['UpcomingOffline'];
                    }
                } else {
                    // Cualquier otro estado: usa el umbral estándar definido en AUX_THRESHOLDS
                    effectiveThreshold = AUX_THRESHOLDS[state];
                }

                // ===== SI EXCEDE EL UMBRAL, DETERMINAR ACCIÓN =====
                if (effectiveThreshold !== undefined && effectiveDuration > effectiveThreshold) {
                    // Por defecto, desconecta si el estado está en AUTO_OFFLINE_STATES
                    let shouldAutoOffline = AUTO_OFFLINE_STATES.includes(state);

                    // Check NO_DISCONNECT_AGENTS — nunca auto-offline, solo alerta
                    const loginCheckDisconnect = agentName.replace(/@amazon.*$/i, '').trim().toLowerCase();
                    if (NO_DISCONNECT_AGENTS.includes(loginCheckDisconnect)) {
                        shouldAutoOffline = false;
                    }

                    // Check EMAIL_EXTENDED_TMS — no auto-offline para estado Email
                    if (state === 'Email') {
                        const teamCheckOffline = cells[idx.team].textContent.trim().toLowerCase();
                        const teamCheckOfflineNorm = normalizeTeamName(cells[idx.team].textContent);
                        if (hdTeamIn(EMAIL_EXTENDED_TMS, teamCheckOfflineNorm)) {
                            shouldAutoOffline = false; // Solo alerta, no desconecta
                        }
                    }

                    // Check UPCOMING_OFFLINE_EXTENDED_TMS — no auto-offline para estado UpcomingOffline
                   if (state === 'UpcomingOffline') {
                       const teamCheckUpcomingOffline = cells[idx.team].textContent.trim().toLowerCase();
                       const teamCheckUpcomingOfflineNorm = normalizeTeamName(cells[idx.team].textContent);
                       if (hdTeamIn(UPCOMING_OFFLINE_EXTENDED_TMS, teamCheckUpcomingOfflineNorm)) {
                            shouldAutoOffline = false; // Solo alerta, no desconecta
                        }
                    }

                    // Registrar violación de On Contact para lógica de alertas alternantes
                    if (state === 'On Contact') {
                        currentOnContactViolations.add(agentName);
                    }

                    // Leer el número de Missed Contacts si la columna existe
                    let missedContactsValue = 0;
                    if (idx.missedContacts !== -1) {
                        missedContactsValue = parseInt(cells[idx.missedContacts].textContent.trim()) || 0;
                    }

                    // Agregar la alerta a la lista general
                    allAlerts.push({
                        agent: agentName, team: cells[idx.team].textContent.trim(),
                        state, profile: cells[idx.profile].textContent.trim(),
                        duration: effectiveDurationText, threshold: formatSeconds(effectiveThreshold),
                        action: shouldAutoOffline ? 'pending' : 'N/A',
                        missedContacts: missedContactsValue
                    });

                    // Si debe desconectarse, agregarlo a la cola de cambios de estado
                    if (shouldAutoOffline) {
                        stateChangeQueue.push({
                            agentName, state, duration: effectiveDurationText,
                            team: cells[idx.team].textContent.trim(),
                            alertIndex: allAlerts.length - 1,
                            missedContacts: missedContactsValue
                        });
                    }
                }
            }
        });
        // ===== SEND LONG EMAIL ALERTS =====
        Object.keys(emailLongLastAlert).forEach(a => { if (!emailLongSeen.has(a)) delete emailLongLastAlert[a]; });   // back under the limit: next long contact alerts at once
        if (emailLongAlerts.length > 0) {
            const nowMs = Date.now();
            emailLongAlerts.forEach(a => { emailLongLastAlert[a.agent] = nowMs; });
            sendEmailLongAlert(emailLongAlerts);
            addStatusMessage(`\u{1F4E7} Long Email contact: ${emailLongAlerts.length} agent(s) alerted`);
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
                    if (item.missedContacts >= 1) {
                        const success = await changeAgentStateToOffline(freshCell, item.agentName);
                        allAlerts[item.alertIndex].action = success ? `\u{2705} Offline (Missed: ${item.missedContacts})` : '\u{274C} Failed';
                        if (success) {
                            offlineAlerts.push(allAlerts[item.alertIndex]);
                            logDisconnection(item.agentName, item.state, item.duration, 'Offline', item.team);
                            sendMovementLog(item.agentName, 'Missed', 'Offline', 'Missed 1+', item.team, item.duration);

                            sessionCounters.totalDisconnected++;
                        } else {
                            sessionCounters.totalFailed++;
                        }
                    } else {
                        const success = await changeAgentStateToAvailable(freshCell, item.agentName);
                        allAlerts[item.alertIndex].action = success ? '\u{1F7E2} Available (Missed: 0)' : '\u{274C} Failed';
                        if (success) {
                            logDisconnection(item.agentName, item.state, item.duration, 'Available', item.team);
                            sendMovementLog(item.agentName, 'Missed', 'Available', 'Missed <1', item.team, item.duration);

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

        // ===== ALERT-ONLY STATES EVERY 10 MIN (On Contact, Available, Meeting, Training, Project, no-disconnect agents) =====
        // First alert at once; same agent again every ON_CONTACT_REPEAT_MS while still over the limit.
        // Back under the limit (not in this cycle's violations) -> forgotten, next long contact alerts at once.
        // same rule for EVERY alert-only violation (action 'N/A' = not disconnected), key = agent|state
        let filteredAlerts = [];
        const ocNow = Date.now();
        const notifyKeysNow = new Set(allAlerts.filter(a => a.action === 'N/A').map(a => a.agent + '|' + a.state));
        Object.keys(onContactLastAlert).forEach(k => { if (!notifyKeysNow.has(k)) delete onContactLastAlert[k]; });

        for (const alert of allAlerts) {
            if (alert.action === 'N/A') {
                const key = alert.agent + '|' + alert.state;
                const last = onContactLastAlert[key] || 0;
                if (ocNow - last < ON_CONTACT_REPEAT_MS) {
                    debugLog(`Alert-only SKIP: ${key} (alerted ${Math.round((ocNow - last) / 1000)}s ago)`);
                    continue;
                }
                onContactLastAlert[key] = ocNow;
                filteredAlerts.push(alert);
                debugLog(`Alert-only SEND: ${key}`);
            } else {
                filteredAlerts.push(alert);
            }
        }

        // SEND managers alert with filtered alerts
        if (filteredAlerts.length > 0) {
            sendManagersAlert(filteredAlerts);
            sessionCounters.totalManagerAlerts++;
            const skipped = allAlerts.length - filteredAlerts.length;
            if (skipped > 0) {
                addStatusMessage(`\u{1F6A8} ${filteredAlerts.length} violation(s) alerted (${skipped} alert-only waiting 10-min reminder)`);
            } else {
                addStatusMessage(`\u{1F6A8} ${filteredAlerts.length} violation(s) found`);
            }
        } else if (allAlerts.length > 0) {
            addStatusMessage(`\u{2139}\u{FE0F} ${allAlerts.length} violation(s) - all alert-only waiting 10-min reminder`);
        } else {
            addStatusMessage('\u{2705} No violations');
        }

        // Send team alerts ONLY when agents were moved to Offline
        if (offlineAlerts.length > 0) {
            const missedOfflineAlerts = offlineAlerts.filter(a => a.state === 'Missed');
            const otherOfflineAlerts = offlineAlerts.filter(a => a.state !== 'Missed');

            if (otherOfflineAlerts.length > 0) {
                sendTeamAlerts(otherOfflineAlerts);
            }
            if (missedOfflineAlerts.length > 0) {
                sendTeamAlertsMissedOffline(missedOfflineAlerts);
            }
            sessionCounters.totalTeamAlerts++;
            addStatusMessage(`\u{1F4E4} Team alerts: ${offlineAlerts.length} agent(s)`);
        }

        // Send team alerts when agents were moved to Available (1st Missed)
        if (availableAlerts.length > 0) {
            sendTeamAlertsAvailable(availableAlerts);
            addStatusMessage(`\u{1F4E4} Team Available alerts: ${availableAlerts.length} agent(s)`);
        }
    }


    // ===== LONG EMAIL CONTACT ALERT =====
    // CAMP columns "Email-Active Contacts" + "Email-Contact Duration" (HH:MM:SS). Alert only, never disconnects.
    //   1 active Email   and duration > 0:20:00  -> alert to the OM webhook
    //   2 active Emails  and duration > 0:40:00  -> alert to the OM webhook
    //   3+ active Emails and duration > 1:00:00  -> alert to the OM webhook
    // 0 active is ignored (CAMP shows 00:00:00). Same agent is re-alerted every 10 min while still over the limit.
    const EMAIL_LONG_REPEAT_MS = LONG_ALERT_REPEAT_SECONDS * 1000;  // reminder interval per agent
    let emailLongLastAlert = {};                 // agent -> ms of last alert
    let emailLongColsWarned = false;

    function emailLongLimit(active, seconds) {
        if (!Number.isInteger(active) || active < 1) return null;
        const limit = active >= 3 ? EMAIL_LONG_TRIPLE_THRESHOLD : (active === 2 ? EMAIL_LONG_MULTI_THRESHOLD : EMAIL_LONG_SINGLE_THRESHOLD);
        return seconds > limit ? limit : null;
    }

    function sendEmailLongAlert(alerts) {
        const byOM = {};
        const noOM = [];
        alerts.forEach(alert => {
            const om = TM_TO_OM[(alert.team || '').trim().toLowerCase()] || TM_TO_OM[normalizeTeamName(alert.team)];
            if (om) { (byOM[om] = byOM[om] || []).push(alert); } else { noOM.push(alert); }
        });
        const cols = '| Agent | Team | State | Emails activos | Tiempo | Límite |\n|-------|------|-------|----------------|--------|--------|';
        const rowsOf = list => list.map(a => `| ${a.agent.replace(/@amazon.*$/i, '').trim()} | ${a.team} | ${a.state} | ${a.active} | ${a.duration} | > ${a.threshold} |`).join('\n');
        const post = (url, text, label) => gmRequest({
            method: 'POST', url, headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify({ Content: `/md\n${text}${unlockOffNote()}` }),
            onload: (r) => { addStatusMessage(r.status >= 200 && r.status < 300 ? `\u{1F4E4} Long Email alert sent [${label}]` : `\u{274C} Long Email alert [${label}] HTTP ${r.status}`); },
            onerror: () => { addStatusMessage(`\u{274C} Long Email alert [${label}] error`); }
        });

        for (const [om, omAlerts] of Object.entries(byOM)) {
            const url = MANAGERS_WEBHOOKS[om];
            if (!url) { uiWarn(`⚠️ No manager webhook for OM "${om}": ${omAlerts.length} long Email alert(s) NOT sent`); continue; }
            const mentions = buildMentions(omAlerts.map(a => a.team));
            post(url, `**\u{1F4E7} Alerta: Contacto de Email largo** - ${new Date().toLocaleTimeString()} (Bot: ${BOT_OPERATOR})\n\n${mentions}\nHay contactos de Email largos en los siguientes CSAs (1 email: más de 20 min; 2 emails: más de 40 min; 3 o más emails: más de 60 min). Por favor revisen si el CSA necesita apoyo.\n\n${cols}\n${rowsOf(omAlerts)}`, om);
        }
        if (noOM.length > 0) {
            uiWarn(`⚠️ Teams without OM mapping: ${[...new Set(noOM.map(a => a.team))].join(', ')}`);
            if (!MOVEMENTS_WEBHOOK) { uiWarn(`⚠️ MOVEMENTS_WEBHOOK empty: ${noOM.length} long Email alert(s) NOT sent`); return; }
            post(MOVEMENTS_WEBHOOK, `**\u{1F4E7} Alerta: Contacto de Email largo (Sin OM asignado)** - ${new Date().toLocaleTimeString()}\n\n${cols}\n${rowsOf(noOM)}`, 'fallback');
        }
    }

    // ===== CHIME MENTIONS (@operator @team, no longer All Members) =====
    function mentionLogin(raw) {
        const v = String(raw || '').trim().toLowerCase().replace(/@amazon.*$/i, '');
        return /^[a-z][a-z0-9]{1,29}$/.test(v) ? v : '';
    }
    // operator first, then each team (TM login) once; teams with a non-login name are normalized (e.g. "ES DART" -> velasher)
    function buildMentions(teams) {
        const out = [];
        const add = function (l) { if (l && out.indexOf(l) === -1) out.push(l); };
        add(mentionLogin(BOT_OPERATOR));
        (teams || []).forEach(function (t) { add(mentionLogin(t) || mentionLogin(normalizeTeamName(t))); });
        return out.map(function (l) { return '@' + l; }).join(' ');
    }

    // ===== WEBHOOK ALERTS =====

    function sendManagersAlert(alerts) {
        const byOM = {};
        const noOM = [];

    alerts.forEach(alert => {
        const tm = (alert.team || '').trim().toLowerCase();
        var om = TM_TO_OM[tm];
        if (!om) {
            om = TM_TO_OM[normalizeTeamName(alert.team)];
        }
        if (om) {
                if (!byOM[om]) byOM[om] = [];
                byOM[om].push(alert);
            } else {
                noOM.push(alert);
            }
        });

        for (const [om, omAlerts] of Object.entries(byOM)) {
            const url = MANAGERS_WEBHOOKS[om];
            if (!url) { uiWarn(`⚠️ No manager webhook for OM "${om}": ${omAlerts.length} alert(s) NOT sent`); continue; }

            const mentions = buildMentions(omAlerts.map(a => a.team));
            const tableHeader = `**Alertas de Duración AUX** - ${new Date().toLocaleTimeString()} (Bot: ${BOT_OPERATOR})\n\n${mentions}\nSe detectó uso elevado de AUX o Missed Contact en los siguientes CSAs. Por favor asegúrense de monitorear los AUXs de cerca y que ningún CSA esté en AUXs no programados.\n\n| Agent | Team | State | Duration | Threshold | Action |\n|-------|------|-------|----------|-----------|--------|`;

            const tableRows = omAlerts.map(alert => {
                const agentClean = alert.agent.replace(/@amazon.*$/i, '').trim();
                return `| ${agentClean} | ${alert.team} | ${alert.state} | ${alert.duration} | ${alert.threshold} | ${alert.action} |`;
            }).join('\n');

            gmRequest({
                method: 'POST', url, headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ Content: `/md\n${tableHeader}\n${tableRows}` }),
                onload: (r) => { if (r.status >= 200 && r.status < 300) addStatusMessage(`\u{1F4E4} Manager [${om}] alert sent`); else addStatusMessage(`\u{274C} Manager [${om}] HTTP ${r.status}`); },
                onerror: () => { addStatusMessage(`\u{274C} Manager [${om}] alert error`); }
            });
        }

        if (noOM.length > 0) {
            const fallbackUrl = MOVEMENTS_WEBHOOK;
            uiWarn(`⚠️ Teams without OM mapping: ${[...new Set(noOM.map(a => a.team))].join(', ')}`);
            if (!fallbackUrl) { uiWarn(`⚠️ MOVEMENTS_WEBHOOK empty: ${noOM.length} unassigned alert(s) NOT sent`); return; }
            const tableHeader = `**Alertas de Duración AUX (Sin OM asignado)** - ${new Date().toLocaleTimeString()}\n\n| Agent | Team | State | Duration | Threshold | Action |\n|-------|------|-------|----------|-----------|--------|`;
            const tableRows = noOM.map(alert => {
                const agentClean = alert.agent.replace(/@amazon.*$/i, '').trim();
                return `| ${agentClean} | ${alert.team} | ${alert.state} | ${alert.duration} | ${alert.threshold} | ${alert.action} |`;
            }).join('\n');

            gmRequest({
                method: 'POST', url: fallbackUrl, headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ Content: `/md\n${tableHeader}\n${tableRows}` }),
                onload: (r) => { addStatusMessage(r.status < 300 ? '\u{1F4E4} Unassigned alerts sent (fallback)' : `\u{274C} Fallback HTTP ${r.status}`); },
                onerror: () => { addStatusMessage('\u{274C} Fallback alert error'); }
            });
        }
    }

    // ===== TEAM ALERTS FOR AUX -> OFFLINE =====

    function sendTeamAlerts(alerts) {
        const byTeam = {};
        alerts.forEach(a => {
            const t = a.team.toLowerCase().trim();
            if (!byTeam[t]) byTeam[t] = [];
            byTeam[t].push(a);
        });

        for (const [team, teamAlerts] of Object.entries(byTeam)) {
            var url = TEAM_WEBHOOKS[team];
            if (!url) {
                url = TEAM_WEBHOOKS[normalizeTeamName(team)];
            }
            if (!url) {
                addStatusMessage(`⚠️ No webhook for team: "${team}"`);
                continue;
            }
            const clean = teamAlerts.map(a => ({ ...a, name: a.agent.replace(/@amazon.*$/i, '').trim() }));
            const mentions = clean.map(a => `@${a.name}`).join('\n');
            const header = `${mentions}
**Alerta:** Fuiste movido a **Offline** por uso elevado de AUX. Si estás en estado **'Available'**, verifica que tu próximo estado se mantenga en **'Available'**.

| Agent | State | Duration |
|-------|-------|----------|`;
            const rows = clean.map(a => `| ${a.name} | ${a.state} | ${a.duration} |`).join('\n');

            gmRequest({
                method: 'POST', url, headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ Content: `/md
${header}
${rows}` }),
                onload: (r) => {
                    if (r.status >= 200 && r.status < 300) addStatusMessage(`\u{1F4E4} Team [${team}] alert sent OK`);
                    else addStatusMessage(`\u{274C} Team [${team}] HTTP ${r.status}`);
                },
                onerror: () => { addStatusMessage(`\u{274C} Team [${team}] network error`); }
            });
        }
    }
    // ===== TEAM ALERTS FOR MISSED -> OFFLINE =====

    function sendTeamAlertsMissedOffline(alerts) {
        const byTeam = {};
        alerts.forEach(a => {
            const t = a.team.toLowerCase().trim();
            if (!byTeam[t]) byTeam[t] = [];
            byTeam[t].push(a);
        });

        for (const [team, teamAlerts] of Object.entries(byTeam)) {
            var url = TEAM_WEBHOOKS[team];
            if (!url) {
                url = TEAM_WEBHOOKS[normalizeTeamName(team)];
            }
            if (!url) { uiWarn(`⚠️ No webhook for team "${team}": Missed->Offline alert NOT sent`); continue; }


            const clean = teamAlerts.map(a => ({ ...a, name: a.agent.replace(/@amazon.*$/i, '').trim() }));
            const mentions = clean.map(a => `@${a.name}`).join('\n');
            const header = `${mentions}\n**Alerta:** Fuiste movido a **Offline** por Missed Contacts. Por favor ve a **Available**, si estás teniendo problemas contacta a tu **Team Manager**.\n\n| Agent | State | Missed Contacts | Duration |\n|-------|-------|--------------------|----------|`;
            const rows = clean.map(a => `| ${a.name} | ${a.state} | ${a.missedContacts} | ${a.duration} |`).join('\n');

            gmRequest({
                method: 'POST', url, headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ Content: `/md\n${header}\n${rows}` }),
                onload: (r) => {
                    if (r.status >= 200 && r.status < 300) addStatusMessage(`\u{1F4E4} Team [${team}] Missed->Offline alert sent`);
                    else addStatusMessage(`\u{274C} Team [${team}] Missed->Offline HTTP ${r.status}`);
                },
                onerror: () => { addStatusMessage(`\u{274C} Team [${team}] Missed->Offline network error`); }
            });
        }
    }

    // ===== TEAM ALERTS FOR MISSED -> AVAILABLE =====

    function sendTeamAlertsAvailable(alerts) {
        const byTeam = {};
        alerts.forEach(a => {
            const t = a.team.toLowerCase().trim();
            if (!byTeam[t]) byTeam[t] = [];
            byTeam[t].push(a);
        });

        for (const [team, teamAlerts] of Object.entries(byTeam)) {
            var url = TEAM_WEBHOOKS[team];
            if (!url) {
                url = TEAM_WEBHOOKS[normalizeTeamName(team)];
            }
            if (!url) { uiWarn(`⚠️ No webhook for team "${team}": Missed->Available alert NOT sent`); continue; }
            const clean = teamAlerts.map(a => ({ ...a, name: a.agent.replace(/@amazon.*$/i, '').trim() }));
            const mentions = clean.map(a => `@${a.name}`).join('\n');
            const header = `${mentions}\n**Alerta:** Fuiste movido a **Available** por un Missed Contact. Asegúrate de estar listo para tomar contactos. Si vuelves a fallar, serás movido a **Offline**.\n\n| Agent | State | Duration |\n|-------|-------|----------|`;
            const rows = clean.map(a => `| ${a.name} | ${a.state} | ${a.duration} |`).join('\n');

            gmRequest({
                method: 'POST', url, headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ Content: `/md\n${header}\n${rows}` }),
                onload: (r) => {
                    if (r.status >= 200 && r.status < 300) addStatusMessage(`\u{1F4E4} Team [${team}] Available alert sent`);
                    else addStatusMessage(`\u{274C} Team [${team}] Available HTTP ${r.status}`);
                },
                onerror: () => { addStatusMessage(`\u{274C} Team [${team}] Available network error`); }
            });
        }
    }

       // ===== MOVEMENTS WEBHOOK (Manual + Automatic) =====
function sendMovementLog(agentLogin, fromState, toState, action, team, duration) {
    // Solo escribe a SharePoint, ya no envía al webhook
    writeMovementToExcel(agentLogin, fromState, toState, action, team, duration);
}
    // ===== EVENT LISTENERS =====

    startBtn.addEventListener('click', () => {
        if (!hdIntegrityCheck('start')) return;   // compliance block
        if (!hdOperatorAllowed(BOT_OPERATOR)) { addStatusMessage('\u{26A0}\u{FE0F} Enter a valid operator login first'); hdAskOperator(); return; }
        if (!isMonitoring) {
            isMonitoring = true;
            sessionCounters = { totalDisconnected: 0, totalMovedToAvailable: 0, totalFailed: 0, totalManagerAlerts: 0, totalTeamAlerts: 0, totalUnconfirmed: 0 };
            disconnectionLog = [];
            sessionLogSent = false;
            cycleCount = 0;
            unlockQueue = []; unlockLastTry = {}; unlockColsWarned = false; unlockWarned = {}; unlockWarnQueue = []; unlockNoWorkerLast = {};
            onContactLastAlert = {};
            emailLongLastAlert = {};
            addStatusMessage('\u{25B6}\u{FE0F} Monitoring started');
            if (!autoClickEnabled) setAutoClick(true); if (!unlockEnabled) setUnlockEmail(true); // AutoClick + Unlock Email ON by default at Start; the user can turn them OFF afterwards
            // no heartbeat here; cycle 1 writes it (two parallel CREATEs made duplicate rows)
            startBtn.disabled = true;
            pauseBtn.disabled = false;
            // 250 rows before the first cycle, so every agent is on one page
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
            writeHeartbeat('OFF');
            startBtn.disabled = false;
            pauseBtn.disabled = true;
        }
    });

    // ===== 250 ROWS AT START (Table Preferences > "250 rows" > Confirm) =====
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
    addStatusMessage('v' + (typeof GM_info !== 'undefined' ? GM_info.script.version : '?') + ' Developed by yalnunez');
    hdIntegrityInit();

})();
