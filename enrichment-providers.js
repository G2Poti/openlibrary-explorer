// enrichment-providers.js — isolated secondary API clients (Wikidata SPARQL,
// Google Books and Hardcover GraphQL) plus their config, caches, in-flight
// dedupe, bounded LRU RAM cache, negative-miss TTLs and independent circuit
// breakers.
//
// Strict module DAG: localforage + ./utils.js + ./storage-cache.js
// (safeStorage) + ./network-engine.js (apiTelemetry) ONLY. This module must
// never import app-ui.js, book-features.js, dom.js or main.js.
// No unguarded sessionStorage / top-level fetch (Node smoke-harness safe).
import localforage from 'localforage';
import { normalizeLanguageCode, langMapToAA } from './utils.js';
import { safeStorage } from './storage-cache.js';
import { apiTelemetry } from './network-engine.js';

// ── Tunables ────────────────────────────────────────────────────────────────
const ENRICH_IDB_PREFIX = 'ole_enrich_v1_';
const ENRICH_RAM_MAX = 400;
const ENRICH_RAM_TTL = 30 * 60 * 1000;
const ENRICH_NEG_TTL = 10 * 60 * 1000;
const WD_IDB_TTL = 6 * 60 * 60 * 1000;
const HC_IDB_TTL = 24 * 60 * 60 * 1000;
const WD_BATCH_SIZE = 35;
const GB_ENRICH_CONCURRENCY = 2;
const CB_FALLBACK_MS = 10 * 60 * 1000;
const WD_ENDPOINT = 'https://query.wikidata.org/sparql';
const GB_ENDPOINT = 'https://www.googleapis.com/books/v1/volumes';
const HC_ENDPOINT = 'https://api.hardcover.app/v1/graphql';
const WD_UA = 'OpenLibraryExplorer/1.9 (https://github.com/G2Poti/openlibrary-explorer)';

// ── Contracted storage keys ─────────────────────────────────────────────────
export const PROVIDER_KEY_SEARCH = 'ole_search_provider';
export const PROVIDER_KEY_ENRICHMENT = 'ole_enrichment_enabled';
export const PROVIDER_KEY_WIKIDATA = 'ole_wikidata_trans_enabled';
export const PROVIDER_KEY_GBOOKS = 'ole_gbooks_key';
export const PROVIDER_KEY_HARDCOVER = 'ole_hardcover_token';

const VALID_SEARCH_PROVIDERS = ['hybrid', 'openlibrary', 'googlebooks', 'hardcover'];
const PROVIDER_CURATED_TAGS = [
    'Fantasy', 'Science Fiction', 'Mystery', 'Romance', 'Historical Fiction',
    'Thriller', 'Horror', 'Literary Fiction', 'Young Adult', 'Nonfiction',
    'Biography', 'Philosophy', 'Cozy', 'Dark', 'Adventurous', 'Emotional',
    'Funny', 'Inspiring', 'Tense', 'Mysterious'
];

// ── In-memory caches / dedupe ───────────────────────────────────────────────
const epEnrichmentCache = new Map();      // key -> { value, expires } (LRU)
const epNegativeMisses = new Map();       // key -> expiresAt
const epInFlight = new Map();             // key -> Promise (coalescing)

const epNormalizeEnrichText = (value) => String(value == null ? '' : value)
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const epHash = (text) => {
    let h = 2166136261;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
};

const epGetRam = (key) => {
    const hit = epEnrichmentCache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expires) {
        epEnrichmentCache.delete(key);
        return null;
    }
    epEnrichmentCache.delete(key); // LRU touch
    epEnrichmentCache.set(key, hit);
    return hit.value;
};

const epPutRam = (key, value, ttl) => {
    epEnrichmentCache.delete(key);
    epEnrichmentCache.set(key, { value, expires: Date.now() + ttl });
    while (epEnrichmentCache.size > ENRICH_RAM_MAX) {
        const oldest = epEnrichmentCache.keys().next().value;
        if (oldest === undefined) break;
        epEnrichmentCache.delete(oldest);
    }
};

const epIsNegative = (key) => {
    const expires = epNegativeMisses.get(key);
    if (!expires) return false;
    if (Date.now() > expires) {
        epNegativeMisses.delete(key);
        return false;
    }
    return true;
};

const epMarkNegative = (key, ttl = ENRICH_NEG_TTL) => {
    epNegativeMisses.set(key, Date.now() + ttl);
    while (epNegativeMisses.size > ENRICH_RAM_MAX * 2) {
        const oldest = epNegativeMisses.keys().next().value;
        if (oldest === undefined) break;
        epNegativeMisses.delete(oldest);
    }
};

const epReadIdb = async (key) => {
    try {
        if (!localforage || typeof localforage.getItem !== 'function') return null;
        const raw = await localforage.getItem(key);
        if (!raw) return null;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!parsed || !parsed.value || Date.now() > parsed.expires) {
            try { if (localforage.removeItem) await localforage.removeItem(key); } catch { }
            return null;
        }
        return parsed.value;
    } catch {
        return null;
    }
};

const epWriteIdb = async (key, value, ttl) => {
    try {
        if (!localforage || typeof localforage.setItem !== 'function') return;
        await localforage.setItem(key, JSON.stringify({ value, expires: Date.now() + ttl }));
    } catch { }
};

// Generic RAM -> IDB -> in-flight cached batch loader (Wikidata rows).
const epGetCachedBatch = async (cacheKey, ttl, loader) => {
    const ram = epGetRam(cacheKey);
    if (ram) return ram;
    if (epIsNegative(cacheKey)) return [];
    const stored = await epReadIdb(cacheKey);
    if (stored) {
        epPutRam(cacheKey, stored, ttl);
        return stored;
    }
    if (epInFlight.has(cacheKey)) return epInFlight.get(cacheKey);
    const job = (async () => {
        try {
            const rows = await loader();
            if (rows && rows.length) {
                epPutRam(cacheKey, rows, ttl);
                await epWriteIdb(cacheKey, rows, ttl);
            } else {
                epMarkNegative(cacheKey);
            }
            return rows || [];
        } catch {
            epMarkNegative(cacheKey, 60 * 1000);
            return [];
        }
    })();
    epInFlight.set(cacheKey, job);
    try { return await job; } finally { epInFlight.delete(cacheKey); }
};

// ── Independent circuit breakers (never touch OL's isApiBlocked) ────────────
const CB_STORAGE_KEYS = {
    gbooks: 'ole_cb_gbooks_until',
    hardcover: 'ole_cb_hardcover_until',
    wikidata: 'ole_cb_wikidata_until'
};

const epReadCircuit = (name) => {
    const raw = safeStorage.getItem(CB_STORAGE_KEYS[name]);
    const value = parseInt(raw || '0', 10);
    return Number.isFinite(value) ? value : 0;
};

let epGbooksBlockedUntil = epReadCircuit('gbooks');
let epHardcoverBlockedUntil = epReadCircuit('hardcover');
let epWikidataBlockedUntil = epReadCircuit('wikidata');
let epHardcoverTokenInvalid = safeStorage.getItem('ole_hardcover_token_invalid') === 'true';

const epCircuitUntil = (name) => {
    if (name === 'gbooks') return epGbooksBlockedUntil;
    if (name === 'hardcover') return epHardcoverBlockedUntil;
    return epWikidataBlockedUntil;
};

const epIsCircuitBlocked = (name) => Date.now() < epCircuitUntil(name);

const epTripCircuit = (name, durationMs) => {
    const until = Date.now() + Math.max(1000, Number(durationMs) || CB_FALLBACK_MS);
    if (name === 'gbooks') epGbooksBlockedUntil = until;
    else if (name === 'hardcover') epHardcoverBlockedUntil = until;
    else epWikidataBlockedUntil = until;
    try { safeStorage.setItem(CB_STORAGE_KEYS[name], String(until)); } catch { }
    epNotifyUsageSubscribers();
};

const epRetryAfterMs = (header, fallbackMs) => {
    const fallback = Number(fallbackMs) || CB_FALLBACK_MS;
    if (!header) return fallback;
    const text = String(header).trim();
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 60 * 60 * 1000);
    const dateMs = Date.parse(text);
    if (Number.isFinite(dateMs)) return Math.max(1000, Math.min(dateMs - Date.now(), 60 * 60 * 1000));
    return fallback;
};

// ── Provider rate-usage tracking (Google Books daily + Hardcover per-min) ──
const GB_DAILY_STORAGE_KEY = 'ole_gb_daily_usage_v1';
const GB_DAILY_QUOTA = 1000;
const HC_WINDOW_MS = 60 * 1000;
const HC_DEFAULT_PER_MIN = 60;
const epUsageSubscribers = new Set();

const epTodayStamp = () => {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
};

const epReadGbDailyUsage = () => {
    const today = epTodayStamp();
    try {
        const raw = safeStorage.getItem(GB_DAILY_STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.date === today && Number.isFinite(parsed.count) && parsed.count >= 0) {
                return { date: today, count: parsed.count };
            }
        }
    } catch { }
    return { date: today, count: 0 };
};

let epGbDailyUsage = epReadGbDailyUsage();
let epHcTimestamps = [];
let epHcHeaderLimit = null;
let epHcHeaderRemaining = null;
let epHcHeaderObservedAt = 0;

const epNotifyUsageSubscribers = () => {
    epUsageSubscribers.forEach((fn) => {
        try { fn(); } catch { }
    });
};

const epRecordGoogleBooksHit = () => {
    const today = epTodayStamp();
    if (epGbDailyUsage.date !== today) epGbDailyUsage = { date: today, count: 0 };
    epGbDailyUsage.count += 1;
    try { safeStorage.setItem(GB_DAILY_STORAGE_KEY, JSON.stringify(epGbDailyUsage)); } catch { }
    epNotifyUsageSubscribers();
};

const epPruneHardcoverWindow = (now = Date.now()) => {
    const cutoff = now - HC_WINDOW_MS;
    if (epHcTimestamps.length && epHcTimestamps[0] < cutoff) {
        epHcTimestamps = epHcTimestamps.filter((ts) => ts >= cutoff);
    }
    if (epHcHeaderObservedAt && (now - epHcHeaderObservedAt) > HC_WINDOW_MS) {
        epHcHeaderRemaining = null;
        epHcHeaderObservedAt = 0;
    }
};

const epRecordHardcoverHit = (limitVal = null, remainingVal = null) => {
    const now = Date.now();
    epPruneHardcoverWindow(now);
    epHcTimestamps.push(now);
    if (Number.isFinite(limitVal) && limitVal > 0) epHcHeaderLimit = limitVal;
    if (Number.isFinite(remainingVal) && remainingVal >= 0) {
        epHcHeaderRemaining = remainingVal;
        epHcHeaderObservedAt = now;
    }
    epNotifyUsageSubscribers();
};

export const subscribeProviderRateUsage = (listener) => {
    if (typeof listener !== 'function') return () => { };
    epUsageSubscribers.add(listener);
    return () => { epUsageSubscribers.delete(listener); };
};

export const getProviderRateUsageSnapshot = () => {
    const now = Date.now();
    const today = epTodayStamp();
    if (epGbDailyUsage.date !== today) epGbDailyUsage = { date: today, count: 0 };
    epPruneHardcoverWindow(now);

    const gbConnected = !!getGoogleBooksApiKey();
    const gbUsed = epGbDailyUsage.count;
    const gbBlocked = epGbooksBlockedUntil > now ? epGbooksBlockedUntil : 0;
    const gbPct = gbBlocked ? 100 : Math.min(100, Math.round((gbUsed / GB_DAILY_QUOTA) * 100));

    const hcConnected = !!getHardcoverApiToken();
    const hcLimit = epHcHeaderLimit || HC_DEFAULT_PER_MIN;
    const hcUsed = (epHcHeaderRemaining !== null && epHcHeaderObservedAt && (now - epHcHeaderObservedAt) <= HC_WINDOW_MS)
        ? Math.max(0, hcLimit - epHcHeaderRemaining)
        : epHcTimestamps.length;
    const hcBlocked = epHardcoverBlockedUntil > now ? epHardcoverBlockedUntil : 0;
    const hcPct = (hcBlocked || epHardcoverTokenInvalid) ? 100 : Math.min(100, Math.round((hcUsed / hcLimit) * 100));

    return {
        googlebooks: {
            connected: gbConnected,
            used: gbUsed,
            limit: GB_DAILY_QUOTA,
            unit: 'today',
            blockedUntil: gbBlocked,
            percent: gbPct
        },
        hardcover: {
            connected: hcConnected,
            used: hcUsed,
            limit: hcLimit,
            unit: 'req/min',
            blockedUntil: hcBlocked,
            tokenInvalid: epHardcoverTokenInvalid,
            percent: hcPct
        }
    };
};

export const resetProviderCircuitBreakers = () => {
    epGbooksBlockedUntil = 0;
    epHardcoverBlockedUntil = 0;
    epWikidataBlockedUntil = 0;
    Object.keys(CB_STORAGE_KEYS).forEach((name) => {
        try { safeStorage.removeItem(CB_STORAGE_KEYS[name]); } catch { }
    });
    epNotifyUsageSubscribers();
};

export const getProviderCircuitState = () => ({
    googlebooksBlockedUntil: epGbooksBlockedUntil,
    hardcoverBlockedUntil: epHardcoverBlockedUntil,
    wikidataBlockedUntil: epWikidataBlockedUntil
});

// ── Telemetry-aware fetch + Google Books concurrency queue ──────────────────
const epFetchJson = async (url, options = {}) => {
    const started = Date.now();
    if (String(url || '').startsWith(GB_ENDPOINT)) {
        epRecordGoogleBooksHit();
    }
    let hasStart = false;
    try { apiTelemetry.recordRequestStart(false, 0); hasStart = true; } catch { }
    let response;
    try {
        response = await fetch(url, options);
    } catch (err) {
        if (hasStart) {
            try {
                apiTelemetry.recordRequestComplete(Date.now() - started, 0, 'external', false,
                    String((err && err.message) || err), url, false);
            } catch { }
        }
        throw err;
    }
    if (hasStart) {
        try {
            apiTelemetry.recordRequestComplete(Date.now() - started, response.status, 'external', false, '', url, false);
        } catch { }
    }
    return response;
};

let epGbActive = 0;
const epGbQueue = [];

const epDrainGoogleBooksQueue = () => {
    while (epGbActive < GB_ENRICH_CONCURRENCY && epGbQueue.length > 0) {
        const job = epGbQueue.shift();
        epGbActive++;
        Promise.resolve().then(job.run).then(job.resolve, job.reject).then(() => {
            epGbActive--;
            epDrainGoogleBooksQueue();
        });
    }
};

const epRunGoogleBooksQueued = (run) => new Promise((resolve, reject) => {
    epGbQueue.push({ run, resolve, reject });
    epDrainGoogleBooksQueue();
});

// ── Small text helpers ──────────────────────────────────────────────────────
const epCleanQueryPart = (value) => String(value == null ? '' : value)
    .split(':')[0].replace(/"/g, '').replace(/\s+/g, ' ').trim();

const epStringList = (value) => {
    if (!value) return [];
    const list = Array.isArray(value) ? value : [value];
    const out = [];
    list.forEach((item) => {
        let text = '';
        if (typeof item === 'string') text = item;
        else if (item && typeof item === 'object') text = item.tag || item.name || item.title || '';
        text = String(text || '').trim();
        if (text && !out.some((existing) => existing.toLowerCase() === text.toLowerCase())) out.push(text);
    });
    return out;
};

const epSplitList = (value) => {
    if (!value) return [];
    return epStringList(Array.isArray(value) ? value : String(value).split(/[,;]/));
};

const epTokenSet = (value) => new Set(
    epNormalizeEnrichText(value).split(' ').filter((token) => token.length > 2)
);

const epTokenOverlap = (query, candidate) => {
    const wanted = epTokenSet(query);
    if (!wanted.size) return 0;
    const found = epTokenSet(candidate);
    let hits = 0;
    wanted.forEach((token) => { if (found.has(token)) hits++; });
    return hits / wanted.size;
};

const epCleanString = (value) => {
    if (!value) return null;
    const text = String(value)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|li|div)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .trim();
    return text || null;
};

const epExtractYear = (value) => {
    const match = String(value == null ? '' : value).match(/\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/);
    return match ? parseInt(match[1], 10) : null;
};

const epExtractIsbn = (identifiers) => {
    if (!Array.isArray(identifiers)) return null;
    for (const type of ['ISBN_13', 'ISBN_10']) {
        const found = identifiers.find((entry) => entry && entry.type === type && entry.identifier);
        if (found) return String(found.identifier).trim();
    }
    return null;
};

// ── Config helpers ──────────────────────────────────────────────────────────
export const getSearchProviderSetting = () => {
    const raw = String(safeStorage.getItem(PROVIDER_KEY_SEARCH) || '').trim().toLowerCase();
    return VALID_SEARCH_PROVIDERS.includes(raw) ? raw : 'hybrid';
};

export const setSearchProviderSetting = (value) => {
    const clean = String(value == null ? '' : value).trim().toLowerCase();
    const chosen = VALID_SEARCH_PROVIDERS.includes(clean) ? clean : 'hybrid';
    safeStorage.setItem(PROVIDER_KEY_SEARCH, chosen);
    return chosen;
};

export const isExternalEnrichmentEnabled = () => safeStorage.getItem(PROVIDER_KEY_ENRICHMENT) !== 'false';

export const setExternalEnrichmentEnabled = (enabled) => {
    safeStorage.setItem(PROVIDER_KEY_ENRICHMENT, enabled ? 'true' : 'false');
};

export const isWikidataTranslationEnabled = () => safeStorage.getItem(PROVIDER_KEY_WIKIDATA) !== 'false';

export const setWikidataTranslationEnabled = (enabled) => {
    safeStorage.setItem(PROVIDER_KEY_WIKIDATA, enabled ? 'true' : 'false');
};

export const getGoogleBooksApiKey = () => String(safeStorage.getItem(PROVIDER_KEY_GBOOKS) || '').trim();

export const setGoogleBooksApiKey = (key) => {
    const clean = String(key == null ? '' : key).trim();
    if (clean) safeStorage.setItem(PROVIDER_KEY_GBOOKS, clean);
    else safeStorage.removeItem(PROVIDER_KEY_GBOOKS);
    epNotifyUsageSubscribers();
};

export const getHardcoverApiToken = () => String(safeStorage.getItem(PROVIDER_KEY_HARDCOVER) || '')
    .trim().replace(/^Bearer\s+/i, '').trim();

export const setHardcoverApiToken = (token) => {
    const clean = String(token == null ? '' : token).trim().replace(/^Bearer\s+/i, '').trim();
    if (clean) {
        safeStorage.setItem(PROVIDER_KEY_HARDCOVER, clean);
        try { safeStorage.removeItem('ole_hardcover_token_invalid'); } catch { }
        epHardcoverTokenInvalid = false;
    } else {
        safeStorage.removeItem(PROVIDER_KEY_HARDCOVER);
    }
    epNotifyUsageSubscribers();
};

export const clearAllProviderCredentials = () => {
    safeStorage.removeItem(PROVIDER_KEY_GBOOKS);
    safeStorage.removeItem(PROVIDER_KEY_HARDCOVER);
    try { safeStorage.removeItem('ole_hardcover_token_invalid'); } catch { }
    epHardcoverTokenInvalid = false;
    resetProviderCircuitBreakers();
    epNotifyUsageSubscribers();
};

export const getProviderCuratedTags = (provider) => PROVIDER_CURATED_TAGS.slice();

// ── Key & URL helpers ───────────────────────────────────────────────────────
export const isOpenLibraryWorkKey = (key) => /^\/(?:works|books)\/OL[1-9]\d*[WM]$/.test(String(key || ''));

export const sanitizeExternalHttpsUrl = (rawUrl) => {
    if (rawUrl === null || rawUrl === undefined) return null;
    let out = String(rawUrl).trim();
    if (!out || /[\u0000-\u001f\u007f\s]/.test(out)) return null;
    // Upgrade Google Books covers that are frequently served over plain HTTP.
    if (/^http:\/\/books\.google\.com(?:[/?#]|$)/i.test(out)) {
        out = 'https://books.google.com' + out.slice('http://books.google.com'.length);
    }
    if (/^https?:\/\/books\.google\.com\b/i.test(out)) {
        out = out.replace(/[?&]edge=curl\b/gi, (match) => (match.charAt(0) === '?' ? '?' : ''));
    }
    if (!/^https:\/\/[^\s/?#]+/i.test(out)) return null;
    if (/[\u0000-\u001f\u007f\s]/.test(out)) return null;
    return out;
};

// ── Cache reset ─────────────────────────────────────────────────────────────
export const clearEnrichmentCaches = () => {
    epEnrichmentCache.clear();
    epNegativeMisses.clear();
    epInFlight.clear();
    // Smoke stubs intentionally omit localforage.keys(): guard defensively.
    try {
        if (localforage && typeof localforage.keys === 'function') {
            const keysPromise = localforage.keys();
            Promise.resolve(keysPromise).then((keys) => {
                if (!Array.isArray(keys)) return;
                const stale = keys.filter((key) => typeof key === 'string' && key.startsWith(ENRICH_IDB_PREFIX));
                if (!stale.length || typeof localforage.removeItem !== 'function') return;
                return Promise.all(stale.map((key) => {
                    try { return localforage.removeItem(key); } catch { return null; }
                }));
            }).catch(() => { });
        }
    } catch { }
};

// ── Wikidata batch title localization ───────────────────────────────────────
const epWikidataLanguages = (targetLangCode) => {
    const normalized = normalizeLanguageCode(targetLangCode);
    const base = langMapToAA[normalized] || '';
    let langs;
    if (normalized === 'nor') langs = ['nb', 'no', 'nn'];
    else if (normalized === 'chi') langs = ['zh', 'zh-hans', 'zh-hant'];
    else if (normalized === 'srp') langs = ['sr', 'sr-ec', 'sr-el'];
    else if (normalized === 'por') langs = ['pt', 'pt-br'];
    else langs = base ? [base] : [];
    langs = langs.filter((tag) => /^[a-z]{2,3}(?:-[a-z0-9]+)*$/i.test(tag));
    return [...new Set(langs)];
};

const epParseWikidataRows = (payload) => {
    const bindings = payload && payload.results && payload.results.bindings;
    return Array.isArray(bindings) ? bindings : [];
};

const epFetchWikidataChunk = async (ids, langs, signal) => {
    if (epIsCircuitBlocked('wikidata')) return [];
    const values = ids.map((id) => '"' + id + '"').join(' ');
    const langValues = langs.map((lang) => '"' + lang + '"').join(', ');
    const sparql =
        'PREFIX wdt: <http://www.wikidata.org/prop/direct/>\n' +
        'PREFIX wd: <http://www.wikidata.org/entity/>\n' +
        'PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\n' +
        'SELECT ?olid ?lang ?label WHERE {\n' +
        '  VALUES ?olid { ' + values + ' }\n' +
        '  ?item wdt:P648 ?olid .\n' +
        '  FILTER NOT EXISTS { ?item wdt:P31 wd:Q3331189 }\n' +
        '  ?item rdfs:label ?label .\n' +
        '  BIND(LANG(?label) AS ?lang)\n' +
        '  FILTER(?lang IN (' + langValues + '))\n' +
        '}';

    const getUrl = WD_ENDPOINT + '?format=json&query=' + encodeURIComponent(sparql);
    const usePost = getUrl.length > 3500;
    const headers = {
        'Accept': 'application/sparql-results+json',
        'Api-User-Agent': WD_UA
    };
    const init = { method: usePost ? 'POST' : 'GET', headers, signal };
    if (usePost) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = 'format=json&query=' + encodeURIComponent(sparql);
    }
    const url = usePost ? WD_ENDPOINT : getUrl;

    let response;
    try {
        response = await epFetchJson(url, init);
    } catch (err) {
        if (signal && signal.aborted) throw err;
        return [];
    }
    if (response.status === 429 || response.status === 504 || response.status === 403) {
        const header = response.headers && typeof response.headers.get === 'function'
            ? response.headers.get('retry-after') : null;
        epTripCircuit('wikidata', epRetryAfterMs(header, CB_FALLBACK_MS));
        return [];
    }
    if (!response.ok) return [];
    let payload;
    try { payload = await response.json(); } catch { return []; }
    return epParseWikidataRows(payload);
};

export const fetchWikidataBatchTitles = async (workKeys, targetLangCode, signal) => {
    const result = new Map();
    if (!Array.isArray(workKeys) || signal && signal.aborted) return result;

    const rawIds = [];
    const canonicalByOlid = new Map();
    workKeys.forEach((rawKey) => {
        const key = String(rawKey || '')
            .replace(/^https?:\/\/openlibrary\.org\//i, '')
            .replace(/^\/works\//, '')
            .replace(/^\/books\//, '');
        if (!/^OL[1-9]\d*W$/.test(key)) return;
        if (canonicalByOlid.has(key)) return;
        canonicalByOlid.set(key, '/works/' + key);
        rawIds.push(key);
    });
    if (!rawIds.length) return result;

    const langs = epWikidataLanguages(targetLangCode);
    if (!langs.length) return result;

    for (let offset = 0; offset < rawIds.length; offset += WD_BATCH_SIZE) {
        if (signal && signal.aborted) break;
        const ids = rawIds.slice(offset, offset + WD_BATCH_SIZE);
        const cacheKey = ENRICH_IDB_PREFIX + 'wd_' + epHash(ids.join('|') + '::' + langs.join(','));
        const rows = await epGetCachedBatch(cacheKey, WD_IDB_TTL, () => epFetchWikidataChunk(ids, langs, signal));

        const ranked = [];
        rows.forEach((binding, index) => {
            const olid = binding && binding.olid && binding.olid.value;
            const label = binding && binding.label && binding.label.value;
            const lang = binding && binding.lang && binding.lang.value;
            if (!olid || !canonicalByOlid.has(olid)) return;
            const cleanLabel = String(label || '').trim();
            if (!cleanLabel) return;
            const rank = langs.indexOf(lang);
            if (rank < 0) return;
            ranked.push({ olid, label: cleanLabel, rank, index });
        });
        ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
        ranked.forEach((entry) => {
            const workKey = canonicalByOlid.get(entry.olid);
            if (workKey && !result.has(workKey)) result.set(workKey, entry.label);
        });
    }
    return result;
};

// ── Google Books enrichment ─────────────────────────────────────────────────
const epBuildGbKey = (title, author) => 'gb|' + epNormalizeEnrichText(title) + '|' + epNormalizeEnrichText(author);

const epAuthorMatches = (cleanAuthor, candidateAuthors) => {
    if (!cleanAuthor) return true;
    const authors = epStringList(candidateAuthors);
    if (!authors.length) return true;
    const authorTokens = epNormalizeEnrichText(cleanAuthor).split(' ').filter((t) => t.length > 2);
    if (!authorTokens.length) return true;
    const surname = authorTokens[authorTokens.length - 1];
    return authors.some((name) => {
        const norm = epNormalizeEnrichText(name);
        if (norm.includes(surname)) return true;
        return authorTokens.length > 1 && authorTokens.some((tok) => tok.length > 3 && norm.includes(tok));
    });
};

const epRunGoogleBooksQuery = async (q, key, allowKeyless, signal) => {
    const url = GB_ENDPOINT +
        '?q=' + encodeURIComponent(q) +
        '&maxResults=5&printType=books' +
        '&fields=items(id,volumeInfo(title,authors,description,imageLinks,categories,averageRating,ratingsCount,publishedDate,language,infoLink))' +
        (key ? '&key=' + encodeURIComponent(key) : (allowKeyless ? '' : ''));
    const response = await epFetchJson(url, { signal });
    if (response.status === 429 || response.status === 403) {
        const header = response.headers && typeof response.headers.get === 'function'
            ? response.headers.get('retry-after') : null;
        epTripCircuit('gbooks', epRetryAfterMs(header, CB_FALLBACK_MS));
        return { blocked: true, items: [] };
    }
    if (!response.ok) return { blocked: false, items: [] };
    let payload;
    try { payload = await response.json(); } catch { return { blocked: false, items: [] }; }
    return { blocked: false, items: payload && Array.isArray(payload.items) ? payload.items : [] };
};

const epPickGoogleBooksBest = (items, cleanTitle, cleanAuthor) => {
    const matched = [];
    items.forEach((item) => {
        const info = item && item.volumeInfo;
        if (!info) return;
        const score = epTokenOverlap(cleanTitle, info.title || '');
        if (score < 0.5) return;
        if (!epAuthorMatches(cleanAuthor, info.authors)) return;
        const images = info.imageLinks || {};
        const coverUrl = sanitizeExternalHttpsUrl(images.thumbnail || images.smallThumbnail || images.small || images.medium);
        const description = epCleanString(info.description);
        matched.push({ info, score, coverUrl, description });
    });
    if (!matched.length) return null;
    matched.sort((a, b) => (b.score - a.score) || ((b.coverUrl ? 1 : 0) - (a.coverUrl ? 1 : 0)) || ((b.description ? 1 : 0) - (a.description ? 1 : 0)));
    const primary = matched[0];
    const coverHit = matched.find((m) => m.coverUrl) || primary;
    const descHit = matched.find((m) => m.description) || primary;
    const ratingHit = matched.find((m) => Number(m.info.averageRating) > 0) || primary;
    return {
        description: descHit.description,
        coverUrl: coverHit.coverUrl,
        categories: epStringList(primary.info.categories),
        rating: ratingHit.info.averageRating === undefined ? null : (Number(ratingHit.info.averageRating) || null),
        ratingsCount: Number(ratingHit.info.ratingsCount) || null,
        infoLink: sanitizeExternalHttpsUrl(primary.info.infoLink),
        source: 'Google Books'
    };
};

const epFetchGoogleBooksEnrichment = async (cleanTitle, cleanAuthor, key, allowKeyless, signal) => {
    const authorTokens = cleanAuthor ? epNormalizeEnrichText(cleanAuthor).split(' ').filter((t) => t.length > 2) : [];
    const surname = authorTokens.length ? authorTokens[authorTokens.length - 1] : '';
    const strictQ = 'intitle:"' + cleanTitle + '"' + (surname ? ' inauthor:' + surname : '');
    const first = await epRunGoogleBooksQuery(strictQ, key, allowKeyless, signal);
    if (first.blocked) return null;
    let picked = epPickGoogleBooksBest(first.items, cleanTitle, cleanAuthor);
    if (picked && picked.coverUrl) return picked;

    // Fallback: relaxed title + author query catches editions where Google Books
    // lists the author as editor/contributor or omits strict inauthor indexing.
    if (signal && signal.aborted) return picked;
    const relaxedQ = cleanTitle + (surname ? ' ' + surname : '');
    if (relaxedQ !== strictQ) {
        const second = await epRunGoogleBooksQuery(relaxedQ, key, allowKeyless, signal);
        if (!second.blocked && second.items.length) {
            const alt = epPickGoogleBooksBest(second.items, cleanTitle, cleanAuthor);
            if (alt) {
                if (!picked) return alt;
                return {
                    ...picked,
                    coverUrl: picked.coverUrl || alt.coverUrl,
                    description: picked.description || alt.description,
                    rating: picked.rating || alt.rating,
                    ratingsCount: picked.ratingsCount || alt.ratingsCount,
                    infoLink: picked.infoLink || alt.infoLink
                };
            }
        }
    }
    return picked;
};

export const fetchGoogleBooksEnrichment = async (title, author, signal, options = {}) => {
    const allowKeyless = !!(options && options.allowKeyless === true);
    const key = getGoogleBooksApiKey();
    if (!key && !allowKeyless) return null;
    if (epIsCircuitBlocked('gbooks')) return null;
    const cleanTitle = epCleanQueryPart(title);
    if (!cleanTitle) return null;
    const cleanAuthor = epCleanQueryPart(author);
    const cacheKey = epBuildGbKey(cleanTitle, cleanAuthor);

    const cached = epGetRam(cacheKey);
    if (cached !== null && cached !== undefined) return cached;
    if (epIsNegative(cacheKey)) return null;
    if (signal && signal.aborted) return null;
    if (epInFlight.has(cacheKey)) return epInFlight.get(cacheKey);

    const job = epRunGoogleBooksQueued(async () => {
        try {
            const value = await epFetchGoogleBooksEnrichment(cleanTitle, cleanAuthor, key, allowKeyless, signal);
            if (value) epPutRam(cacheKey, value, ENRICH_RAM_TTL);
            else epMarkNegative(cacheKey, ENRICH_NEG_TTL);
            return value;
        } catch (err) {
            if (signal && signal.aborted) return null;
            epMarkNegative(cacheKey, 60 * 1000);
            return null;
        }
    });
    epInFlight.set(cacheKey, job);
    try { return await job; } finally { epInFlight.delete(cacheKey); }
};

// ── Hardcover enrichment ────────────────────────────────────────────────────
const epBuildHcKey = (title, author) => ENRICH_IDB_PREFIX + 'hc_' + epHash(
    epNormalizeEnrichText(title) + '|' + epNormalizeEnrichText(author)
);

const epHardcoverGraphql = async (query, variables, token, signal) => {
    let response;
    try {
        response = await epFetchJson(HC_ENDPOINT, {
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + token,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ query, variables }),
            signal
        });
    } catch (err) {
        if (signal && signal.aborted) throw err;
        return null;
    }
    const header = (name) => response.headers && typeof response.headers.get === 'function'
        ? response.headers.get(name) : null;

    const limitHeader = Number(header('x-ratelimit-limit'));
    const remainingHeader = header('x-ratelimit-remaining');
    const remaining = remainingHeader !== null && remainingHeader !== '' ? Number(remainingHeader) : NaN;
    epRecordHardcoverHit(
        Number.isFinite(limitHeader) && limitHeader > 0 ? limitHeader : null,
        Number.isFinite(remaining) ? remaining : null
    );

    if (response.status === 429) {
        epTripCircuit('hardcover', epRetryAfterMs(header('retry-after'), CB_FALLBACK_MS));
        return null;
    }
    if (response.status === 401) {
        epHardcoverTokenInvalid = true;
        try { safeStorage.setItem('ole_hardcover_token_invalid', 'true'); } catch { }
        epTripCircuit('hardcover', CB_FALLBACK_MS);
        return null;
    }
    if (response.ok && Number.isFinite(remaining) && remaining === 0) {
        epTripCircuit('hardcover', epRetryAfterMs(header('retry-after'), 60 * 1000));
    }
    if (!response.ok) return null;
    let payload;
    try { payload = await response.json(); } catch { return null; }
    if (payload && Array.isArray(payload.errors) && payload.errors.length) return null;
    return payload && payload.data ? payload.data : payload;
};

const epParseHardcoverResults = (data) => {
    if (!data) return [];
    const search = data.search || (data.data && data.data.search);
    let results = search && search.results;
    if (typeof results === 'string') {
        try { results = JSON.parse(results); } catch { return []; }
    }
    const flatten = (entry) => entry && typeof entry === 'object' && entry.document ? entry.document : entry;
    if (Array.isArray(results)) return results.map(flatten).filter(Boolean);
    if (results && typeof results === 'object') {
        if (Array.isArray(results.hits)) return results.hits.map(flatten).filter(Boolean);
        for (const key of Object.keys(results)) {
            if (Array.isArray(results[key])) return results[key].map(flatten).filter(Boolean);
        }
    }
    return [];
};

const epHardcoverAuthors = (doc) => {
    const source = doc.cached_contributors || doc.cachedContributors || doc.author_names ||
        doc.authors || doc.author_name || doc.contributors || [];
    if (source && !Array.isArray(source) && typeof source === 'object') {
        const gathered = [];
        Object.keys(source).forEach((key) => { gathered.push(...epStringList(source[key])); });
        return gathered;
    }
    return epStringList(source);
};

const epPickHardcoverHit = (hits, title, author) => {
    let best = null;
    let bestScore = -1;
    hits.forEach((hit) => {
        if (!hit || typeof hit !== 'object') return;
        let score = epTokenOverlap(title, hit.title || '');
        if (author) {
            const names = epHardcoverAuthors(hit);
            if (names.length) {
                score += epAuthorMatches(author, names) ? 0.5 : -0.25;
            }
        }
        const hasCover = !!((hit.image && hit.image.url) || (hit.cached_image && hit.cached_image.url) || hit.image_url);
        if (hasCover) score += 0.05;
        if (score > bestScore) {
            bestScore = score;
            best = hit;
        }
    });
    return bestScore >= 0.35 ? best : null;
};

const epParseHardcoverTags = (raw) => {
    const out = { genres: [], moods: [], contentWarnings: [] };
    if (!raw) return out;
    let parsed = raw;
    if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch { return out; }
    }
    if (!parsed || typeof parsed !== 'object') return out;
    const buckets = {
        'genre': 'genres', 'genres': 'genres',
        'mood': 'moods', 'moods': 'moods',
        'content warning': 'contentWarnings', 'content warnings': 'contentWarnings',
        'content_warning': 'contentWarnings', 'warnings': 'contentWarnings'
    };
    Object.keys(parsed).forEach((key) => {
        const target = buckets[String(key).trim().toLowerCase()];
        if (!target) return;
        const values = Array.isArray(parsed[key]) ? parsed[key] : [parsed[key]];
        epStringList(values).forEach((name) => {
            if (!out[target].some((existing) => existing.toLowerCase() === name.toLowerCase())) out[target].push(name);
        });
    });
    return out;
};

const epExtractHardcoverId = (doc) => {
    const id = Number(doc && doc.id);
    return Number.isInteger(id) ? id : null;
};

const epReadHardcoverDoc = (doc) => {
    if (!doc || typeof doc !== 'object') return null;
    const tags = epParseHardcoverTags(doc.cached_tags || doc.cachedTags || doc.tags);
    const genres = tags.genres.length ? tags.genres : epStringList(doc.genres);
    const moods = tags.moods.length ? tags.moods : epStringList(doc.moods);
    const warnings = tags.contentWarnings.length
        ? tags.contentWarnings : epStringList(doc.content_warnings || doc.contentWarnings);
    const slug = String(doc.slug || '').replace(/^\/+/, '').trim();
    const image = (doc.image && typeof doc.image === 'object' ? doc.image.url : null) ||
        (doc.cached_image && typeof doc.cached_image === 'object' ? doc.cached_image.url : null) ||
        doc.image_url;
    return {
        description: epCleanString(doc.description),
        coverUrl: sanitizeExternalHttpsUrl(image),
        genres, moods, contentWarnings: warnings,
        rating: Number(doc.rating) || null,
        ratingsCount: Number(doc.ratings_count || doc.ratingsCount) || null,
        usersCount: Number(doc.users_count || doc.usersCount) || null,
        slug: slug || null,
        externalUrl: slug ? sanitizeExternalHttpsUrl('https://hardcover.app/books/' + slug) : null,
        firstPublishYear: epExtractYear(doc.release_year),
        authorNames: epHardcoverAuthors(doc),
        tagsPresent: !!(doc.cached_tags || doc.cachedTags || doc.tags)
    };
};

const epHydrateHardcoverBooks = async (ids, token, signal) => {
    const query = 'query ProviderHardcoverHydration($ids: [Int!]!) { books(where: { id: { _in: $ids } }) { ' +
        'id title slug description rating ratings_count users_count release_year cached_contributors cached_tags image { url } } }';
    const data = await epHardcoverGraphql(query, { ids }, token, signal);
    if (!data) return [];
    const books = data.books || (data.data && data.data.books);
    if (Array.isArray(books)) return books;
    if (books && Array.isArray(books.results)) return books.results;
    return [];
};

export const getCachedHardcoverEnrichment = (title, author) => {
    const value = epGetRam(epBuildHcKey(title, author));
    return value || null;
};

export const fetchHardcoverEnrichment = async (title, author, signal) => {
    const token = getHardcoverApiToken();
    if (!token || epIsCircuitBlocked('hardcover') || epHardcoverTokenInvalid) return null;
    const cleanTitle = epCleanQueryPart(title);
    if (!cleanTitle) return null;
    const cleanAuthor = epCleanQueryPart(author);
    const cacheKey = epBuildHcKey(cleanTitle, cleanAuthor);

    const cached = epGetRam(cacheKey);
    if (cached !== null && cached !== undefined) return cached;
    if (epIsNegative(cacheKey)) return null;
    if (signal && signal.aborted) return null;
    if (epInFlight.has(cacheKey)) return epInFlight.get(cacheKey);

    const job = (async () => {
        try {
            const stored = await epReadIdb(cacheKey);
            if (stored) {
                epPutRam(cacheKey, stored, HC_IDB_TTL);
                return stored;
            }
            const q = cleanAuthor ? cleanTitle + ' ' + cleanAuthor : cleanTitle;
            const query = 'query ProviderHardcoverSearch($q: String!) { search(query: $q, query_type: "Book", per_page: 5, page: 1) { results } }';
            const data = await epHardcoverGraphql(query, { q }, token, signal);
            if (!data) return null;
            const hits = epParseHardcoverResults(data);
            const best = epPickHardcoverHit(hits, cleanTitle, cleanAuthor);
            if (!best) {
                epMarkNegative(cacheKey, ENRICH_NEG_TTL);
                return null;
            }
            let info = epReadHardcoverDoc(best);
            if (!info) {
                epMarkNegative(cacheKey, ENRICH_NEG_TTL);
                return null;
            }
            const id = epExtractHardcoverId(best);
            if (id !== null && (!info.description || !info.tagsPresent)) {
                const hydrated = await epHydrateHardcoverBooks([id], token, signal);
                const match = hydrated.find((book) => epExtractHardcoverId(book) === id);
                if (match) {
                    const fresh = epReadHardcoverDoc(match);
                    if (fresh) info = {
                        ...info,
                        description: info.description || fresh.description,
                        coverUrl: info.coverUrl || fresh.coverUrl,
                        genres: info.genres.length ? info.genres : fresh.genres,
                        moods: info.moods.length ? info.moods : fresh.moods,
                        contentWarnings: info.contentWarnings.length ? info.contentWarnings : fresh.contentWarnings,
                        rating: info.rating || fresh.rating,
                        ratingsCount: info.ratingsCount || fresh.ratingsCount,
                        usersCount: info.usersCount || fresh.usersCount,
                        slug: info.slug || fresh.slug,
                        externalUrl: info.externalUrl || fresh.externalUrl
                    };
                }
            }
            const value = {
                description: info.description,
                coverUrl: info.coverUrl,
                genres: info.genres,
                moods: info.moods,
                contentWarnings: info.contentWarnings,
                rating: info.rating,
                usersCount: info.usersCount,
                slug: info.slug,
                externalUrl: info.externalUrl,
                source: 'Hardcover'
            };
            epPutRam(cacheKey, value, HC_IDB_TTL);
            await epWriteIdb(cacheKey, value, HC_IDB_TTL);
            return value;
        } catch (err) {
            if (signal && signal.aborted) return null;
            epMarkNegative(cacheKey, 60 * 1000);
            return null;
        }
    })();
    epInFlight.set(cacheKey, job);
    try { return await job; } finally { epInFlight.delete(cacheKey); }
};

// ── Provider search modes ───────────────────────────────────────────────────
const epBuildFilterNote = (params, orderBy) => {
    const p = params || {};
    const notes = [];
    if (p.incPlace) notes.push('Place filter is Open Library-only and was ignored.');
    if (p.incPerson) notes.push('Person filter is Open Library-only and was ignored.');
    const sort = String(p.sort || '').toLowerCase();
    if (sort && sort !== 'new' && sort !== 'relevance' && orderBy) {
        notes.push('Sort "' + sort + '" is not supported by this provider; using ' + orderBy + '.');
    }
    return notes.join(' ');
};

const epPassesDocFilters = (doc, params) => {
    const p = params || {};
    const minYear = parseInt(p.minYear, 10);
    const maxYear = parseInt(p.maxYear, 10);
    const minStar = Number(p.minStarRating);
    const minRatings = Number(p.minRatings);
    if (Number.isFinite(minYear) && minYear > 0 && (!doc.first_publish_year || doc.first_publish_year < minYear)) return false;
    if (Number.isFinite(maxYear) && maxYear > 0 && (!doc.first_publish_year || doc.first_publish_year > maxYear)) return false;
    if (Number.isFinite(minStar) && minStar > 0 && (!(doc.ratings_average > 0) || doc.ratings_average < minStar)) return false;
    if (Number.isFinite(minRatings) && minRatings > 0 && (!(doc.ratings_count > 0) || doc.ratings_count < minRatings)) return false;
    const excluded = epSplitList(p.excSubjects).map((value) => value.toLowerCase());
    if (excluded.length && (doc.subject || []).some((subject) => {
        const lower = String(subject).toLowerCase();
        return excluded.some((term) => lower.includes(term));
    })) return false;
    return true;
};

const epDocFromGoogleBooks = (item) => {
    const info = item && item.volumeInfo;
    const id = String((item && item.id) || '').trim();
    if (!info || !id) return null;
    const year = epExtractYear(info.publishedDate);
    const rating = Number(info.averageRating) || null;
    const count = Number(info.ratingsCount) || null;
    return {
        key: '/gb/' + id,
        title: String(info.title || '').trim(),
        original_title: String(info.title || '').trim(),
        author_name: epStringList(info.authors),
        cover_i: null,
        cover_edition_key: null,
        first_publish_year: year,
        subject: epStringList(info.categories),
        language: info.language ? [String(info.language)] : [],
        ratings_average: rating,
        ratings_count: count,
        edition_count: null,
        source: 'googlebooks',
        external_cover_url: sanitizeExternalHttpsUrl(info.imageLinks && (info.imageLinks.thumbnail || info.imageLinks.smallThumbnail)),
        external_url: sanitizeExternalHttpsUrl(info.infoLink),
        isbn_hint: epExtractIsbn(info.industryIdentifiers),
        secondary_tags: null,
        secondary_rating: { average: rating, count, source: 'Google Books' },
        description: epCleanString(info.description)
    };
};

export const searchGoogleBooks = async (params, page, limit, signal) => {
    if (!getGoogleBooksApiKey()) {
        const err = new Error('Google Books requires a free API key. Add one in Settings → Hybrid & Providers.');
        err.code = 'MISSING_GBOOKS_KEY';
        throw err;
    }
    const p = params || {};
    const effectiveLimit = Math.min(Math.max(1, Number(limit) || 20), 40);
    const pageNumber = Math.max(1, Number(page) || 1);
    const startIndex = (pageNumber - 1) * effectiveLimit;

    const terms = [];
    if (p.globalQuery) terms.push(String(p.globalQuery).trim().replace(/"/g, ''));
    if (p.incTitle) terms.push('intitle:' + epCleanQueryPart(p.incTitle));
    if (p.incAuthor) terms.push('inauthor:' + epCleanQueryPart(p.incAuthor));
    epSplitList(p.incSubjects).forEach((subject) => { terms.push('subject:' + subject); });
    epSplitList(p.excSubjects).forEach((subject) => { terms.push('-subject:' + subject); });
    const normalized = normalizeLanguageCode(p.incLang);
    const langRestrict = langMapToAA[normalized] || '';
    const sort = String(p.sort || '').toLowerCase();
    const orderBy = sort === 'new' ? 'newest' : 'relevance';
    const q = terms.filter(Boolean).join(' ') || 'subject:fiction';
    const note = epBuildFilterNote(p, orderBy);

    const url = GB_ENDPOINT +
        '?q=' + encodeURIComponent(q) +
        '&startIndex=' + startIndex +
        '&maxResults=' + effectiveLimit +
        '&printType=books' +
        '&orderBy=' + orderBy +
        (langRestrict ? '&langRestrict=' + encodeURIComponent(langRestrict) : '') +
        '&fields=totalItems,items(id,volumeInfo(title,authors,description,imageLinks,categories,averageRating,ratingsCount,publishedDate,language,infoLink,industryIdentifiers))' +
        '&key=' + encodeURIComponent(getGoogleBooksApiKey());

    const response = await epFetchJson(url, { signal });
    if (response.status === 429 || response.status === 403) {
        const header = response.headers && typeof response.headers.get === 'function'
            ? response.headers.get('retry-after') : null;
        epTripCircuit('gbooks', epRetryAfterMs(header, CB_FALLBACK_MS));
        const err = new Error('Google Books rate limit reached. Try again shortly.');
        err.code = 'GBOOKS_RATE_LIMITED';
        throw err;
    }
    if (!response.ok) {
        const err = new Error('Google Books search failed (HTTP ' + response.status + ').');
        err.code = 'GBOOKS_SEARCH_FAILED';
        throw err;
    }
    let payload;
    try { payload = await response.json(); } catch { payload = {}; }
    const rawItems = payload && Array.isArray(payload.items) ? payload.items : [];
    const docs = [];
    rawItems.forEach((item) => {
        const doc = epDocFromGoogleBooks(item);
        if (doc && epPassesDocFilters(doc, p)) docs.push(doc);
    });
    return {
        numFound: Number(payload && payload.totalItems) || rawItems.length,
        docs,
        hasMore: rawItems.length === effectiveLimit,
        effectiveLimit,
        note
    };
};

const epDocFromHardcover = (doc) => {
    const id = epExtractHardcoverId(doc);
    if (id === null) return null;
    const tags = epParseHardcoverTags(doc.cached_tags || doc.cachedTags || doc.tags);
    const genres = tags.genres.length ? tags.genres : epStringList(doc.genres);
    const moods = tags.moods.length ? tags.moods : epStringList(doc.moods);
    const warnings = tags.contentWarnings.length
        ? tags.contentWarnings : epStringList(doc.content_warnings || doc.contentWarnings);
    const slug = String(doc.slug || '').replace(/^\/+/, '').trim();
    const rating = Number(doc.rating) || null;
    const count = Number(doc.ratings_count || doc.ratingsCount) || null;
    const image = (doc.image && typeof doc.image === 'object' ? doc.image.url : null) ||
        (doc.cached_image && typeof doc.cached_image === 'object' ? doc.cached_image.url : null) ||
        doc.image_url;
    return {
        key: '/hc/' + id,
        title: String(doc.title || '').trim(),
        original_title: String(doc.title || '').trim(),
        author_name: epHardcoverAuthors(doc),
        cover_i: null,
        cover_edition_key: null,
        first_publish_year: epExtractYear(doc.release_year),
        subject: [...genres, ...moods, ...epStringList(doc.tags), ...epSplitList(doc.subject)],
        language: [],
        ratings_average: rating,
        ratings_count: count,
        edition_count: null,
        source: 'hardcover',
        external_cover_url: sanitizeExternalHttpsUrl(image),
        external_url: slug ? sanitizeExternalHttpsUrl('https://hardcover.app/books/' + slug) : null,
        isbn_hint: null,
        secondary_tags: { genres, moods, warnings },
        secondary_rating: { average: rating, count, source: 'Hardcover' },
        users_count: Number(doc.users_count || doc.usersCount) || null,
        description: epCleanString(doc.description)
    };
};

export const searchHardcover = async (params, page, limit, signal) => {
    if (!getHardcoverApiToken()) {
        const err = new Error('Hardcover search requires a Bearer token. Add one in Settings → Hybrid & Providers.');
        err.code = 'MISSING_HARDCOVER_TOKEN';
        throw err;
    }
    const token = getHardcoverApiToken();
    const p = params || {};
    const effectiveLimit = Math.min(Math.max(1, Number(limit) || 20), 50);
    const pageNumber = Math.max(1, Number(page) || 1);
    const offset = (pageNumber - 1) * effectiveLimit;
    const sort = String(p.sort || '').toLowerCase();

    const textTerms = [];
    if (p.globalQuery) textTerms.push(String(p.globalQuery).trim());
    if (p.incTitle) textTerms.push(String(p.incTitle).trim());
    if (p.incAuthor) textTerms.push(String(p.incAuthor).trim());
    epSplitList(p.incSubjects).forEach((subject) => { textTerms.push(subject); });
    const q = textTerms.filter(Boolean).join(' ').trim();

    const fields = 'id title slug description rating ratings_count users_count release_year cached_contributors cached_tags image { url }';
    let query;
    let variables;
    if (q) {
        query = 'query ProviderHardcoverSearchPage($q: String!, $perPage: Int!, $page: Int!) { ' +
            'search(query: $q, query_type: "Book", per_page: $perPage, page: $page) { results } }';
        variables = { q, perPage: effectiveLimit, page: pageNumber };
    } else {
        const orderClause = sort === 'new' ? ', order_by: { release_year: desc }'
            : (sort === 'rating' ? ', order_by: { rating: desc }' : '');
        query = 'query ProviderHardcoverBrowse($limit: Int!, $offset: Int!) { ' +
            'books(limit: $limit, offset: $offset' + orderClause + ') { ' + fields + ' } }';
        variables = { limit: effectiveLimit, offset };
    }

    const data = await epHardcoverGraphql(query, variables, token, signal);
    if (!data) {
        if (epIsCircuitBlocked('hardcover')) {
            const err = new Error('Hardcover is temporarily rate-limited. Try again shortly.');
            err.code = 'HARDCOVER_RATE_LIMITED';
            throw err;
        }
        return { numFound: 0, docs: [], hasMore: false, effectiveLimit, note: epBuildFilterNote(p, '') };
    }

    const rawItems = q ? epParseHardcoverResults(data) : (() => {
        const books = data.books || (data.data && data.data.books);
        if (Array.isArray(books)) return books;
        if (books && Array.isArray(books.results)) return books.results;
        return [];
    })();
    const docs = [];
    rawItems.forEach((item) => {
        const doc = epDocFromHardcover(item);
        if (doc && epPassesDocFilters(doc, p)) docs.push(doc);
    });
    const searchNode = q ? data.search || (data.data && data.data.search) : null;
    const total = searchNode && (searchNode.found || searchNode.total || searchNode.numFound);
    return {
        numFound: Number(total) || rawItems.length,
        docs,
        hasMore: rawItems.length === effectiveLimit,
        effectiveLimit,
        note: epBuildFilterNote(p, q ? 'relevance' : (sort || 'relevance'))
    };
};
