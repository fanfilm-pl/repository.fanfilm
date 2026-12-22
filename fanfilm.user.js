// ==UserScript==
// @name         FanFilm
// @namespace    http://tampermonkey.net/
// @version      0.2.20261216.0
// @description  Web service
// @author       kpl-team
// @match        http*://imdb.com/*
// @match        http*://*.imdb.com/*
// @match        http*://cda-hd.cc/*
// @match        http*://zaluknij.cc/*
// @match        http*://filmyonline.cc/*
// @match        http*://filman.cc/*
// @match        http*://netmirror.gg/tv*
// @match        http*://p.111477.xyz/*
// @match        http*://www.rivestream.app/*
// @include      http://*:8663/*
// @include      https://*:8663/*
// @noframes
// @inject-into  content
// @sandbox      DOM
// @connect      127.0.0.1
// @connect      localhost
// @connect      *
// @icon         https://raw.githubusercontent.com/fanfilm-pl/repository.fanfilm/refs/heads/main/favicon.png
// @downloadURL  https://raw.githubusercontent.com/fanfilm-pl/repository.fanfilm/refs/heads/main/fanfilm.user.js
// @updateURL    https://raw.githubusercontent.com/fanfilm-pl/repository.fanfilm/refs/heads/main/fanfilm.user.js
// @require      https://raw.githubusercontent.com/dchest/tweetnacl-js/1.0.3/nacl.min.js#sha256=973cc5733cc7432e30ee4682098f413094f494bccf76a567c23908c5035ddbbc
// @grant        GM.xmlHttpRequest
// @grant        GM.cookie
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

const fanfilmDefaultPort = 8663;
// The mark of the channel of the script (beta, dev, zip; none: stable), set by FanFilm serving it (lib/service/web_server.py: `modify_js()`).
const fanfilmChannel = '';
// X25519 of the key agreement of a pairing (tweetnacl, `@require`; the tests: web/mod/nacl.min.js, the same file).
const fanfilmNacl = typeof nacl !== 'undefined' ? nacl : (typeof require === 'function' ? require('./nacl.min.js') : null);
const fanfilmEncoder = new TextEncoder();
// The size of the nonce of a seal, of its tag, of a block of its stream (bytes; FanFilm/lib/service/web_crypto.py).
const fanfilmNonceSize = 24;
const fanfilmTagSize = 32;
const fanfilmBlockSize = 32;
var fanfilmRoot;
var fanfilmMessageTimer = null;
var fanfilmMessageAuto = false;  // the message shown is of a sending in the background (`fanfilmMessage()`)
const fanfilmMessageHideInterval = 4000;
// The time limit of a request (ms); of an action of the user (`fanfilmAskTimeout`) long: Tampermonkey counts it down in its tab asking for
// the access to a new address (a minute at most, then it refuses), a Kodi off or a wrong address fails at once anyway.
const fanfilmTimeout = 30000;
const fanfilmAskTimeout = 5 * 60 * 1000;
// The check of the cookies (a change sent), the check of the Kodi of this computer and of a failed sending (sent again), ms.
const fanfilmUpdateInterval = 5000;
const fanfilmRecheckInterval = 60000;

// The page of the FanFilm web server itself (it hands this script its access: `fanfilm-pair-script`).
const fanfilmOnServerPage = typeof document !== 'undefined' && document.querySelector('meta[name="application-name"][content="FanFilm"]') !== null;

// Zmienne do śledzenia statusu wysyłania
var fanfilmSendResults = {};
var fanfilmSendWarning = '';  // the warning of a FanFilm answer (shown in the status)
// The statuses of a target a new pairing ("Connect") answers: no access, a failed check of the connection (`fanfilmFailure()`).
const fanfilmPairStatuses = ['locked', 'seal'];
// The errors of a failed check of a connection: a content Kodi did not open (`seal`), an answer not of this connection - changed on its
// way (a proxy), another server at its address, wrong in this browser. Never by themselves away; a new pairing at most ("Connect").
const fanfilmCheckErrors = ['seal', 'broken seal', 'answer not sealed'];
// The statuses of a target waiting for the user, their cause told: refused by Tampermonkey ("Try again"), a failed check ("Connect");
// first a page of http:// (the site by https://: of the page, never kept as the status of a target).
const fanfilmUserStatuses = ['insecure', 'blocked-always', 'blocked', 'seal'];
var fanfilmInsecure = false;  // this page is of http:// (a failure 'insecure' told): nothing sent in the background
var fanfilmSendByUser = false;  // a sending of the results is of the user (else in the background: its messages never cover another one)
var fanfilmSendError = '';  // an error of this script while sending (shown in the status: `fanfilmFailure()`)
var fanfilmPairedNote = '';  // the pairing before the sending ("Connected to …", before its result; the result kept shown)
var fanfilmTotalHosts = 0;

// --- the texts of the widget in the language of a Kodi (its `/texts`, kept in this browser; none yet: English) ---

// The texts of a Kodi kept in this browser: {language, texts: {<English>: <text>}}.
var fanfilmText = {language: '', texts: {}};
// The texts read on this page already (once a page: after the first sending to a Kodi - its language, the texts of a newer FanFilm).
var fanfilmTextsRead = false;

// A text of the widget by its English text, its `{name}` places filled by `values` (as the page of FanFilm).
function T(text, values = {})
{
    return (fanfilmText.texts[text] || text).replace(/\{(\w+)\}/g, (place, name) => name in values ? String(values[name]) : place);
}

// The texts of a Kodi read (`force`: again - after a pairing, after the first sending of a page; else only when none are kept), the widget
// shown in them; an older FanFilm answers the texts alone. The answer of the Kodi ({status, json}; `/texts` of an older FanFilm: 404),
// `{failure}`: no connection (`fanfilmFailure()`; no error: the check of the Kodi of this computer), null: nothing read.
async function fanfilmLoadTexts(target, force = false, timeout = fanfilmTimeout)
{
    if (!target || !force && Object.keys(fanfilmText.texts).length)
        return null;
    try {
        // public: never signed - the access kept may be gone (unpaired in Kodi: 401), the texts come anyway
        const answer = await fanfilmRequest({host: target.host, tls: target.tls}, 'GET', '/texts', undefined, true, null, timeout);
        if (answer.status !== 200 || !answer.json) {
            console.log('[FanFilm] Texts:', target.host, answer.status);
            return answer;
        }
        fanfilmText = answer.json.texts ? {language: answer.json.language, texts: answer.json.texts} : {language: '', texts: answer.json};
        fanfilmTextsRead = true;
        GM_setValue('ff_texts', fanfilmText);
        fanfilmPanelTexts();
        fanfilmRenderTargets();
        return answer;
    } catch (err) {
        console.log('[FanFilm] Texts:', target.host, err);
        return {failure: err};  // no answer (`fanfilmFailure()`)
    }
}

// The texts of a Kodi kept in this browser taken (none yet: English).
function fanfilmKeptTexts()
{
    fanfilmText = GM_getValue('ff_texts', null) || fanfilmText;
}

// The texts of the parts of the widget (at its start, again when the texts of a Kodi come).
function fanfilmPanelTexts()
{
    const set = (id, text, attribute = 'textContent') => {
        const element = fanfilmRoot.getElementById(id);
        if (element)
            element[attribute] = text;
    };
    set('ff-targets-label', T('Send to:'));
    set('ff-add', T('Kodi address, e.g. 192.168.1.2'), 'placeholder');
    set('ff-add', T('Kodi address, e.g. 192.168.1.2 (port {port})', {port: fanfilmDefaultPort}), 'title');
    set('ff-add-button', T('Connect'));
    set('ff-pair-with', T('Connect to {host}:', {host: fanfilmHostLabel(fanfilmPairing.host || '')}));
    set('ff-pair-code', T('e.g. {code}', {code: 'ABCD-EFGH'}), 'placeholder');
    set('ff-pair-code-where', T('Kodi shows the code: FanFilm → Tools → Web server → the row of its address (OK), or Paired devices → the QR button.'));
    set('ff-pair-code-button', T('Connect with the code'));
    set('ff-pair-code-link', T('I have a code from the TV'));
    set('ff-pair-img', T('QR code'), 'alt');
    set('ff-pair-scan', T('Scan with a phone connected to FanFilm or approve in Kodi.'));
    set('ff-pair-match-label', `${T('Match code')}:`);
    set('ff-pair-cancel', T('Cancel'));
    set('ff-send', T('Send'));
    const imdb = fanfilmRoot.getElementById('ff-imdb-user-add');
    if (imdb && imdb.dataset.nick)
        imdb.textContent = T('Add {nick} as a public IMDb account', {nick: imdb.dataset.nick});
}

function sleep(ms)
{
    return new Promise(resolve => setTimeout(resolve, ms));
}

function hasClass(element, className)
{
    return (' ' + element.className + ' ').indexOf(' ' + className+ ' ') > -1;
}

function toHash(data)
{
    if (!(typeof data === 'string' || data instanceof String)) {
        data = JSON.stringify(data);
    }
    return data.split('').reduce((hash, char) => {
        return char.charCodeAt(0) + (hash << 6) + (hash << 16) - hash;
    }, 0);
}

// A host with the default port of FanFilm (`192.168.1.5` -> `192.168.1.5:8663`; an address of the page pasted: `http://192.168.1.5:8663/`
// -> `192.168.1.5:8663`).
function fanfilmHostPort(host)
{
    host = host.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    return host.includes(":") ? host : `${host}:${fanfilmDefaultPort}`;
}

// True if two hosts (with their ports) are the same (a name typed by hand may have capitals).
function fanfilmSameHost(a, b)
{
    return a.toLowerCase() === b.toLowerCase();
}

// The domains of the names of a local network only (as `LOCAL_DOMAINS` of lib/service/http_request.py, the test compares them).
const fanfilmLocalDomains = ['.localhost', '.local', '.home.arpa', '.internal', '.lan', '.home', '.localdomain'];

// The kind of the name of a page (`location.hostname`) a FanFilm may have: 'loopback' (this computer: 127.0.0.0/8, `localhost`, [::1]),
// 'home' (an address of the home network as `web_auth.home_address()`, a name of a local network as `local_host()` of FanFilm), '' none
// (a name or an address of the internet). Fewer addresses than FanFilm takes: no global IPv6, none of the rare private ranges.
function fanfilmHomeHost(hostname)
{
    const name = hostname.toLowerCase().replace(/\.$/, '');
    const v4 = name.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
        const [a, b] = [Number(v4[1]), Number(v4[2])];
        if (a === 127)
            return 'loopback';
        const home = a === 10 || a === 172 && b >= 16 && b < 32 || a === 192 && b === 168 || a === 169 && b === 254 || a === 100 && b >= 64 && b < 128;
        return home ? 'home' : '';
    }
    if (name.startsWith('[')) {
        const v6 = name.slice(1, -1);
        if (v6 === '::1')
            return 'loopback';
        return /^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(v6) ? 'home' : '';  // ULA fc00::/7, link-local fe80::/10
    }
    if (name === 'localhost')
        return 'loopback';
    return !name.includes('.') || fanfilmLocalDomains.some(domain => name.endsWith(domain)) ? 'home' : '';
}

// A host as shown (the default port of FanFilm left out: `192.168.1.5:8663` -> `192.168.1.5`, another port kept).
function fanfilmHostLabel(host)
{
    return host.endsWith(`:${fanfilmDefaultPort}`) ? host.slice(0, -`:${fanfilmDefaultPort}`.length) : host;
}

// The targets (Kodi with FanFilm) of an older list of hosts (`ff_target_hosts`): every one sent to, none paired yet.
function fanfilmMigrateTargets(hosts)
{
    return hosts.filter(host => host.trim()).map(host => ({host: fanfilmHostPort(host), enabled: true}));
}

// The access of the targets paired before the key agreement forgotten (FanFilm removed their devices: they pair again); true if any.
function fanfilmForgetOldAccess(targets)
{
    const old = targets.filter(target => target.token);
    for (const target of old) {
        delete target.token;
        delete target.device;
    }
    return old.length > 0;
}

// The results of the last sendings of an older list moved to their own value (`fanfilmLasts()`); true if any.
function fanfilmMoveLasts(targets)
{
    const old = targets.filter(target => target.last);
    if (old.length) {
        const lasts = fanfilmLasts();
        for (const target of old) {
            if (!target.token)  // an access forgotten now (`fanfilmForgetOldAccess()`): its result too
                lasts[target.host] = {...target.last, key: target.key || ''};
            delete target.last;
        }
        GM_setValue('ff_last', lasts);
    }
    return old.length > 0;
}

// The targets: {host, enabled (☑: sent to), id (of the FanFilm), name (of the Kodi), key (hex), device, tls, offset (of the clock)}; the result
// of the last sending to each in its own value (`fanfilmLasts()`: a sending of another tab writes no list - the list written rarely).
function fanfilmTargets()
{
    let targets = GM_getValue("ff_targets", null);
    if (targets === null) {
        targets = fanfilmMigrateTargets(GM_getValue("ff_target_hosts", []));  // the Kodi of this computer: `fanfilmLocalTarget()`
        GM_setValue("ff_targets", targets);
    } else {
        const moved = fanfilmMoveLasts(targets);
        const forgotten = fanfilmForgetOldAccess(targets);
        if (moved || forgotten)
            GM_setValue("ff_targets", targets);
    }
    return targets;
}

// The Kodi of this computer (the default port): on the list while it answers (`answered`, its FanFilm ID `instance`: an older FanFilm
// none) and is not there under another address (a target of its ID: paired by the address of the network); else the untouched default
// target of an older script (no key, ☑) removed - a paired or unchecked one kept. True if the list changed.
const fanfilmLocalHost = `127.0.0.1:${fanfilmDefaultPort}`;
function fanfilmLocalTarget(targets, answered, instance = '')
{
    const index = targets.findIndex(target => target.host === fanfilmLocalHost);
    const elsewhere = !!instance && targets.some(target => target.id === instance && target.host !== fanfilmLocalHost);
    if (answered && !elsewhere && index < 0) {
        targets.push({host: fanfilmLocalHost, enabled: true, ...(instance ? {id: instance} : {})});  // its ID: a pairing by another address replaces it
        return true;
    }
    if ((!answered || elsewhere) && index >= 0 && !targets[index].key && targets[index].enabled) {
        targets.splice(index, 1);
        return true;
    }
    return false;
}

// The Kodi of this computer checked (its texts read when it answers, else the texts of the first Kodi of the list), the list drawn.
async function fanfilmCheckLocal()
{
    const answer = await fanfilmLoadTexts({host: fanfilmLocalHost}, true);
    const targets = fanfilmTargets();
    if (fanfilmLocalTarget(targets, !!answer && !answer.failure, answer && answer.json && answer.json.instance)) {
        fanfilmSaveTargets(targets);
        if (!targets.some(target => target.host === fanfilmLocalHost))
            fanfilmSetLast({host: fanfilmLocalHost}, '');  // removed: no old result when it is back
    }
    fanfilmRenderTargets();
    if (!answer || answer.status !== 200)
        fanfilmLoadTexts(fanfilmEnabledTargets()[0] || fanfilmTargets()[0]);
}

// Every minute: the Kodi of this computer looked for while it is not on the list (started after the page: `fanfilmUpdate()` sends to it),
// the cookies of this site sent again (quietly) to a target whose sending of them failed (the Kodi was off); not while a pairing shows.
async function fanfilmRecheck()
{
    if (fanfilmPairing.host || fanfilmInsecure)
        return;
    if (!fanfilmTargets().some(target => target.host === fanfilmLocalHost))
        await fanfilmCheckLocal();
    const [sites, site] = fanfilmLoadSites();
    const failed = fanfilmEnabledTargets().filter(target => fanfilmFailed(site.hosts[target.host]));
    if (failed.length) {
        const cookies = await fanfilmCookies();
        for (const target of failed)
            await fanfilmSendOne(target, {cookies: cookies, quiet: true});
    }
}

function fanfilmSaveTargets(targets)
{
    GM_setValue("ff_targets", targets);
}

// The targets sent to (☑).
function fanfilmEnabledTargets()
{
    return fanfilmTargets().filter(target => target.enabled);
}

// Unpair the device of a target on its FanFilm (a signed `/pair/logout` by its old key): True if FanFilm knows it no more (it answered,
// also "not paired"), False with no connection; a target without a key: True (nothing to unpair).
async function fanfilmLogout(target)
{
    if (!target || !target.key || !target.device)
        return true;
    try {
        const answer = await fanfilmRequest(target, 'POST', '/pair/logout');  // no content: no seal (one failing its check too)
        return answer.status === 200 || answer.status === 401;
    } catch (err) {
        return false;
    }
}

// The target a new access of a FanFilm replaces (`fanfilmUpsertTarget()`: of its ID, else of its host), a copy (its old key): undefined none.
function fanfilmOldTarget(info)
{
    const host = fanfilmHostPort(info.host);
    const found = fanfilmTargets().find(t => info.instance && t.id === info.instance) || fanfilmTargets().find(t => fanfilmSameHost(t.host, host));
    return found && {...found};
}

// Add a FanFilm paired by its page (or by a code, a request): the target of the same FanFilm (its ID, else its host) is updated,
// the others are kept (a new address of the same Kodi replaces its old one), but one of its address (another Kodi there before).
function fanfilmUpsertTarget(targets, info)
{
    const host = fanfilmHostPort(info.host);
    let target = targets.find(t => info.instance && t.id === info.instance) || targets.find(t => fanfilmSameHost(t.host, host));
    if (!target) {
        target = {host: host, enabled: true};
        targets.push(target);
    }
    Object.assign(target, {host: host, id: info.instance || target.id, name: info.name || target.name, key: info.key,
                           device: info.device ? info.device.id : target.device, tls: !!info.tls, offset: 0});
    for (let i = targets.length - 1; i >= 0; i--)  // one target of an address: an old one there (another Kodi ID: a new install) gives way
        if (targets[i] !== target && fanfilmSameHost(targets[i].host, host))
            targets.splice(i, 1);
    return targets;
}

// The bytes copied into an array of this script: the sandbox of Tampermonkey in Firefox (`@sandbox DOM`) sees an array or a buffer of
// the page (`TextEncoder`, `crypto`) over Xray, where reading its bytes throws ("Accessing TypedArray data over Xrays ... forbidden").
function fanfilmBytes(data)
{
    return new Uint8Array(new Uint8Array(data));
}

// The UTF-8 bytes of a text (`fanfilmBytes()`).
function fanfilmUtf8(text)
{
    return fanfilmBytes(fanfilmEncoder.encode(text));
}

// Random bytes (an array of this script, never one of the page: see `fanfilmBytes()`).
function fanfilmRandom(size)
{
    const out = new Uint8Array(size);
    crypto.getRandomValues(out);
    return out;
}

function fanfilmHex(buffer)
{
    return Array.from(fanfilmBytes(buffer), b => b.toString(16).padStart(2, '0')).join('');
}

function fanfilmBase64(buffer)
{
    return btoa(String.fromCharCode(...fanfilmBytes(buffer)));
}

function fanfilmFromBase64(text)
{
    return Uint8Array.from(atob(text), ch => ch.charCodeAt(0));
}

function fanfilmFromHex(text)
{
    return Uint8Array.from(text.match(/../g) || [], pair => parseInt(pair, 16));
}

function fanfilmConcat(...parts)
{
    const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

// The 4 bytes of a number, big-endian.
function fanfilmU32(n)
{
    return Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
}

// The WebCrypto of the page: none on a page of http:// (only of a secure one: https), thrown as 'insecure' (`fanfilmFailure()`).
function fanfilmSubtle()
{
    if (typeof crypto === 'undefined' || !crypto.subtle)
        throw new Error('insecure');
    return crypto.subtle;
}

// HMAC-SHA256 of the data by a key (WebCrypto: `fanfilmSubtle()`; an empty key is the zeros of its block, as HMAC pads it).
async function fanfilmHmac(key, data)
{
    const subtle = fanfilmSubtle();
    const imported = await subtle.importKey('raw', key.length ? key : new Uint8Array(32), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
    return fanfilmBytes(await subtle.sign('HMAC', imported, data));
}

// HKDF-SHA256 (RFC 5869), as FanFilm/lib/service/web_crypto.py.
async function fanfilmHkdf(material, salt, info, length = 32)
{
    const prk = await fanfilmHmac(salt, material);
    let out = new Uint8Array(0), block = new Uint8Array(0);
    for (let counter = 1; out.length < length; counter++) {
        block = await fanfilmHmac(prk, fanfilmConcat(block, info, Uint8Array.of(counter)));
        out = fanfilmConcat(out, block);
    }
    return out.slice(0, length);
}

// The key of the device paired by the key of its pairing.
function fanfilmDeviceKey(pairing)
{
    return fanfilmHkdf(pairing, new Uint8Array(0), fanfilmUtf8('device'));
}

async function fanfilmSealKeys(key)
{
    const none = new Uint8Array(0);
    return [await fanfilmHkdf(key, none, fanfilmUtf8('seal enc')), await fanfilmHkdf(key, none, fanfilmUtf8('seal mac'))];
}

// The stream of a seal: HMAC-SHA256 of the nonce and of the number of the block (4 bytes, big-endian).
async function fanfilmStream(key, nonce, size)
{
    const out = new Uint8Array(Math.ceil(size / fanfilmBlockSize) * fanfilmBlockSize);
    for (let number = 0; number * fanfilmBlockSize < size; number++) {
        out.set(await fanfilmHmac(key, fanfilmConcat(nonce, fanfilmU32(number))), number * fanfilmBlockSize);
    }
    return out.slice(0, size);
}

function fanfilmTag(key, direction, binding, nonce, sealed)
{
    return fanfilmHmac(key, fanfilmConcat(fanfilmUtf8(direction), fanfilmU32(binding.length), binding, nonce, sealed));
}

// The seal of the data by the key, bound to the binding and the direction ('req', 'res'): base64 of nonce, ciphertext, tag
// (FanFilm/lib/service/web_crypto.py: a listener of the network never reads the cookies).
async function fanfilmSeal(key, data, binding, direction, nonce)
{
    const [enc, mac] = await fanfilmSealKeys(key);
    nonce = nonce || fanfilmRandom(fanfilmNonceSize);
    const stream = await fanfilmStream(enc, nonce, data.length);
    const sealed = data.map((byte, i) => byte ^ stream[i]);
    return fanfilmBase64(fanfilmConcat(nonce, sealed, await fanfilmTag(mac, direction, binding, nonce, sealed)));
}

// The data of a seal; a broken one (or of another key, binding, direction): an error.
async function fanfilmUnseal(key, text, binding, direction)
{
    const raw = fanfilmFromBase64(text);
    if (raw.length < fanfilmNonceSize + fanfilmTagSize) {
        throw new Error('broken seal');
    }
    const nonce = raw.slice(0, fanfilmNonceSize), sealed = raw.slice(fanfilmNonceSize, raw.length - fanfilmTagSize);
    const got = raw.slice(raw.length - fanfilmTagSize);
    const [enc, mac] = await fanfilmSealKeys(key);
    const want = await fanfilmTag(mac, direction, binding, nonce, sealed);
    if (got.length !== want.length || got.reduce((diff, byte, i) => diff | (byte ^ want[i]), 0) !== 0) {
        throw new Error('broken seal');
    }
    const stream = await fanfilmStream(enc, nonce, sealed.length);
    return sealed.map((byte, i) => byte ^ stream[i]);
}

// The time of a signature: seconds with a random end (two requests of one second are never signed alike).
function fanfilmStamp(offset)
{
    const [high, low] = fanfilmRandom(2);
    return `${(Date.now() / 1000 + (offset || 0)).toFixed(3)}${String(((high << 8) | low) % 1000).padStart(3, '0')}`;
}

// The signature of a request (FanFilm/lib/service/web_auth.py: request_signature): HMAC-SHA256 by the key of the device (hex) of
// "<METHOD>\n<path>\n<time>\n<SHA-256 of the body, hex>" - the key itself never goes over the network.
async function fanfilmSignature(key, method, path, stamp, body)
{
    const bodyHash = fanfilmHex(await fanfilmSubtle().digest('SHA-256', fanfilmUtf8(body || '')));
    return fanfilmBase64(await fanfilmHmac(fanfilmFromHex(key), fanfilmUtf8(`${method.toUpperCase()}\n${path}\n${stamp}\n${bodyHash}`)));
}

// A new key agreement of a pairing with a FanFilm (X25519): its ID and the key of its seals; an error (its `status`) if refused.
async function fanfilmAgree(host)
{
    const secret = fanfilmRandom(32);
    const own = fanfilmNacl.scalarMult.base(secret);
    const answer = await fanfilmRequest({host: host}, "POST", "/pair/key", {key: fanfilmBase64(own)}, true, null, fanfilmAskTimeout);
    if (answer.status !== 200) {
        const error = new Error(`key agreement: ${answer.status}`);
        error.status = answer.status;
        error.json = answer.json;
        throw error;
    }
    return {sid: answer.json.sid, key: await fanfilmPairingKey(secret, own, fanfilmFromBase64(answer.json.key), answer.json.sid)};
}

// The key of the seals of a pairing: HKDF of X25519 of the own secret and the key of FanFilm, salted by the transcript (both public keys,
// the ID of the agreement); a key of FanFilm of no agreement (zero of X25519): an error.
async function fanfilmPairingKey(secret, own, server, sid)
{
    const shared = fanfilmNacl.scalarMult(secret, server);
    if (!shared.some(byte => byte)) {
        throw new Error('no key agreement');
    }
    return fanfilmHkdf(shared, fanfilmConcat(own, server, fanfilmUtf8(sid)), fanfilmUtf8('pair'));
}

// A request to a FanFilm: {status, json}. A paired target signs it and seals its content and answer by the key of its device; a request
// of a pairing (`agreement`) seals them by the key of its agreement. A refused time of the signature corrects the clock once. Failed: its
// error, the answer of `GM.xmlHttpRequest` too (`fanfilmFailure()`).
async function fanfilmRequest(target, method, path, data, retry = true, agreement = null, timeout = fanfilmTimeout)
{
    let body = data === undefined ? '' : JSON.stringify(data);
    const headers = {};
    let key = null, binding = null, answerBinding = null, stamp = null;
    if (target.key) {
        key = fanfilmFromHex(target.key);
        stamp = fanfilmStamp(target.offset);
        binding = fanfilmUtf8(`${method.toUpperCase()}\n${path}\n${stamp}`);
    } else if (agreement) {
        key = agreement.key;
        binding = answerBinding = fanfilmUtf8(`${method.toUpperCase()}\n${path}\n${agreement.sid}`);
        headers["X-FF-Pair"] = agreement.sid;
    }
    if (data !== undefined) {
        headers["Content-Type"] = "application/json;charset=UTF-8";
        if (key) {
            body = JSON.stringify({sealed: await fanfilmSeal(key, fanfilmUtf8(body), binding, 'req')});
        }
    }
    if (target.key) {
        const signature = await fanfilmSignature(target.key, method, path, stamp, body);
        Object.assign(headers, {"X-FF-Device": target.device, "X-FF-Time": stamp, "X-FF-Signature": signature});
        answerBinding = fanfilmUtf8(signature);
    }
    const response = await new Promise((resolve, reject) => {
        GM.xmlHttpRequest({
            method: method, url: `${target.tls ? 'https' : 'http'}://${target.host}${path}`, headers: headers,
            ...(data === undefined ? {} : {data: body}), onload: resolve, onerror: reject,
            ontimeout: () => reject(new Error('timeout')), timeout: timeout,  // a Kodi hanging: no answer
        });
    });
    if (!response.status) {  // no answer (the browser or Tampermonkey did not let it through): no connection, not a refusal of FanFilm
        throw new Error('no connection');
    }
    let json = null;
    try {
        json = JSON.parse(response.responseText);
    } catch (e) {
        json = null;
    }
    if (json && key && typeof json.sealed === 'string') {
        json = JSON.parse(new TextDecoder().decode(await fanfilmUnseal(key, json.sealed, answerBinding, 'res')));
    } else if (json && key && response.status >= 200 && response.status < 300) {  // FanFilm seals every answer of a key
        throw new Error('answer not sealed');
    } else if (key && response.status === 400 && json && json.error === 'seal') {  // Kodi did not open its content
        throw new Error('seal');
    }
    if (response.status === 401 && json && json.error === 'time' && retry) {
        const targets = fanfilmTargets();
        const stored = targets.find(t => t.host === target.host);
        target.offset = json.time - Date.now() / 1000;
        if (stored) {
            stored.offset = target.offset;
            fanfilmSaveTargets(targets);
        }
        return fanfilmRequest(target, method, path, data, false, agreement, timeout);
    }
    return {status: response.status, json: json};
}

// The results of the last sendings by the hosts of the targets: {status ('success', 'error', 'locked', 'seal', 'blocked', 'blocked-always', 'script'),
// time, key (of the access then), error (the message of an error of the script)}.
function fanfilmLasts()
{
    return GM_getValue('ff_last', {});
}

// Remember the result of the last sending to a target (its status in the list; '' forgotten: removed). A result of another access (a
// pairing since, its access forgotten: another key) is none.
function fanfilmSetLast(target, status, error = '')
{
    const lasts = fanfilmLasts();
    if (status)
        lasts[target.host] = {status: status, time: Date.now(), key: target.key || '', ...(error ? {error: error} : {})};
    else
        delete lasts[target.host];
    GM_setValue('ff_last', lasts);
}

// Show a message in the status (`keep`: until the next one - a waiting, the result of a pairing; else hidden after 4 s). One of a sending
// in the background (`auto`) only in an empty status or over its own: a message of the user (a refusal, the code of a pairing) stays.
function fanfilmMessage(cls, msg, keep = cls === 'sending', auto = false)
{
    const ffStatus = fanfilmRoot.getElementById("ff-status");
    if (auto && ffStatus.textContent && !fanfilmMessageAuto)
        return;
    fanfilmMessageAuto = auto && !!msg;
    // Set message and class (type)
    ffStatus.textContent = msg;
    ffStatus.className = cls || '';
    // Clear active message timer
    if (fanfilmMessageTimer) {
        clearTimeout(fanfilmMessageTimer);
        fanfilmMessageTimer = null;
    }
    if (!keep) {
        fanfilmMessageTimer = setTimeout(() => {
            ffStatus.textContent = '';
            ffStatus.className = '';
            fanfilmMessageAuto = false;
        }, fanfilmMessageHideInterval);
    }
}

function fanfilmUpdateStatus() {
    const completed = Object.keys(fanfilmSendResults).length;

    if (completed < fanfilmTotalHosts) {
        return;
    }

    const results = Object.values(fanfilmSendResults);
    const successes = results.filter(result => result === 'success').length;
    const errors = results.length - successes;
    const told = fanfilmUserStatuses.find(result => results.includes(result));

    const note = fanfilmPairedNote ? `${fanfilmPairedNote}. ` : '';
    const message = (cls, icon, msg) => fanfilmMessage(cls, `${icon} ${note}${msg}`, !!note, !fanfilmSendByUser);
    if (successes > 0 && errors === 0 && fanfilmSendWarning) {
        message('partial', '⚠️', fanfilmSendWarning);  // sent, but nothing usable (e.g. IMDb without at-main)
    } else if (successes > 0 && errors === 0) {
        message('success', '✅', T('Sent to Kodi'));
    } else if (errors > 0 && successes === 0) {
        message('error', '❌', told ? fanfilmFailureText(told) : fanfilmSendError ? fanfilmFailureText('script', fanfilmSendError) : T('Sending error!'));
    } else {
        message('partial', '⚠️', T('Sent: {done}/{all}', {done: successes, all: fanfilmTotalHosts}));
    }

    fanfilmSendResults = {};
    fanfilmTotalHosts = 0;
    fanfilmSendWarning = '';
    fanfilmSendError = '';
    fanfilmSendByUser = false;
    fanfilmPairedNote = '';
}

function fanfilmLoadSites(host) {
    let sites = GM_getValue('ff_sites', {});
    let site = sites[location.hostname]
    if (!site) {
        sites[location.hostname] = site = {
            hosts: {},
        }
    }
    let host_data = null;
    if (host) {
        host_data = site.hosts[host];
        if(!host_data) {
            site.hosts[host] = host_data = {
                timestamp: 0,
                cookies: 0,
                status: '',
            }
        }
    }
    return [sites, site, host_data]
}

async function fanfilmCookies(options)
{
    // Pobranie cookies
    let cookies = await GM.cookie.list({url: location.hostname, partitionKey: {}});
    if (!options) {
        options = {}
    }
    let data = {
        host: location.hostname,
        user_agent: navigator.userAgent,
        cookies: cookies,
    };
    // console.log("[FanFilm] Zebrane dane:", data);
    return data
}

// __NEXT_DATA__ ma prawdziwe id (`ur#######`) - adres `p.xxxxxxxx` z paska to tylko kosmetyka,
// której nie przyjmuje API.
function fanfilmExtractImdbUser()
{
    if (!location.hostname.endsWith('imdb.com')) {
        return null;
    }
    try {
        const el = document.getElementById('__NEXT_DATA__');
        const pageProps = el && JSON.parse(el.textContent)?.props?.pageProps;
        const id = pageProps?.userId;
        if (!/^ur\d+$/.test(id)) {
            return null;
        }
        const nick = pageProps?.userNickName?.value || id;
        return {id, nick};
    } catch (e) {
        return null;
    }
}

// Leci przez /cookies (jak reszta ciasteczek) na każdą skonfigurowaną instancję Kodi - tam,
// zgodnie z const.py (web_server.cookies['www.imdb.com'][':imdb_user_id']) FanFilm tworzy publiczne
// konto IMDb tego użytkownika (istniejące zostaje).
async function fanfilmAddImdbUser(urId)
{
    const targets = fanfilmEnabledTargets();
    if (!targets.length) {
        fanfilmMessage('error', `❌ ${T('No host set up!')}`);
        return;
    }
    // Pełny fanfilmCookies() (nie tylko {host, imdb_user_id}!) - inaczej pusta lista ciasteczek
    // wyzerowałaby przy okazji imdb.at-main (ten sam wpis 'www.imdb.com' obsługuje oba pola).
    const data = {...await fanfilmCookies(), imdb_user_id: urId};
    const send = async (target) => {
        const answer = await fanfilmRequest(target, "POST", "/cookies", data);
        if (answer.status !== 200) {
            throw new Error(`HTTP ${answer.status}`);
        }
    };
    const results = await Promise.allSettled(targets.map(send));
    results.forEach((r, i) => {
        if (r.status === 'rejected') {
            console.error(`[FanFilm] Adding the IMDb account (${targets[i].host}):`, r.reason);
        }
    });
    const errors = results.filter(r => r.status === 'rejected').length;
    const hosts = targets;
    if (errors === hosts.length) {
        fanfilmMessage('error', `❌ ${T('Sending error!')}`);
    } else if (errors > 0) {
        fanfilmMessage('partial', `⚠️ ${T('Sent: {done}/{all}', {done: hosts.length - errors, all: hosts.length})}`);
    } else {
        fanfilmMessage('success', `✅ ${T('Sent to Kodi')}`);
    }
}

async function fanfilmSendOne(target, options)
{
    const host = target.host;
    if (!options) {
        options = {};
    }
    const cookies = options.cookies ? options.cookies : await fanfilmCookies(options);
    const hash = toHash(cookies);

    let [sites, site, site_host] = fanfilmLoadSites(host);
    site_host.cookies_hash = hash;
    site_host.timestamp = Date.now();
    GM_setValue('ff_sites', sites);

    // Post cookies to FanFilm plugin
    let data = { ...cookies, forced_by_user: options.forced_by_user ? true : false};
    console.log(`[FanFilm] Sending to ${host}:`, data);
    let status = 'error', error = '';
    try {
        const answer = await fanfilmRequest(target, "POST", "/cookies", data, true, null, options.forced_by_user ? fanfilmAskTimeout : fanfilmTimeout);
        console.log(`[FanFilm] Answer of ${host}:`, answer);
        if (answer.status === 200) {
            status = 'success';
            if (answer.json && answer.json.warning) {
                fanfilmSendWarning = answer.json.warning;  // FanFilm says why the data is not usable
            }
        } else if (answer.status === 401 || answer.status === 403) {
            status = 'locked';  // not paired (or no scope of the cookies): "Connect"
        }
    } catch (err) {
        console.error(`[FanFilm] Sending to ${host}:`, err);
        const failure = fanfilmFailure(err);
        status = failure === 'no-answer' ? 'error' : failure;  // blocked by Tampermonkey, an error of the script: told, "Try again"; a page of http://
        error = failure === 'script' ? err.message : '';
    }
    if (status === 'success' && !fanfilmTextsRead)
        fanfilmLoadTexts(target, true);  // the texts of this Kodi again, once a page (another language, a newer FanFilm)
    if (!options.quiet) {  // a sending again in the background (`fanfilmRecheck()`): only its row and its status
        fanfilmSendResults[host] = status === 'locked' ? 'error' : status;
        fanfilmSendError = error || fanfilmSendError;
        fanfilmSendByUser = fanfilmSendByUser || !!options.forced_by_user;  // one of the user among the results: they cover its "Sending…"
        fanfilmUpdateStatus();
    }
    [sites, site, site_host] = fanfilmLoadSites(host);
    if (status === 'insecure') {  // of this page, not of the target: its row as it was, the cookies sent by a page of https://
        fanfilmInsecure = true;
        site_host.cookies_hash = null;
    } else {
        fanfilmSetLast(target, status, error);
        site_host.status = status;
    }
    GM_setValue('ff_sites', sites);
    fanfilmRenderTargets();
}

async function fanfilmSendToAll(options)
{
    if (!options) {
        options = {};
    }
    if (!options.cookies) {
        options.cookies = await fanfilmCookies(options);
    }
    const enabled = fanfilmEnabledTargets();
    const auto = !options.forced_by_user;  // a change of the cookies, not the user: its messages never cover another one
    if (!enabled.length) {
        fanfilmPairedNote = '';
        fanfilmMessage('error', `❌ ${T('No host set up!')}`, false, auto);
        return;
    }
    const sites = fanfilmLoadSites()[1].hosts;
    const hosts = auto ? enabled.filter(target => !fanfilmWaitsForUser(sites[target.host])) : enabled;  // refused: "Try again" of the user
    if (!hosts.length)
        return;

    // Reset wyników i ustaw liczbę hostów
    fanfilmSendResults = {};
    fanfilmTotalHosts = hosts.length;

    if (hosts.length > 1) {
        fanfilmMessage('sending', `⏳ ${T('Sending to {n} servers…', {n: hosts.length})}`, true, auto);
    } else {
        fanfilmMessage('sending', `⏳ ${T('Sending…')}`, true, auto);
    }

    for(const target of hosts) {
        fanfilmSendOne(target, options);
    }
}

// --- the list of the targets in the widget, the pairing with a Kodi ---

// The status of the last sending to a target ('' not sent yet).
function fanfilmLastStatus(target)
{
    const last = target && fanfilmLasts()[target.host];
    return last && last.key === (target.key || '') ? last.status : '';
}

// The icon of the status of the last sending to a target (also without a key: the Kodi of this computer takes the cookies of its browser).
function fanfilmStatusIcon(status)
{
    return {success: '✅', error: '❌', script: '❌', insecure: '⚠️', locked: '🔒', seal: '⚠️', blocked: '🚫', 'blocked-always': '🚫'}[status] || '·';
}

// Draw the list of the targets (☑ sent to, name or host, status, "Połącz" without access, ✕ removed).
function fanfilmRenderTargets()
{
    const list = fanfilmRoot && fanfilmRoot.getElementById("ff-targets");
    const active = fanfilmRoot && fanfilmRoot.activeElement;
    if (!list || (active && active.tagName === 'INPUT' && list.contains(active))) {  // a checkbox in use kept; a clicked button (✕) is not
        return;
    }
    list.textContent = '';
    const targets = fanfilmTargets();
    fanfilmRoot.getElementById("ff-targets-label").style.display = targets.length ? '' : 'none';
    targets.forEach((target, index) => {
        const row = document.createElement('div');
        row.className = 'ff-target';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.checked = !!target.enabled;
        check.title = T('Send to this Kodi');
        check.addEventListener('change', () => fanfilmChangeTarget(index, t => { t.enabled = check.checked; }));
        const name = document.createElement('span');  // the name shortened, the address always whole (its last part tells it)
        name.className = 'ff-name';
        name.textContent = target.name || '';
        name.title = target.name || '';
        const address = document.createElement('span');
        address.className = 'ff-address';
        address.textContent = fanfilmHostLabel(target.host);
        address.title = target.host;
        const last = fanfilmLastStatus(target);
        const status = document.createElement('span');
        status.textContent = fanfilmStatusIcon(last);
        status.title = last === 'locked' ? T('No access - connect with Kodi')
                                         : fanfilmFailureText(last === 'error' ? 'no-answer' : last, (fanfilmLasts()[target.host] || {}).error);
        row.append(check, ...(target.name ? [name] : []), address, status);
        if (fanfilmPairStatuses.includes(last)) {  // no access (not paired, or removed in Kodi), a failed check: a new pairing
            const pair = document.createElement('button');
            pair.className = 'ff-small';
            pair.textContent = T('Connect');
            pair.addEventListener('click', () => fanfilmConnect(target.host));
            row.append(pair);
        } else if (fanfilmFailureText(last)) {  // blocked by Tampermonkey, an error of the script: sent again as by the user (its question waits long)
            const retry = document.createElement('button');
            retry.className = 'ff-small';
            retry.textContent = T('Try again');
            retry.addEventListener('click', () => fanfilmSendOne(target, {forced_by_user: true}));
            row.append(retry);
        }
        const remove = document.createElement('button');
        remove.className = 'ff-small ff-remove';
        remove.textContent = '✕';
        remove.title = T('Remove from the list (and disconnect in Kodi)');
        remove.addEventListener('click', () => fanfilmRemoveTarget(index));
        row.append(remove);
        list.append(row);
    });
}

// Change a target of the list (`change` null: removed), save, draw again.
function fanfilmChangeTarget(index, change)
{
    const targets = fanfilmTargets();
    if (change === null) {
        targets.splice(index, 1);
    } else if (targets[index]) {
        change(targets[index]);
    }
    fanfilmSaveTargets(targets);
    fanfilmRenderTargets();
}

// Remove a target: gone from the list at once, its device unpaired on its FanFilm after (no connection: the Kodi list keeps it - told);
// a paired one kept on a page of http:// (its unpairing can not be signed: the site by https:// told).
async function fanfilmRemoveTarget(index)
{
    const target = fanfilmTargets()[index];
    if (target && target.key) {
        try {
            fanfilmSubtle();
        } catch (err) {
            fanfilmMessage('error', `❌ ${fanfilmErrorText(err)}`);
            return;
        }
    }
    fanfilmChangeTarget(index, null);
    if (target)
        fanfilmSetLast(target, '');
    const unpaired = await fanfilmLogout(target);
    if (!unpaired) {
        fanfilmMessage('partial', `⚠️ ${T('Kodi does not answer: remove this device in Kodi too (Web server → Paired devices)')}`);
    }
}

// Connect to a Kodi (the address field, "Connect" of a row): one of the list not refused is only sent to (☑; a refusal shows "Connect"),
// another one is asked for access at once - in its language (`/texts` needs no pairing); its target is added when approved (`fanfilmPaired()`).
async function fanfilmConnect(host)
{
    host = fanfilmHostPort(host);
    const index = fanfilmTargets().findIndex(t => t.host === host);
    const target = fanfilmTargets()[index];
    if (target && !fanfilmPairStatuses.includes(fanfilmLastStatus(target))) {
        fanfilmHidePairing();
        fanfilmRoot.getElementById("ff-add").value = '';
        fanfilmUpdateButtons();
        fanfilmChangeTarget(index, t => { t.enabled = true; });
        fanfilmSendToAll({forced_by_user: true});
        return;
    }
    fanfilmShowPairing(host, !target);
    const answer = await fanfilmLoadTexts(target || {host: host}, true, fanfilmAskTimeout);
    if (fanfilmPairing.host !== host)  // cancelled meanwhile
        return;
    if (!answer || answer.failure) {  // no connection (a typo, Kodi off, blocked by Tampermonkey): told at once, no request waiting for it again
        fanfilmMessage('error', `❌ ${answer && answer.failure ? fanfilmErrorText(answer.failure) : fanfilmFailureText('no-answer')}`);
        fanfilmHidePairing();
        return;
    }
    fanfilmPairByRequest();
}

// "Connect" of the address field.
function fanfilmConnectField()
{
    const input = fanfilmRoot.getElementById("ff-add");
    if (input.value.trim()) {
        input.blur();
        fanfilmConnect(input.value);  // the address kept in the field until connected (a typo corrected)
    }
}

// The pairing of a target: a code shown by Kodi, or a request (its QR code scanned by a phone of the owner, or approved in Kodi).
var fanfilmPairing = {host: '', request: null};

// The panel of a pairing shown ("Send" hidden meanwhile; the code from the TV behind its link).
function fanfilmShowPairing(host, ask = false)
{
    if (fanfilmPairing.request) {
        fanfilmPairing.request.stopped = true;
    }
    fanfilmPairing = {host: host, request: null};
    fanfilmPanelTexts();  // the address in the text
    fanfilmRoot.getElementById("ff-pair-qr").style.display = 'none';
    fanfilmRoot.getElementById("ff-pair-code-box").style.display = 'none';
    fanfilmRoot.getElementById("ff-pair").style.display = 'block';
    fanfilmRoot.getElementById("ff-send").style.display = 'none';
    // a new address (`ask`): Tampermonkey asks for it in its tab first
    fanfilmMessage('sending', `⏳ ${T('Asking Kodi for access…')}${ask ? ` ${T('Tampermonkey may ask in a new tab: choose “Always allow”.')}` : ''}`);
}

// A request withdrawn (its window in Kodi gone): no answer needed, no connection told nowhere.
function fanfilmWithdraw(host, req)
{
    GM.xmlHttpRequest({method: "POST", url: `http://${host}/pair/request/${req.id}/cancel?poll=${encodeURIComponent(req.poll)}`, onerror: () => {}});
}

// "Cancel" of a pairing: the request withdrawn (its window in Kodi gone), the panel and its waiting message gone.
function fanfilmCancelPairing()
{
    const req = fanfilmPairing.request;
    if (req && req.id) {
        fanfilmWithdraw(fanfilmPairing.host, req);
    }
    fanfilmHidePairing();
    fanfilmMessage('', '');
}

function fanfilmHidePairing()
{
    if (fanfilmPairing.request) {
        fanfilmPairing.request.stopped = true;
    }
    fanfilmPairing = {host: '', request: null};
    fanfilmRoot.getElementById("ff-pair").style.display = 'none';
    fanfilmRoot.getElementById("ff-send").style.display = '';
}

// A paired FanFilm: its access kept in the list (the old access of the same FanFilm unpaired there: no pile of devices).
async function fanfilmPaired(host, answer)
{
    const old = fanfilmOldTarget({...answer, host: host});
    const targets = fanfilmUpsertTarget(fanfilmTargets(), {...answer, host: host});
    targets.find(target => target.host === fanfilmHostPort(host)).enabled = true;  // connected here: sent to
    fanfilmSaveTargets(targets);
    if (old && old.device !== (answer.device && answer.device.id))
        fanfilmLogout(old);
    fanfilmHidePairing();
    fanfilmRoot.getElementById("ff-add").value = '';
    fanfilmUpdateButtons();
    fanfilmRenderTargets();
    fanfilmPairedNote = T('Connected to {name}', {name: answer.name || fanfilmHostLabel(host)});  // shown with the result of the sending
    fanfilmLoadTexts(fanfilmTargets().find(target => target.host === host), true);  // the language of this Kodi
    fanfilmSendToAll({forced_by_user: true});
}

// The time of the seconds till a try can pass ("45 s", "2 min").
function fanfilmRetryTime(seconds)
{
    return seconds < 60 ? T('{n} s', {n: seconds}) : T('{n} min', {n: Math.ceil(seconds / 60)});
}

// The failure of a request (its rejection, `fanfilmRequest()`): 'insecure' (a page of http://: no WebCrypto, `fanfilmSubtle()`, the
// request is not signed), 'blocked' by Tampermonkey (its answer without a status and an URL: the
// address not allowed in its tab - ignored, forbidden once), 'blocked-always' (forbidden for good, not in `@connect`), else 'no-answer'
// (a Kodi off, a wrong address, a Kodi hanging), 'seal' (a failed check of the connection: `fanfilmCheckErrors`), 'script' (an error of this
// script: its message told).
function fanfilmFailure(err)
{
    if (err && typeof err.status !== 'number' && err.message === 'insecure')
        return 'insecure';
    if (err && typeof err.status !== 'number' && fanfilmCheckErrors.includes(err.message))
        return 'seal';
    if (err && typeof err.status !== 'number' && typeof err.message === 'string' && !['timeout', 'no connection'].includes(err.message))
        return 'script';
    if (!err || typeof err.status !== 'number' || err.status !== 0 || err.finalUrl)
        return 'no-answer';
    return /not permitted|permanently|@connect list/.test(err.error || '') ? 'blocked-always' : 'blocked';
}

// The message of a failure (`fanfilmFailure()`; `error`: the message of an error of the script); '' none (another status).
function fanfilmFailureText(failure, error = '')
{
    return {
        'no-answer': T('Kodi does not answer'),
        insecure: T('Open the site by https:// - the script does not work on http://'),
        script: T('Script error: {error}', {error: error}),
        seal: T('The connection with Kodi failed its check: click Connect to pair again.'),
        blocked: T('Tampermonkey blocked the connection with Kodi.'),
        'blocked-always': T('Tampermonkey blocks this address: allow it in the script settings (XHR security).'),
    }[failure] || '';
}

// The message of a failed request: blocked by Tampermonkey (`fanfilmFailure()`), else refused (`fanfilmRefusal()`).
function fanfilmErrorText(err)
{
    const failure = fanfilmFailure(err);
    return failure === 'no-answer' ? fanfilmRefusal(err && err.status, err && err.json) : fanfilmFailureText(failure, err.message);
}

// The message of a refused (`status`: 429 too many tries, a rejected address lately, 503 too many waiting - `json`: its `error`, the seconds
// till a try can pass `retry`, none from an older FanFilm; another refusal) or failed (no status) request; `fallback`: of another refusal.
function fanfilmRefusal(status, json, fallback = T('Kodi did not accept the request'))
{
    const retry = json && json.retry;
    if (!status) {
        return T('Kodi does not answer');
    }
    if (!retry) {
        return status === 429 ? T('Too many failed attempts, try later') : fallback;
    }
    const time = fanfilmRetryTime(retry);
    if (json.error === 'rejected lately') {
        return T('Kodi rejected a request from this address. You can send the next one in {time}.', {time: time});
    }
    if (json.error === 'too many waiting') {
        return T('Too many requests wait in Kodi. Try again in {time}.', {time: time});
    }
    return T('Too many failed attempts. Try again in {time}.', {time: time});
}

// The name of this script in the paired devices of a Kodi (in its language: the texts read before a pairing).
function fanfilmDeviceName()
{
    return T('FanFilm script ({site})', {site: location.hostname});
}

// The length of a pairing code (letters and digits; FanFilm: `CODE_LENGTH`, lib/service/web_auth.py).
const fanfilmCodeLength = 8;

// The buttons sure to fail disabled: "Connect" of no address, "Connect with the code" of no whole code (its other characters skipped as
// FanFilm does).
function fanfilmUpdateButtons()
{
    fanfilmRoot.getElementById("ff-add-button").disabled = !fanfilmRoot.getElementById("ff-add").value.trim();
    fanfilmRoot.getElementById("ff-pair-code-button").disabled =
        fanfilmRoot.getElementById("ff-pair-code").value.replace(/[^0-9a-z]/gi, '').length !== fanfilmCodeLength;
}

async function fanfilmPairByCode()
{
    const host = fanfilmPairing.host;
    const code = fanfilmRoot.getElementById("ff-pair-code").value.trim();
    try {
        const agreement = await fanfilmAgree(host);
        const answer = await fanfilmRequest({host: host}, "POST", "/pair/code", {code: code, client: 'script', name: fanfilmDeviceName()},
                                            true, agreement, fanfilmAskTimeout);
        if (answer.status === 200) {
            fanfilmRoot.getElementById("ff-pair-code").value = '';
            fanfilmUpdateButtons();
            fanfilmPaired(host, {...answer.json, key: fanfilmHex(await fanfilmDeviceKey(agreement.key))});
        } else {
            fanfilmMessage('error', `❌ ${fanfilmRefusal(answer.status, answer.json, T('Wrong or expired code'))}`);
        }
    } catch (err) {
        fanfilmMessage('error', `❌ ${fanfilmErrorText(err)}`);
    }
}

async function fanfilmPairByRequest()
{
    const host = fanfilmPairing.host;
    if (fanfilmPairing.request) {
        fanfilmPairing.request.stopped = true;  // a new request ends the one before (Kodi replaces it too)
    }
    const req = fanfilmPairing.request = {stopped: false};
    const current = () => !req.stopped && fanfilmPairing.request === req;  // an older request never touches the widget
    try {
        const agreement = await fanfilmAgree(host);
        const answer = await fanfilmRequest({host: host}, "POST", "/pair/request", {client: 'script', name: fanfilmDeviceName()},
                                            true, agreement, fanfilmAskTimeout);
        if (!current()) {
            if (req.stopped && answer.status === 200 && answer.json && answer.json.id) {
                fanfilmWithdraw(host, answer.json);  // ended (cancelled, replaced) before Kodi told its ID: withdrawn now
            }
            return;
        }
        if (answer.status !== 200) {
            console.error('[FanFilm] Pairing request:', answer.status, answer.json);
            fanfilmMessage('error', `❌ ${fanfilmRefusal(answer.status, answer.json)}`);
            fanfilmHidePairing();
            return;
        }
        Object.assign(req, answer.json);
        const poll = encodeURIComponent(req.poll);
        const svg = await new Promise((resolve, reject) => GM.xmlHttpRequest({
            method: "GET", url: `http://${host}/pair/request/${req.id}/qr.svg?poll=${poll}`, onload: resolve, onerror: reject}));
        if (!current()) {
            return;
        }
        fanfilmRoot.getElementById("ff-pair-img").src = 'data:image/svg+xml;base64,' + btoa(svg.responseText);
        fanfilmRoot.getElementById("ff-pair-match").textContent = req.match;
        fanfilmRoot.getElementById("ff-pair-qr").style.display = 'block';
        fanfilmMessage('sending', `⏳ ${T('Approve the request in Kodi (code {match})', {match: req.match})}`);
        while (current()) {
            const wait = await fanfilmRequest({host: host}, "GET", `/pair/request/${req.id}?poll=${poll}`, undefined, true, agreement);
            if (!current()) {
                return;
            }
            const state = wait.json && wait.json.state;
            if (state === 'approved') {
                fanfilmPaired(host, {...wait.json, key: fanfilmHex(await fanfilmDeviceKey(agreement.key))});
                return;
            }
            if (state !== 'waiting') {
                const retry = state === 'rejected' && wait.json.retry;  // the next request of this address refused till then
                fanfilmMessage('error', `❌ ${state === 'rejected' ? T('Request rejected') : T('Request expired')}` +
                               (retry ? ` ${T('You can send the next request in {time}.', {time: fanfilmRetryTime(retry)})}` : ''));
                fanfilmHidePairing();
                return;
            }
        }
    } catch (err) {
        console.error('[FanFilm] Pairing request:', err);
        if (current()) {  // refused (the key agreement: 403, 429) or no answer: the panel gone
            fanfilmMessage('error', `❌ ${fanfilmErrorText(err)}`);
            fanfilmHidePairing();
        }
    }
}

// On the page of the FanFilm web server: the page asks whether this script is here (`fanfilm-ping`) and hands it its access
// (`fanfilm-pair-script`, JSON text: an object crosses the worlds of the page and of the script badly); an access not taken: the event
// cancelled (the page tells it, its device removed).
function fanfilmServerPage()
{
    fanfilmKeptTexts();  // the question in the language of a Kodi known, never of the page asking
    window.addEventListener('fanfilm-ping', () => {
        // from the document (bubbling to the window of the page): the window of a sandbox of the script dispatches no event to the page
        document.dispatchEvent(new CustomEvent('fanfilm-pong', {detail: JSON.stringify({version: GM_info.script.version}), bubbles: true}));
    });
    window.addEventListener('fanfilm-pair-script', (e) => {
        if (!fanfilmTakeAccess(e.detail))
            e.preventDefault();
    });
}

// The access handed by the page (`detail`: JSON text) taken: only on a page of a home address (`fanfilmHomeHost()`: a page of the internet
// has such a page too) and for its own address (never the one of the event); the cookies going to an address they did not go to (a new Kodi,
// a known one at another address) asked first - a device of the home network may show such a page - except the Kodi of this computer.
// True if taken (the old access of the same FanFilm unpaired there then, no pile of devices).
function fanfilmTakeAccess(detail)
{
    const kind = fanfilmHomeHost(location.hostname);
    if (!kind) {
        console.log('[FanFilm] An access of a page of the internet refused:', location.host);
        return false;
    }
    let info = null;
    try {
        info = JSON.parse(detail);
    } catch (err) {
        console.error('[FanFilm] Wrong data of the connection:', err);
    }
    if (!info || typeof info !== 'object' || typeof info.key !== 'string')
        return false;
    // no character to fake an address in the question (quotes, brackets, controls, the direction of text, line breaks)
    const name = String(info.name || '').replace(/[\p{C}\p{Z}]/gu, ' ').replace(/["“”„«»()]/g, '').trim().slice(0, 40);
    info = {...info, name: name, host: location.host, tls: location.protocol === 'https:'};
    const old = fanfilmOldTarget(info);
    if (kind !== 'loopback' && !(old && fanfilmSameHost(old.host, info.host)) &&
            !confirm(T('From now on send your site logins (cookies) to the Kodi at {host} ("{name}")?', {name: name, host: fanfilmHostLabel(info.host)})))
        return false;
    fanfilmSaveTargets(fanfilmUpsertTarget(fanfilmTargets(), info));
    if (old && old.device !== (info.device && info.device.id))
        fanfilmLogout(old);
    console.log(`[FanFilm] Kodi added: ${name} (${info.host})`);
    return true;
}

// netmirror.gg/tv publishes the bypass OTP code as `const otp = [d,d,d,d,d,d]`
// (plus a commented-out all-zero placeholder before it) - see netmirror.py's
// _fetch_otp_code, which this mirrors so the addon doesn't have to scrape the
// page itself when Cloudflare blocks it. Rides the same /cookies flow as
// cda-hd/zaluknij/filmyonline (const.tune.service.web_server.cookies) - the
// code just goes along as a fake "cookie" named otp_code.
function fanfilmUpdateNetmirrorOtp()
{
    const text = Array.from(document.scripts).map(s => s.textContent).join('\n');
    const matches = [...text.matchAll(/const\s+otp\s*=\s*\[([\d,\s]+)\]/g)];
    const digits = matches.length && matches[matches.length - 1][1].match(/\d/g);
    if (!digits) {
        return false;
    }
    // The code redeems into a single-session usertoken - sending it to every
    // configured host would just have them race to kick each other's session,
    // so only the first (primary) target gets it.
    const target = fanfilmEnabledTargets()[0];
    if (!target) {
        return false;
    }
    const data = {host: 'netmirror.gg', cookies: [{name: 'otp_code', value: digits.join('')}]};
    fanfilmRequest(target, "POST", "/cookies", data).then(
        answer => answer.status === 200 ? fanfilmMessage('success', `✅ ${T('Sent to Kodi')}`) : fanfilmMessage('error', `❌ ${T('No access - connect with Kodi')}`),
        err => fanfilmMessage('error', `❌ ${fanfilmErrorText(err)}`));  // e.g. a page of http://: the site by https://
    return true;
}

// Kod bywa doklejany do strony z opóźnieniem (zasoby, Cloudflare), więc zamiast
// jednorazowego sprawdzenia po stałym czasie - odpytujemy aż się pojawi.
async function fanfilmWaitForNetmirrorOtp(maxAttempts = 20, interval = 500)
{
    for (let i = 0; i < maxAttempts; i++) {
        if (fanfilmUpdateNetmirrorOtp()) {
            return;
        }
        await sleep(interval);
    }
}

// True if the cookies (`hash`) go to a target: changed since the last sending of this site to it (`host_site`: none yet).
function fanfilmShouldSend(host_site, hash)
{
    return !host_site || hash != host_site.cookies_hash;
}

// True if the last sending of the cookies of this site to a target failed (`host_site`; not refused: "Connect", not sent again).
function fanfilmFailed(host_site)
{
    return !!host_site && host_site.status === 'error';
}

// True if the last sending of the cookies of this site to a target waits for the user (`host_site`): refused by Tampermonkey ("Try
// again"), a failed check ("Connect"); not sent in the background.
function fanfilmWaitsForUser(host_site)
{
    return !!host_site && fanfilmUserStatuses.includes(host_site.status);
}

// Send the cookies when they changed for a target sent to.
async function fanfilmUpdate(options)
{
    if (fanfilmInsecure)
        return;  // a page of http://: told once, "Send" tries again
    if (!options) {
        options = {};
    }
    options.data = await fanfilmCookies(options);
    const new_hash = toHash(options.data);
    const [sites, site, host_site] = fanfilmLoadSites();
    let should_send = false;
    for (const target of fanfilmEnabledTargets()) {
        if (!fanfilmWaitsForUser(site.hosts[target.host]) && fanfilmShouldSend(site.hosts[target.host], new_hash)) {
            should_send = true;
            break;
        }
    }
    if (should_send) {
        await fanfilmSendToAll(options);
    }
}

if (typeof module === 'object' && module.exports) {  // the tests (node)
    module.exports = {fanfilmHostPort, fanfilmHostLabel, fanfilmMigrateTargets, fanfilmUpsertTarget, fanfilmSignature, fanfilmForgetOldAccess,
                      fanfilmHkdf, fanfilmDeviceKey, fanfilmPairingKey, fanfilmSeal, fanfilmUnseal, fanfilmStamp, fanfilmLogout,
                      fanfilmLocalTarget, fanfilmStatusIcon, fanfilmRefusal, fanfilmFailure, fanfilmErrorText, fanfilmShouldSend, fanfilmFailed,
                      fanfilmWaitsForUser, fanfilmPairStatuses, fanfilmSubtle, fanfilmSetLast,
                      fanfilmLastStatus, fanfilmTargets, fanfilmHomeHost, fanfilmServerPage};
} else if (fanfilmOnServerPage) {
    fanfilmServerPage();
} else (async function() {
    'use strict';

    // Tworzymy kontener + Shadow DOM
    const container = document.createElement("div");
    document.body.appendChild(container);
    fanfilmRoot = container.attachShadow({ mode: "open" });

    fanfilmRoot.innerHTML = `
      <style>
        #ff-panel {
          position: fixed;
          bottom: 8px;
          right: 8px;
          background: #222;
          color: #fff;
          font-family: Arial, sans-serif;
          font-size: 15px;
          padding: 4px;
          border-radius: 8px;
          border: solid #999 2px;
          box-shadow: 0 0 8px rgba(0,0,0,0.5);
          z-index: 999999;
          width: 200px;
          line-height: 1.4;
        }
        #ff-panel.ff-open {
          width: 320px;  /* open: the addresses and their field whole */
        }
        #ff-header {
          font-weight: bold;
          text-align: center;
          margin-bottom: 4px;
          user-select: none; /* nagłówek nigdy się nie zaznacza */
          display: flex;
          align-items: center;
          position: relative;
        }
        #ff-drag-handle {
          position: absolute;
          cursor: move;
          font-size: 1.1em;
          line-height: 1;
          margin-right: 8px;
          color: #888;
          user-select: none;
          touch-action: none;
          min-width: 1.5em;
        }
        #ff-drag-handle:hover {
          color: #eee;
        }
        #ff-body {
          margin: 12px 8px 8px;
        }
        #ff-title {
          flex: 1;
          cursor: pointer;
        }
        #ff-channel {  /* the mark of the channel: out of the flow, the title stays centered */
          position: absolute;
          right: .5ex;
          font-size: 0.75em;
          font-weight: normal;
          opacity: 0.5;
          pointer-events: none;  /* a click goes to the title */
        }
        label {
          display: block;
          margin-bottom: 2px;
        }
        input {
          all: unset;
          box-sizing: border-box;
          width: 100%;
          padding: 6px;
          margin-bottom: 6px;
          background: #333;
          color: #fff;
          border: 1px solid #555;
          border-radius: 4px;
          font-size: 0.95em;
        }
        button {
          all: unset;
          box-sizing: border-box;
          width: 100%;
          background: #4CAF50;
          text-align: center;
          color: #fff;
          padding: 8px;
          border-radius: 4px;
          font-size: 1em;
          cursor: pointer;
        }
        button:hover {
          filter: brightness(1.25);
        }
        button:disabled {
          opacity: 0.45;
          cursor: default;
          filter: none;
        }
        input::placeholder {
          color: #888;  /* an example, not a value */
        }
        .ff-address {
          flex: 1;  /* right after the name, the rest of the row: the status and the buttons stay at the right */
          white-space: nowrap;
          font-size: 0.9em;
          color: #bbb;
        }
        button:focus-visible {
          outline: 2px solid #fff;
          outline-offset: 1px;
        }
        #ff-targets-head {
          display: flex;  /* the status beside the label: a message adds no line (no label and no message: no height) */
          align-items: baseline;
          gap: 8px;
        }
        #ff-targets-label {
          flex: none;  /* the message is the one wrapped */
        }
        #ff-status {
          flex: 1;  /* a long message (a pairing) wraps in its column */
          font-size: 0.9em;
          text-align: right;
        }
        #ff-panel .info {
          font-size: 85%;
          color: #bbb;
        }
        #ff-status {
            color: #eee;
        }
        #ff-status.sending {
            color: #bbb;
        }
        #ff-status.ok, #ff-status.success {
            color: #4CAF50;
        }
        #ff-status.error {
            color: red;
        }
        #ff-status.partial {
            color: #FFA500;
        }
        .ff-target, .ff-add-row {
          display: flex;
          align-items: center;
          gap: 4px;
          margin-bottom: 4px;
        }
        .ff-target input[type=checkbox] {
          all: revert;
          margin: 0;
        }
        .ff-name {
          min-width: 0;  /* a long name is the one shortened */
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          font-size: 0.9em;
        }
        button.ff-small {
          width: auto;
          padding: 2px 6px;
          font-size: 0.85em;
        }
        button.ff-remove {
          background: #555;
        }
        button.ff-secondary {
          background: #555;
          margin-top: 4px;
        }
        button#ff-pair-code-link {
          display: block;
          width: auto;
          margin: 4px 0;
          padding: 0;
          background: none;
          text-align: left;
          font-size: 85%;
          color: #8cf;
          text-decoration: underline;
        }
        #ff-pair-match {
          display: block;
          margin: 4px 0;
          text-align: center;
          font-size: 2.2em;
          letter-spacing: 0.15em;
          color: #fff;
        }
        .ff-add-row input {
          margin-bottom: 0;
        }
        #ff-pair {
          border-top: 1px solid #555;
          padding-top: 6px;
          margin-bottom: 6px;
        }
        #ff-pair-img {
          display: block;
          width: 120px;
          height: 120px;
          margin: 6px auto;
          background: #fff;
        }
      </style>
      <div id="ff-panel">
        <div id="ff-header">
          <span id="ff-drag-handle">⋮</span>
          <span id="ff-title">⚙️ FanFilm</span>
          <span id="ff-channel"></span>
        </div>
        <div id="ff-body" style="display:none;">
          <div id="ff-targets-head">
            <label id="ff-targets-label"></label>
            <span id="ff-status"></span>
          </div>
          <div id="ff-targets"></div>
          <div class="ff-add-row" style="margin-bottom:6px;">
            <input type="text" id="ff-add">
            <button id="ff-add-button" class="ff-small"></button>
          </div>
          <div id="ff-pair" style="display:none;">
            <div class="info" id="ff-pair-with"></div>
            <div id="ff-pair-qr" style="display:none;">
              <img id="ff-pair-img">
              <div class="info"><span id="ff-pair-scan"></span> <span id="ff-pair-match-label"></span> <b id="ff-pair-match"></b></div>
            </div>
            <button id="ff-pair-code-link"></button>
            <div id="ff-pair-code-box" style="display:none;">
              <div class="info" id="ff-pair-code-where"></div>
              <input type="text" id="ff-pair-code" autocomplete="off">
              <button id="ff-pair-code-button"></button>
            </div>
            <button id="ff-pair-cancel" class="ff-secondary"></button>
          </div>
          <button id="ff-send"></button>
          <div id="ff-imdb-user" style="display:none; margin-top:8px;">
            <button id="ff-imdb-user-add"></button>
          </div>
        </div>
      </div>
    `;

    const ffPanel = fanfilmRoot.getElementById("ff-panel");
    const ffTitle = fanfilmRoot.getElementById("ff-title");
    fanfilmRoot.getElementById("ff-channel").textContent = fanfilmChannel;
    const ffDragHandle = fanfilmRoot.getElementById("ff-drag-handle");
    const ffBody = fanfilmRoot.getElementById("ff-body");
    const ffSend = fanfilmRoot.getElementById("ff-send");
    const ffImdbUser = fanfilmRoot.getElementById("ff-imdb-user");
    const ffImdbUserAdd = fanfilmRoot.getElementById("ff-imdb-user-add");

    const imdbUser = fanfilmExtractImdbUser();
    if (imdbUser) {
        ffImdbUserAdd.dataset.nick = imdbUser.nick;  // its text: `fanfilmPanelTexts()`
        ffImdbUser.style.display = "block";
        ffImdbUserAdd.addEventListener("click", () => fanfilmAddImdbUser(imdbUser.id));
    }

    // the texts kept of a Kodi, none yet: read from the first Kodi of the list (the widget in English until it answers)
    fanfilmKeptTexts();
    fanfilmPanelTexts();

    // Zmienne dla drag&drop
    let isDragging = false, offsetX = 0, offsetY = 0;
    let wasDragged = false; // flaga czy rzeczywiście przeciągano

    // Funkcja pomocnicza do pobierania współrzędnych z różnych typów zdarzeń
    function getEventCoords(e) {
        if (e.touches && e.touches.length > 0) {
            return { x: e.touches[0].clientX, y: e.touches[0].clientY };
        } else if (e.changedTouches && e.changedTouches.length > 0) {
            return { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY };
        } else {
            return { x: e.clientX, y: e.clientY };
        }
    }

    // Panel zawsze w oknie: po rozwinięciu, przeciągnięciu i zmianie rozmiaru okna (np. rozwinięty
    // w dół panel przeciągnięty nisko albo dłuższy napis przycisku konta IMDb).
    function keepInView() {
        const rect = ffPanel.getBoundingClientRect();
        if (rect.bottom > window.innerHeight - 4 || rect.top < 0) {
            ffPanel.style.top = Math.max(4, window.innerHeight - rect.height - 8) + "px";
            ffPanel.style.bottom = "auto";
        }
        if (rect.right > window.innerWidth - 4 || rect.left < 0) {
            ffPanel.style.left = Math.max(4, window.innerWidth - rect.width - 8) + "px";
            ffPanel.style.right = "auto";
        }
    }
    window.addEventListener("resize", keepInView);

    // Rozwijanie/zamykanie po kliknięciu w tytuł (tylko jeśli nie przeciągano)
    ffTitle.addEventListener("click", (e) => {
        // Jeśli właśnie skończono przeciąganie, ignoruj kliknięcie
        if (wasDragged) {
            wasDragged = false;
            return;
        }
        ffBody.style.display = (ffBody.style.display === "none") ? "block" : "none";
        ffPanel.classList.toggle('ff-open', ffBody.style.display !== 'none');
        keepInView();
    });

    // Zwinięcie po kliknięciu poza panelem
    document.addEventListener("click", (e) => {
        if (!container.contains(e.target)) {
            ffBody.style.display = "none";
            ffPanel.classList.remove('ff-open');
        }
    });

    // Funkcja rozpoczynania przeciągania
    function startDragging(e) {
        isDragging = true;
        wasDragged = false;

        const coords = getEventCoords(e);
        const rect = ffPanel.getBoundingClientRect();
        offsetX = coords.x - rect.left;
        offsetY = coords.y - rect.top;

        document.body.style.userSelect = "none";
        e.preventDefault();
    }

    // Funkcja przeciągania
    function doDragging(e) {
        if (!isDragging) {
            return;
        }
        wasDragged = true;
        const coords = getEventCoords(e);
        ffPanel.style.left = (coords.x - offsetX) + "px";
        ffPanel.style.top = (coords.y - offsetY) + "px";
        ffPanel.style.right = 'auto';
        ffPanel.style.bottom = 'auto';
        e.preventDefault();
    }

    // Funkcja kończenia przeciągania
    function stopDragging(e) {
        if (!isDragging) return;
        isDragging = false;
        document.body.style.userSelect = "auto";
        keepInView();
        if (wasDragged) {
            setTimeout(() => {
                wasDragged = false;
            }, 10);
        }
        e.preventDefault();
    }

    // Obsługa zdarzeń dotykowych
    ffDragHandle.addEventListener("touchstart", startDragging, { passive: false });
    document.addEventListener("touchmove", doDragging, { passive: false });
    document.addEventListener("touchend", stopDragging, { passive: false });
    document.addEventListener("touchcancel", stopDragging, { passive: false });

    // Obsługa zdarzeń myszy (zachowana dla kompatybilności z desktopem)
    ffDragHandle.addEventListener("mousedown", startDragging);
    document.addEventListener("mousemove", doDragging);
    document.addEventListener("mouseup", stopDragging);

    // Obsługa zdarzeń pointer (dla kompatybilności z nowszymi przeglądarkami)
    ffDragHandle.addEventListener("pointerdown", startDragging);
    document.addEventListener("pointermove", doDragging);
    document.addEventListener("pointerup", stopDragging);
    document.addEventListener("pointercancel", stopDragging);

    // Obsługa przycisku "Wyślij"
    ffSend.addEventListener("click", () => {
        if (location.hostname === 'netmirror.gg') {
            fanfilmUpdateNetmirrorOtp();
        } else {
            fanfilmSendToAll({forced_by_user: true});
        }
    });

    // Lista Kodi i łączenie
    fanfilmRenderTargets();
    fanfilmRoot.getElementById("ff-add-button").addEventListener("click", fanfilmConnectField);
    fanfilmRoot.getElementById("ff-add").addEventListener("keydown", (e) => { if (e.key === 'Enter') fanfilmConnectField(); });
    fanfilmRoot.getElementById("ff-add").addEventListener("input", fanfilmUpdateButtons);
    fanfilmRoot.getElementById("ff-pair-code").addEventListener("input", fanfilmUpdateButtons);
    fanfilmUpdateButtons();
    fanfilmRoot.getElementById("ff-pair-code-link").addEventListener("click", () => {  // again: hidden
        const box = fanfilmRoot.getElementById("ff-pair-code-box");
        box.style.display = box.style.display === 'none' ? 'block' : 'none';
    });
    fanfilmRoot.getElementById("ff-pair-code-button").addEventListener("click", fanfilmPairByCode);
    fanfilmRoot.getElementById("ff-pair-cancel").addEventListener("click", fanfilmCancelPairing);

    // Aktualizacja listy (gdy inna zakładka zmieni)
    setInterval(fanfilmRenderTargets, 5000);

    // the Kodi of this computer on the list before the first sending (and before the "first Kodi" of netmirror)
    await fanfilmCheckLocal();
    if (location.hostname === 'netmirror.gg') {
        fanfilmWaitForNetmirrorOtp();
    } else {
        await sleep(1000);
        await fanfilmUpdate();
        setInterval(fanfilmUpdate, fanfilmUpdateInterval);  // a change of the cookies sent
        setInterval(fanfilmRecheck, fanfilmRecheckInterval);  // a Kodi started after the page
    }
})();
