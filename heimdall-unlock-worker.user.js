// ==UserScript==
// @name         Heimdall Unlock Worker by yalnunez
// @namespace    tampermonkey.net/
// @version      1.0.2
// @updateURL    https://raw.githubusercontent.com/yalnunez/campbot/main/heimdall-unlock-worker.user.js
// @downloadURL  https://raw.githubusercontent.com/yalnunez/campbot/main/heimdall-unlock-worker.user.js
// @description  Release tab for Heimdall (SDS / Stores / AUTO / LMIR). Works ONLY on the CAMP Unlock Email Contacts page of prod-fra (loads on every prod-fra page because CAMP changes pages without reloading; elsewhere it stays hidden and idle). Heimdall sends the CSA logins, the Worker releases them one at a time (Search > Release > Confirm Release) and answers with the result. No webhooks, no Excel, no notifications: Heimdall sends every alert.
// @author       @yalnunez
// @match        https://prod-fra.camp.wwcs.amazon.dev/*
// @grant        none
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    const PAGE_PATH = '/unlock-email-contacts';
    const PAGE_URL = 'https://prod-fra.camp.wwcs.amazon.dev/unlock-email-contacts';
    const CHANNEL = 'heimdall-unlock-worker';       // same name as in the Heimdall bots
    const ACTIVE_KEY = 'hd_unlock_worker_active';   // sessionStorage: this tab only, survives a reload
    const ALIVE_EVERY_MS = 15000;
    const DEDUPE_MS = 15 * 60 * 1000;               // a login released in the last 15 min is not released again
    const MAX_RELEASES_PER_LOGIN = 5;
    const GAP_BETWEEN_CSAS_MS = 2000;
    const workerId = 'uw-' + Math.random().toString(36).slice(2, 10);
    const onPage = function () { return location.pathname.toLowerCase().indexOf(PAGE_PATH) === 0; };

    // ----- anti-throttle timers (the Worker tab is usually in the background) -----
    const timerWorker = new Worker(URL.createObjectURL(new Blob(['self.onmessage=function(e){setTimeout(function(){self.postMessage(e.data)},e.data.ms)}'], { type: 'application/javascript' })));
    const resolvers = {}; let tid = 0;
    timerWorker.onmessage = function (e) { const f = resolvers[e.data.id]; if (f) { delete resolvers[e.data.id]; f(); } };
    function delay(ms) { return new Promise(function (r) { const id = ++tid; resolvers[id] = r; timerWorker.postMessage({ id: id, ms: ms }); }); }

    // ----- panel: same left sidebar as Heimdall (280px, full height), in black -----
    const PANEL_W = '280px';
    const box = document.createElement('div');
    box.style.cssText = 'position: fixed; top: 0; left: 0; width: ' + PANEL_W + '; height: 100vh; color: white; background: #000000; padding: 10px; z-index: 9999; ' +
        'display: flex; flex-direction: column; overflow-y: auto; box-sizing: border-box; font-family: Arial, sans-serif;';
    const controls = document.createElement('div');
    controls.style.cssText = 'display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px;';
    const title = document.createElement('div');
    title.style.cssText = 'font-weight: bold; font-size: 13px; padding: 4px 0;';
    const stateLine = document.createElement('span');
    stateLine.style.cssText = 'padding: 4px 6px; font-weight: bold; font-size: 11px; align-self: center;';
    const btn = document.createElement('button');
    btn.style.cssText = 'padding: 8px 15px; cursor: pointer; background: #ff4d4d; color: white; border: 2px solid white; border-radius: 4px; font-weight: bold;';
    const logBox = document.createElement('div');
    logBox.style.cssText = 'flex-grow: 1; overflow-y: auto; font-size: 11px; line-height: 1.4; border-top: 1px solid rgba(255,255,255,0.3); padding-top: 10px; margin-top: 10px;';
    controls.appendChild(title); controls.appendChild(btn); controls.appendChild(stateLine);
    box.appendChild(controls); box.appendChild(logBox);
    function shiftPage(on) {   // push CAMP to the right like Heimdall does
        ['#root', '#navbar'].forEach(function (sel) { const el = document.querySelector(sel); if (el) el.style.marginLeft = on ? PANEL_W : ''; });
    }
    function addStatusMessage(m) {
        const d = document.createElement('div');
        d.textContent = new Date().toLocaleTimeString() + ': ' + m;
        logBox.appendChild(d); logBox.scrollTop = logBox.scrollHeight;
        while (logBox.children.length > 100) logBox.removeChild(logBox.firstChild);
        console.log('[Heimdall Unlock Worker]', m);
    }

    // ----- DOM helpers (Cloudscape needs the full pointer sequence) -----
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
    function visible(el) { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }
    function button(text) {
        return Array.from(document.querySelectorAll('button')).find(function (b) { return b.textContent.trim() === text && visible(b) && !b.disabled; }) || null;
    }
    async function waitFor(fn, timeoutMs, stepMs) {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) { const v = fn(); if (v) return v; await delay(stepMs || 500); }
        return null;
    }
    function setInput(input, value) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        input.focus();
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function key(el, k) {
        const codes = { ArrowDown: 40, Enter: 13, Escape: 27 };
        const o = { key: k, code: k, keyCode: codes[k] || 0, which: codes[k] || 0, bubbles: true, cancelable: true };
        el.dispatchEvent(new KeyboardEvent('keydown', o));
        el.dispatchEvent(new KeyboardEvent('keyup', o));
    }
    function loginBox() { const i = document.querySelector('input[placeholder="Type agent login..."]'); return i && visible(i) ? i : null; }
    const NONE_RE = /No locked email contacts found/i;
    // results of the previous CSA are marked "old", so a stale table is never read as the new CSA's result
    function markOld() {
        document.querySelectorAll('button, div, span, p').forEach(function (e) {
            if ((e.tagName === 'BUTTON' && e.textContent.trim() === 'Release') || (e.textContent.length < 200 && NONE_RE.test(e.textContent))) e.setAttribute('data-hd-old', '1');
        });
    }
    function freshReleaseButtons() {
        return Array.from(document.querySelectorAll('button')).filter(function (b) { return b.textContent.trim() === 'Release' && visible(b) && !b.disabled && !b.hasAttribute('data-hd-old'); });
    }
    function noneVisible(freshOnly) {
        return Array.from(document.querySelectorAll('div, span, p')).some(function (e) {
            return e.textContent.length < 200 && NONE_RE.test(e.textContent) && visible(e) && (!freshOnly || !e.hasAttribute('data-hd-old'));
        });
    }
    function closeDialogs() {
        try {
            Array.from(document.querySelectorAll('[role="dialog"]')).filter(visible).forEach(function (d) {
                const b = Array.from(d.querySelectorAll('button')).find(function (x) { return /^(Close|Cancel)$/.test(x.textContent.trim()) && visible(x); }) ||
                          d.querySelector('button[aria-label*="Close" i]');
                if (b) rpClick(b);
            });
        } catch (e) { /* best effort */ }
    }

    // One CSA: login@amazon > ArrowDown x2 > Enter > Search > Release > Confirm Release > "Contact released successfully" > Close.
    // Returns { n: released count | 0 nothing locked | -1 failed, note }
    async function releaseLogin(login) {
        const ack = button('I Acknowledge');
        if (ack) { rpClick(ack); await delay(1000); }
        const input = await waitFor(loginBox, 15000);
        if (!input) return { n: -1, note: 'agent login box not found' };
        const full = login + '@amazon';   // the plain login fails ("missing @company")
        markOld();
        setInput(input, full);
        await delay(3000);
        key(input, 'ArrowDown'); await delay(300);
        key(input, 'ArrowDown'); await delay(300);
        key(input, 'Enter'); await delay(800);
        if (input.value.trim().toLowerCase() !== full) { setInput(input, full); await delay(800); }
        const search = button('Search');
        if (!search) return { n: -1, note: 'Search button not found' };
        rpClick(search);
        await delay(3000);
        const res = await waitFor(function () {
            if (freshReleaseButtons().length) return 'rows';
            if (noneVisible(true)) return 'none';
            return null;
        }, 20000, 1000);
        if (res === 'none') return { n: 0, note: '' };
        if (!res) return noneVisible(false) ? { n: 0, note: 'same result as the previous search' } : { n: -1, note: 'no search result' };
        const total = Math.min(MAX_RELEASES_PER_LOGIN, freshReleaseButtons().length);
        let released = 0;
        for (let i = 0; i < total; i++) {
            if (!active || !onPage()) break;
            const rel = freshReleaseButtons()[0];
            if (!rel) break;
            rpClick(rel);
            const confirm = await waitFor(function () { return button('Confirm Release'); }, 10000);
            if (!confirm) return { n: released || -1, note: '"Confirm Release" did not appear' };
            rpClick(confirm);
            const ok = await waitFor(function () {
                return Array.from(document.querySelectorAll('div, span, p')).some(function (e) { return e.textContent.length < 200 && /Contact released successfully/i.test(e.textContent) && visible(e); });
            }, 20000, 1000);
            await delay(1000);
            const close = button('Close') || (function () { const d = Array.from(document.querySelectorAll('[role="dialog"]')).find(visible); return d ? d.querySelector('button[aria-label*="Close" i]') : null; })();
            if (close) rpClick(close);
            await delay(2000);
            if (!ok) return { n: released || -1, note: 'no "Contact released successfully"' };
            released++;
        }
        return released > 0 ? { n: released, note: '' } : { n: -1, note: 'nothing was released' };
    }

    // ----- requests from Heimdall, processed strictly one CSA at a time -----
    let active = false, busy = false, queue = [];
    const releasedAt = {};
    const chan = new BroadcastChannel(CHANNEL);
    function render() {
        title.textContent = '\u{1F513} Heimdall Unlock Worker v' + (typeof GM_info !== 'undefined' ? GM_info.script.version : '?');
        stateLine.textContent = active ? (busy ? '\u{1F513} Releasing (' + (queue.length + 1) + ' in line)' : '\u{1F517} Waiting for Heimdall') : '\u26AA Worker off: Heimdall cannot release';
        stateLine.style.color = active ? '#28a745' : '#ffc107';
        btn.textContent = active ? '\u{1F7E2} Worker ON' : '\u{1F534} Worker OFF';
        btn.style.background = active ? '#28a745' : '#ff4d4d';
    }
    function sendAlive() { if (active && onPage()) chan.postMessage({ type: 'alive', worker: workerId, busy: busy, queue: queue.length }); }
    function reply(req, n, note) { chan.postMessage({ type: 'result', id: req.id, to: req.from, worker: workerId, login: req.login, n: n, note: note || '' }); }
    function failQueue(note) { queue.forEach(function (q) { q.reqs.forEach(function (r) { reply(r, -1, note); }); }); queue = []; }
    function setActive(on) {
        active = on;
        sessionStorage.setItem(ACTIVE_KEY, on ? '1' : '0');
        if (on) { addStatusMessage('Worker ON: waiting for Heimdall requests'); sendAlive(); }
        else { chan.postMessage({ type: 'bye', worker: workerId }); failQueue('worker turned off'); addStatusMessage('Worker OFF'); }
        render();
    }
    btn.addEventListener('click', function () { setActive(!active); });

    chan.onmessage = function (ev) {
        const m = ev.data || {};
        if (m.type === 'ping') { sendAlive(); return; }
        if (m.type !== 'request' || !active || !onPage()) return;
        if (m.to && m.to !== workerId) return;   // addressed to another Worker tab
        const login = String(m.login || '').trim().toLowerCase().replace(/@amazon.*$/, '');
        if (!/^[a-z][a-z0-9]{1,29}$/.test(login)) { reply(m, -1, 'invalid login'); return; }
        m.login = login;
        if (Date.now() - (releasedAt[login] || 0) < DEDUPE_MS) { reply(m, 0, 'already released in the last 15 min'); return; }
        const q = queue.find(function (x) { return x.login === login; });
        if (q) q.reqs.push(m); else queue.push({ login: login, reqs: [m] });   // same login from 2 bots = one release
        addStatusMessage('\u{1F4E5} ' + (m.bot || 'Heimdall') + ': ' + login + ' (in line: ' + queue.length + ')');
        render();
        pump();
    };

    async function pump() {
        if (busy) return;
        busy = true; render(); sendAlive();
        try {
            while (queue.length && active) {
                if (!onPage()) { failQueue('worker tab left the Unlock page'); addStatusMessage('\u274C This tab left the Unlock page: requests returned to Heimdall'); break; }
                const it = queue.shift();
                render();
                addStatusMessage('\u{1F513} Releasing ' + it.login + '...');
                let r;
                try { r = await releaseLogin(it.login); } catch (e) { r = { n: -1, note: 'error ' + (e && e.message ? e.message : e) }; }
                if (r.n > 0) { releasedAt[it.login] = Date.now(); addStatusMessage('\u2705 ' + it.login + ': ' + r.n + ' email(s) released'); }
                else if (r.n === 0) addStatusMessage('\u2139\uFE0F ' + it.login + ': no locked email contacts' + (r.note ? ' (' + r.note + ')' : ''));
                else addStatusMessage('\u274C ' + it.login + ': ' + r.note);
                it.reqs.forEach(function (q) { reply(q, r.n, r.note); });
                if (r.n < 0) {   // SAFETY: close any open modal; if the page is broken, reload this same link (Worker stays ON)
                    closeDialogs();
                    await delay(1500);
                    if (!loginBox()) {
                        addStatusMessage('\u{1F6DF} Page not ready: reloading ' + PAGE_URL);
                        failQueue('worker page reloaded');
                        location.href = PAGE_URL;
                        return;
                    }
                }
                await delay(GAP_BETWEEN_CSAS_MS);
            }
        } finally { busy = false; render(); sendAlive(); }
    }

    (function aliveLoop() { sendAlive(); render(); delay(ALIVE_EVERY_MS).then(aliveLoop); })();
    window.addEventListener('beforeunload', function () { if (active) chan.postMessage({ type: 'bye', worker: workerId }); });

    // CAMP is a single-page app: the Unlock page can be opened from the menu without a reload, so the URL is watched here.
    // The panel exists only on the Unlock page; on any other page the Worker is hidden and does not answer Heimdall.
    let shown = false, restored = false;
    function watchPage() {
        if (!document.body) return;
        if (onPage() && !shown) {
            shown = true;
            document.body.insertBefore(box, document.body.firstChild);
            shiftPage(true);
            render();
            addStatusMessage('Loaded on ' + location.pathname);
            if (!restored && sessionStorage.getItem(ACTIVE_KEY) === '1') { restored = true; setTimeout(function () { if (onPage()) setActive(true); }, 4000); }   // reload of the Worker tab: back ON
            else if (active) sendAlive();
        } else if (!onPage() && shown) {
            shown = false;
            try { box.remove(); } catch (e) { /* already gone */ }
            shiftPage(false);
            if (active) { chan.postMessage({ type: 'bye', worker: workerId }); failQueue('worker tab left the Unlock page'); }
        } else if (shown) {
            const r = document.querySelector('#root');
            if (r && r.style.marginLeft !== PANEL_W) shiftPage(true);   // CAMP rebuilt #root after the panel
        }
    }
    console.log('[Heimdall Unlock Worker] script loaded on ' + location.href);
    watchPage();
    setInterval(watchPage, 1000);
})();
