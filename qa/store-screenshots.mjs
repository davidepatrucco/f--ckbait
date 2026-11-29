// store-screenshots.mjs — le 5 immagini 1280x800 per la scheda del Chrome Web Store.
//
//   OPENAI_API_KEY=... node qa/store-screenshots.mjs [it|en]
//
// Carica l'estensione REALE (dist/lemonsqueezer) in Chromium e la usa su pagine vere.
// Non serve un account: le chiamate al backend sono deviate su un mini-server locale
// che esegue lo STESSO codice di riassunto del backend (summarizeWithOpenAI,
// fetchWebContent). I riassunti nelle immagini sono quindi output reale del prodotto.
// Output in store-assets/screenshots/<lang>/.
import { chromium } from 'playwright';
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { summarizeWithOpenAI } from '../backend/src/openai.mjs';
import { fetchWebContent } from '../backend/src/web-fetcher.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LANG = process.argv[2] === 'en' ? 'en' : 'it';
const EXT = join(ROOT, 'dist', 'lemonsqueezer');
const OUT = join(ROOT, 'store-assets', 'screenshots', LANG);
const PROFILE = join(ROOT, 'qa', '.chrome-profile');
const ONLY = process.env.SHOTS ? process.env.SHOTS.split(',') : null; // es. SHOTS=1,3
const want = (n) => !ONLY || ONLY.includes(String(n));

const SET = {
    it: {
        article: 'https://it.wikipedia.org/wiki/Limone',
        video: process.env.VIDEO_URL || 'https://www.youtube.com/watch?v=_T8cn2J13-4',
        pdf: process.env.PDF_URL || 'https://it.wikipedia.org/api/rest_v1/page/pdf/Vulcano',
        captions: ['Il riassunto direttamente nell’articolo', 'Scegli la lunghezza del riassunto', 'Riassumi un video di YouTube a partire dai sottotitoli', 'Riassumi i PDF con Premium', 'Ritrova i riassunti nella cronologia']
    },
    en: {
        article: 'https://en.wikipedia.org/wiki/Lemon',
        video: process.env.VIDEO_URL || 'https://www.youtube.com/watch?v=_T8cn2J13-4',
        pdf: process.env.PDF_URL || 'https://en.wikipedia.org/api/rest_v1/page/pdf/Volcano',
        captions: ['Read the summary right in the article', 'Pick how long you want the summary to be', 'Summarize a YouTube video from its subtitles', 'Summarize a PDF with Premium', 'Find past summaries in your history']
    }
}[LANG];

if (!existsSync(join(EXT, 'manifest.json'))) { console.error('manca dist/lemonsqueezer: node scripts/build-brand.mjs lemonsqueezer --env prod --browser chromium'); process.exit(1); }
if (!process.env.OPENAI_API_KEY) { console.error('serve OPENAI_API_KEY'); process.exit(1); }

// --- mini backend locale: stesso codice di riassunto del backend vero ------------
const USER = { id: 'demo', email: 'demo@bifa.digital', name: 'Demo', plan: 'premium', usage: 3, trialRemaining: 0, marketingConsent: false, valid: true };
const api = createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = ''; for await (const c of req) raw += c;
    const path = req.url.split('?')[0];
    try {
        if (path.endsWith('/summarize-url')) {
            const b = JSON.parse(raw || '{}');
            const hasTranscript = typeof b.transcript === 'string';
            let text, title, isPdf = false;
            if (hasTranscript) { text = b.transcript.trim(); title = b.title || 'Video'; }
            else if (typeof b.text === 'string' && b.text.trim().length >= 50) { text = b.text.trim(); title = b.title || 'Contenuto web'; }
            else ({ text, title, isPdf } = await fetchWebContent(b.url));
            const sourceType = hasTranscript ? 'video' : 'web';
            const s = await summarizeWithOpenAI({
                url: b.url, title, text, language: b.lang || LANG, brand: 'lemonsqueezer', sourceType,
                summaryProfile: 'standard', squeeze: [10, 20, 50].includes(Number(b.squeeze)) ? Number(b.squeeze) : 20,
                videoDurationSeconds: hasTranscript ? Number(b.videoDurationSeconds) || undefined : undefined,
                description: hasTranscript ? b.description : undefined
            });
            console.log('  · riassunto reale:', sourceType, isPdf ? '(pdf)' : '', '-', String(title).slice(0, 50), '-', text.length, 'caratteri');
            return send(200, {
                url: b.url, title, sourceType, brand: 'lemonsqueezer',
                videoDurationSeconds: hasTranscript ? Number(b.videoDurationSeconds) || undefined : undefined,
                user: { usage: USER.usage, plan: 'premium', trialRemaining: 0 },
                summary: s.text, readingTimeMinutes: s.readingTimeMinutes, wordsCount: s.wordsCount, stats: s.stats
            });
        }
        if (path.endsWith('/auth/verify')) return send(200, USER);
        if (path.endsWith('/config')) return send(200, { limits: {} });
        return send(200, { ok: true, logged: false });
    } catch (e) { console.error('  ! mini-backend:', e.message); return send(500, { error: e.message, code: 'PROCESSING_ERROR' }); }
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const LOCAL = `http://127.0.0.1:${api.address().port}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });
rmSync(PROFILE, { recursive: true, force: true });

// macOS ignora --lang: la lingua dell'interfaccia si imposta sul solo browser di prova
// (Chrome for Testing) e si toglie alla fine.
const MAC_ID = 'com.google.chrome.for.testing';
const macLang = (on) => { if (process.platform !== 'darwin') return; try { execFileSync('defaults', on ? ['write', MAC_ID, 'AppleLanguages', '-array', LANG] : ['delete', MAC_ID, 'AppleLanguages']); } catch { /* gia' assente */ } };
macLang(true);
const ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: false, // le estensioni MV3 richiedono un browser con UI
    locale: LANG === 'it' ? 'it-IT' : 'en-US',
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--lang=${LANG}`],
    viewport: { width: 1280, height: 800 }
});

// Immagine finale: fascia gialla con la didascalia, sotto la schermata vera.
const fontB64 = (() => { try { const d = join(EXT, 'fonts'); const f = ['switzer-800.woff2', 'switzer-600.woff2'].map((n) => join(d, n)).find(existsSync); return f ? readFileSync(f).toString('base64') : ''; } catch { return ''; } })();
async function compose(n, layers) {
    const p = await ctx.newPage();
    await p.setViewportSize({ width: 1280, height: 800 });
    await p.setContent(`<!doctype html><html><head><style>
        ${fontB64 ? `@font-face{font-family:Cap;src:url(data:font/woff2;base64,${fontB64})}` : ''}
        body{margin:0;width:1280px;height:800px;overflow:hidden;background:#FFD400;font-family:Cap,Inter,-apple-system,'Helvetica Neue',sans-serif}
        .cap{height:112px;display:flex;align-items:center;padding:0 56px;font-size:40px;font-weight:700;letter-spacing:-.02em;color:#0D1117}
        .stage{position:absolute;left:56px;right:56px;top:112px;bottom:0;border-radius:14px 14px 0 0;overflow:hidden;background:#fff;box-shadow:0 18px 50px rgba(13,17,23,.28)}
        .stage>img.bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:top}
        .dim{position:absolute;inset:0;background:rgba(13,17,23,.3)}
        .pop{position:absolute;top:18px;right:28px;width:380px;border-radius:12px;box-shadow:0 24px 60px rgba(0,0,0,.45)}
    </style></head><body><div class="cap">${SET.captions[n - 1]}</div><div class="stage">${layers}</div></body></html>`);
    await p.waitForTimeout(500);
    const file = join(OUT, `${n}.png`);
    await p.screenshot({ path: file });
    await p.close();
    console.log('  ✓', file);
}
const img = (buf, cls = 'bg') => `<img class="${cls}" src="data:image/png;base64,${buf.toString('base64')}">`;

try {
    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 30000 });
    const extId = new URL(sw.url()).host;

    // Devia le chiamate al backend sul mini-server. Va rifatto se il worker riparte.
    const arm = async () => {
        [sw] = ctx.serviceWorkers();
        await sw.evaluate((local) => {
            if (globalThis.__armed) return;
            globalThis.__armed = true;
            const real = globalThis.fetch;
            globalThis.fetch = (u, i) => {
                const url = String(typeof u === 'string' ? u : u.url);
                const m = /^https:\/\/[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com\/[a-z]+(\/.*)$/.exec(url);
                return m ? real(local + m[1], i) : real(u, i);
            };
        }, LOCAL);
    };
    // Anche le pagine dell'estensione (popup, cronologia) chiamano il backend: stessa deviazione.
    await ctx.addInitScript((local) => {
        const real = window.fetch.bind(window);
        window.fetch = (u, i) => {
            const url = String(typeof u === 'string' ? u : u.url);
            const m = /^https:\/\/[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com\/[a-z]+(\/.*)$/.exec(url);
            return m ? real(local + m[1], i) : real(u, i);
        };
    }, LOCAL);
    const seed = async () => {
        await arm();
        await sw.evaluate(async ([user, lang]) => {
            await chrome.storage.local.set({ authToken: 'demo-token', user: { ...user, entitlements: { lemonsqueezer: { plan: 'premium' } } }, summaryLanguage: lang });
        }, [USER, LANG]);
    };
    await seed();
    console.log('estensione', extId, '· lingua interfaccia:', await sw.evaluate(() => chrome.i18n.getUILanguage()));

    const openModal = async (url, squeeze = 20) => {
        await seed();
        await sw.evaluate(async ([url, lang, squeeze]) => {
            const tabs = await chrome.tabs.query({});
            const tab = tabs.find((t) => t.url && t.url.split('#')[0] === url.split('#')[0]) || tabs.find((t) => t.url && t.url.startsWith(url.slice(0, 40)));
            if (!tab) throw new Error('tab non trovata: ' + url);
            await chrome.tabs.sendMessage(tab.id, { action: 'openSummaryModal', requestId: crypto.randomUUID(), url: tab.url, lang, squeeze, summaryProfile: 'standard', summaryModel: 'gpt-5-nano' });
        }, [url, LANG, squeeze]);
    };
    // Aspetta che una richiesta di riassunto sia arrivata al mini-server e sia tornata.
    const waitSummary = (timeout = 180000) => new Promise((resolve, reject) => {
        const t = setTimeout(() => { api.off('request', on); reject(new Error('nessun riassunto entro il tempo')); }, timeout);
        const on = (req, res) => { if (req.url.includes('/summarize-url')) res.on('finish', () => { clearTimeout(t); api.off('request', on); resolve(res.statusCode); }); };
        api.on('request', on);
    });

    // 1. Riassunto su un articolo
    let articlePng;
    const page = await ctx.newPage();
    await page.goto(SET.article, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(2500);
    articlePng = await page.screenshot();
    if (want(1)) {
        const done = waitSummary();
        await openModal(SET.article, 10);
        console.log('  1: stato', await done.catch((e) => e.message));
        await page.waitForTimeout(6000);
        await compose(1, img(await page.screenshot()));
    }

    // 2. Scelta della lunghezza: il popup vero sopra la pagina
    if (want(2)) {
        const popup = await ctx.newPage();
        await popup.setViewportSize({ width: 380, height: 200 });
        await popup.goto(`chrome-extension://${extId}/popup.html`);
        await popup.waitForTimeout(3000);
        const h = await popup.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
        await popup.setViewportSize({ width: 380, height: Math.min(Math.max(h, 300), 640) });
        await popup.waitForTimeout(400);
        const popPng = await popup.screenshot();
        await popup.close();
        await compose(2, img(articlePng) + '<div class="dim"></div>' + img(popPng, 'pop'));
    }
    await page.close();

    // 3. Video di YouTube
    if (want(3)) {
        const v = await ctx.newPage();
        await v.goto(SET.video, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await v.waitForTimeout(5000);
        const reject = v.locator('button:has-text("Rifiuta tutto"), button:has-text("Reject all")').first();
        if (await reject.count()) { await reject.click().catch(() => {}); await v.waitForTimeout(5000); }
        await v.evaluate(() => { const m = document.querySelector('video'); if (m) m.pause(); });
        const done = waitSummary(240000);
        await openModal(v.url());
        console.log('  3: stato', await done.catch((e) => e.message));
        await v.waitForTimeout(2500);
        // YouTube a volte blocca page.screenshot (attesa dei font): si passa dal protocollo DevTools.
        const cdp = await ctx.newCDPSession(v);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        await compose(3, img(Buffer.from(data, 'base64')));
        await v.close();
    }

    // 4. PDF: stesso messaggio che invia il popup; il risultato apre in una scheda
    if (want(4)) {
        const helper = await ctx.newPage();
        // history.html e non popup.html: il popup puo' chiudersi da solo.
        await helper.goto(`chrome-extension://${extId}/history.html`);
        await helper.waitForTimeout(1500);
        await seed();
        const done = waitSummary(240000);
        const opened = ctx.waitForEvent('page', { timeout: 240000, predicate: (p) => p.url().includes('summary.html') });
        await helper.evaluate(([url, lang]) => chrome.runtime.sendMessage({ action: 'summarizePdf', url, lang, squeeze: 20 }), [SET.pdf, LANG]);
        console.log('  4: stato', await done.catch((e) => e.message));
        const s = await opened;
        await s.setViewportSize({ width: 1280, height: 800 });
        await s.waitForTimeout(2500);
        await compose(4, img(await s.screenshot()));
        await s.close(); await helper.close().catch(() => {});
    }

    // 5. Cronologia
    if (want(5)) {
        await seed();
        const hp = await ctx.newPage();
        await hp.goto(`chrome-extension://${extId}/history.html`);
        await hp.waitForTimeout(2000);
        await compose(5, img(await hp.screenshot()));
        await hp.close();
    }
} catch (e) {
    console.error('errore:', e.stack);
    process.exitCode = 1;
} finally {
    await ctx.close().catch(() => {});
    macLang(false);
    api.close();
    await sleep(200);
}
