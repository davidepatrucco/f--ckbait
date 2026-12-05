// handler.mjs - Entry point per AWS Lambda - Updated 2025-09-28 with stats
import { summarizeWithOpenAI } from '../src/openai.mjs';
import { selectSummaryModel } from '../src/model-router.mjs';
import { validateSubscription } from '../src/subscription.mjs';
import { checkRateLimit, checkWindowLimit } from '../src/rate-limit.mjs';
import { fetchWebContent, assertPublicUrl, extractPdfText } from '../src/web-fetcher.mjs';
import { transcribeMedia } from '../src/transcribe.mjs';
import { CONTENT_LIMITS, PLAN_POLICY, publicLimits, applyOverrides, effectiveValues, POLICY_STATE, PREMIUM_DAILY_CAP, ANALYTICS_EVENTS_PER_IP_PER_MINUTE, TRANSCRIPTION_LIMITS } from '../src/policy.mjs';
import { CONFIG_SCHEMA, validateConfig, checkConsistency, readActiveConfig, writeConfig, listConfigVersions } from '../src/config-store.mjs';
import { createJob, getJob, updateJob, publicJobView, countUserJobs, reserveSlot, releaseSlot, getMonthlyMinutes, addMonthlyMinutes, MAX_ACTIVE_JOBS, MAX_JOBS_PER_DAY, MAX_MINUTES_PER_DAY } from '../src/transcribe-jobs.mjs';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';

// Client Lambda per invocare il worker di trascrizione (InvocationType Event).
const lambdaClient = new LambdaClient({ region: process.env.AWS_REGION || 'eu-west-1' });
import { loginWithGoogle, loginWithEmail, registerWithEmail, verifyAuthToken, requireAuth, canUserSummarize, incrementUsage, refundUsage, getEntitlement, clientUsage } from '../src/auth.mjs';
import { resolveBrandId, isValidBrand, getBrand, listBrands } from '../src/brands.mjs';
import { ARCHITECTURE_VERSION, API_VERSION, ENVIRONMENT } from '../src/config.mjs';
import { apiErrorBody } from '../src/errors.mjs';

// Request id dell'invocazione corrente (Lambda: un'invocazione per container).
// Incluso nell'envelope di ogni risposta per correlazione client/log.
let currentRequestId = null;
import { handleGoogleAuth } from '../src/auth-google.mjs';
import { logSummaryEvent, logClientEvent, logEvent, ALLOWED_EVENT_TYPES, CLIENT_ALLOWED_EVENT_TYPES, getUserStats, getGlobalStats, getTrendingDomains, deleteUserEvents } from '../src/analytics.mjs';
import { computePortfolioMetrics } from '../src/dashboard.mjs';
import { dashboardHtml } from '../src/dashboard-page.mjs';
import { getSecret } from '../src/secrets.mjs';
import { timingSafeEqual, createHmac } from 'node:crypto';

// Confronto a tempo costante di due stringhe (per la chiave admin).
function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const ab = Buffer.from(a), bb = Buffer.from(b);
    if (ab.length !== bb.length) return false;
    return timingSafeEqual(ab, bb);
}
import { getCachedSummary, setCachedSummary, shouldCacheUrl, getCacheStats, cleanExpiredCache } from '../src/cache.mjs';
import { 
    createCheckoutSession, 
    verifyCheckoutSession, 
    handleStripeWebhook,
    getUserSubscription,
    cancelSubscription,
    createPortalSession,
    reactivateSubscription,
    deleteUserSubscription,
    deleteStripeCustomers,
    canDeleteLocalData,
    getBrandPricing
} from '../src/payments.mjs';
import { deleteUser, updateMarketingConsent, markTrialUsed } from '../src/dynamodb.mjs';

// Origins are deployment configuration.  Do not ship a fake extension ID or
// fall back to a wildcard: callers from an unlisted web origin receive no CORS
// permission. Chrome extension host permissions do not need a wildcard here.
const ALLOWED_ORIGINS = new Set(
    (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
);

function getCorsHeaders(event) {
    const origin = event.headers?.origin || event.headers?.Origin || '';
    const headers = {
        'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Brand,X-Client,X-Client-Version',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
    };
    if (ALLOWED_ORIGINS.has(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers.Vary = 'Origin';
    }
    return headers;
}

// Factory function to create response handler bound to event
function withRequestId(body) {
    return (body && typeof body === 'object' && !Array.isArray(body))
        ? { request_id: currentRequestId, ...body }
        : body;
}

function createResponseFactory(event) {
    return (statusCode, body, additionalHeaders = {}) => {
        return {
            statusCode,
            headers: {
                ...getCorsHeaders(event),
                'Content-Type': 'application/json',
                ...additionalHeaders
            },
            body: JSON.stringify(withRequestId(body))
        };
    };
}

// Several routed handlers predate createResponseFactory. Keep their responses
// safe and consistent instead of letting them fail with ReferenceError.
function createResponse(statusCode, body, additionalHeaders = {}) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
            ...additionalHeaders
        },
        body: JSON.stringify(withRequestId(body))
    };
}

// Funzione per validare il payload
function validatePayload(body) {
    const errors = [];
    
    if (!body.url || typeof body.url !== 'string') {
        errors.push('URL è richiesto e deve essere una stringa');
    }
    
    if (!body.title || typeof body.title !== 'string') {
        errors.push('Title è richiesto e deve essere una stringa');
    }
    
    if (!body.text || typeof body.text !== 'string') {
        errors.push('Text è richiesto e deve essere una stringa');
    }
    
    if (body.text && body.text.length < 50) {
        errors.push('Il testo deve essere di almeno 50 caratteri');
    }
    
    if (body.text && body.text.length > 120000) {
        errors.push('Il testo non può superare i 120.000 caratteri');
    }
    
    const validLanguages = ['it', 'en', 'es', 'fr', 'de'];
    if (body.lang && !validLanguages.includes(body.lang)) {
        errors.push(`Lingua non supportata. Lingue valide: ${validLanguages.join(', ')}`);
    }
    
    return errors;
}

function isYouTubeUrl(value) {
    try {
        const hostname = new URL(value).hostname.replace(/^www\./, '');
        return hostname === 'youtube.com' || hostname === 'm.youtube.com' || hostname === 'youtu.be';
    } catch {
        return false;
    }
}

// Verifica se l'entitlement di un utente permette i riassunti di PDF.
// Funzione pura esportata per consentire test unitari senza DynamoDB.
export function canUsePdf(entitlement) {
    const plan = entitlement?.plan ?? 'free';
    return PLAN_POLICY[plan]?.pdf === true;
}

// L'endpoint legacy /summarize e' stato RIMOSSO (audit esterno, bloccante):
// verificava solo la PRESENZA dell'header x-api-key, senza validarne il valore ne'
// autenticare un utente. Una chiave inventata raggiungeva il modello: vettore di
// costo non autenticato, confermato in live. Nessun client attivo lo usava (il
// popup non ha piu' il concetto di apiKey), quindi si rimuove invece di autenticarlo.
// Il percorso in uso e' /summarize-url, che passa da requireAuth + quota.

// Handler per riassumere URL (con autenticazione)
export async function summarizeUrlHandler(event) {
    const startTime = Date.now();
    // Contesto per contare anche i riassunti falliti (summary_failed): riempito man
    // mano che la richiesta avanza, letto dal catch finale.
    const track = { event };
    const logFailed = (errorCode) => logSummaryEvent({
        eventType: 'summary_failed',
        userId: track.user?.id,
        userPlan: track.user ? getEntitlement(track.user, track.brandId).plan : undefined,
        brandId: track.brandId,
        url: track.url,
        contentType: track.contentType,
        durationMs: Date.now() - startTime,
        browser: event.headers?.['x-client'] || event.headers?.['X-Client'],
        clientVersion: event.headers?.['x-client-version'] || event.headers?.['X-Client-Version'],
        success: false,
        errorCode
    }).catch(() => null);
    console.log('[TIMING] Handler started at:', new Date().toISOString());
    
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }

        if (event.httpMethod !== 'POST') {
            return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
        }

        // Verifica autenticazione
        let user;
        try {
            user = await requireAuth(event);
        } catch (authError) {
            return createResponse(401, { error: authError.message, code: 'AUTH_REQUIRED' });
        }

        let body;
        const parseStartTime = Date.now();
        try {
            body = JSON.parse(event.body);
        } catch (error) {
            return createResponse(400, {
                error: 'Body della richiesta non valido',
                code: 'INVALID_JSON'
            });
        }
        console.log('[TIMING] JSON parse took:', Date.now() - parseStartTime, 'ms');
        
        if (!body.url || typeof body.url !== 'string') {
            return createResponse(400, {
                error: 'URL è richiesto e deve essere una stringa',
                code: 'MISSING_URL'
            });
        }

        // Brand: precedenza X-Brand header > body.brand > default. Quota e piano
        // sono indipendenti per brand. Un brand esplicito ma non valido è rifiutato.
        const rawBrand = event.headers?.['x-brand'] || event.headers?.['X-Brand'] || body.brand;
        if (rawBrand !== undefined && rawBrand !== null && rawBrand !== '' && !isValidBrand(rawBrand)) {
            return createResponse(400, apiErrorBody('INVALID_BRAND', { brand: rawBrand }));
        }
        const brandId = resolveBrandId(rawBrand);
        track.brandId = brandId; track.user = user; track.url = body.url;

        // Verifica limiti piano (per-brand)
        const usageCheck = canUserSummarize(user, brandId);
        if (usageCheck.canSummarize && getEntitlement(user, brandId).plan === 'premium') {
            try {
                await checkWindowLimit(`premiumday:${user.id}`, 'day', PREMIUM_DAILY_CAP);
            } catch (e) {
                const over = /Rate limit exceeded/.test(String(e?.message));
                await logFailed(over ? 'PREMIUM_DAILY_CAP' : 'RATE_LIMIT_UNAVAILABLE');
                return createResponse(429, apiErrorBody('USAGE_LIMIT_EXCEEDED', {
                    error: over ? `Hai raggiunto ${PREMIUM_DAILY_CAP} riassunti oggi. Il conteggio riparte domani.` : 'Servizio momentaneamente occupato, riprova tra poco.',
                    brand: brandId,
                    plan: 'premium'
                }));
            }
        }
        if (!usageCheck.canSummarize) {
            await logFailed('USAGE_LIMIT_EXCEEDED');
            return createResponse(429, apiErrorBody('USAGE_LIMIT_EXCEEDED', {
                error: usageCheck.reason,
                brand: brandId,
                plan: 'free',
                resetDate: usageCheck.resetDate
            }));
        }

        const hasTranscript = typeof body.transcript === 'string';
        track.contentType = hasTranscript ? 'video' : 'web';
        // Client-extracted page text: the extension reads the already-rendered DOM
        // in the user's browser and sends the article text. Preferred over the
        // server re-fetch because JSDOM+Readability on large pages exceeded API
        // Gateway's hard 29s limit (HTTP 504) and the re-fetch saw a different page.
        const hasPageText = !hasTranscript && typeof body.text === 'string' && body.text.trim().length >= 50;
        const videoDurationSeconds = Number(body.videoDurationSeconds);
        if (isYouTubeUrl(body.url) && !hasTranscript) {
            return createResponse(422, {
                error: 'Trascrizione YouTube non ricevuta dall’estensione',
                code: 'YOUTUBE_TRANSCRIPT_REQUIRED'
            });
        }
        if (hasTranscript && (body.transcript.length < 50 || body.transcript.length > 120000)) {
            return createResponse(400, {
                error: 'La trascrizione deve contenere tra 50 e 120.000 caratteri',
                code: 'INVALID_TRANSCRIPT'
            });
        }
        if (body.videoDurationSeconds !== undefined && (!Number.isFinite(videoDurationSeconds) || videoDurationSeconds < 1 || videoDurationSeconds > 86400)) {
            return createResponse(400, { error: 'Durata video non valida', code: 'INVALID_VIDEO_DURATION' });
        }

        const language = body.lang || 'it';
        const summaryProfile = ['ultra', 'standard', 'detailed'].includes(body.summaryProfile)
            ? body.summaryProfile
            : 'standard';
        // squeeze = % del testo originale da mantenere nella sintesi (10/20/50). Default 20.
        const squeeze = [10, 20, 50].includes(Number(body.squeeze)) ? Number(body.squeeze) : 20;

        let text;
        let title;
        let isPdf = false;
        let fetchTime = 0;
        let videoDescription = '';
        let videoComments = [];
        if (hasTranscript) {
            text = body.transcript.trim();
            title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Video';
            videoDescription = typeof body.description === 'string' ? body.description.trim().slice(0, 5000) : '';
            videoComments = Array.isArray(body.comments)
                ? body.comments.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim().slice(0, 500)).slice(0, 50)
                : [];
            console.log('Using client-provided video transcript:', { textLength: text.length, descriptionLength: videoDescription.length, comments: videoComments.length });
        } else if (hasPageText) {
            // Anche content.maxTextChars cambiato a runtime: il browser manda fino a quel valore.
            const MAX_CLIENT_TEXT = Math.max(CONTENT_LIMITS.maxClientTextChars, CONTENT_LIMITS.maxTextChars);
            text = body.text.trim().slice(0, MAX_CLIENT_TEXT);
            title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Contenuto web';
            console.log('Using client-extracted page text:', { textLength: text.length });
        } else {
            console.log('[TIMING] Starting fetch for URL:', body.url);
            const fetchStartTime = Date.now();
            try {
                ({ text, title, isPdf } = await fetchWebContent(body.url));
            } catch (fetchErr) {
                const m = String(fetchErr?.message || '');
                // Casi noti: messaggio chiaro al client (non un 500 generico).
                if (/TOO_LONG/.test(m)) { await logFailed('CONTENT_TOO_LONG'); return createResponse(400, { error: 'TOO_LONG', code: 'CONTENT_TOO_LONG' }); }
                if (/BOT_CHALLENGE/.test(m)) { await logFailed('BOT_CHALLENGE'); return createResponse(400, { error: 'BOT_CHALLENGE', code: 'BOT_CHALLENGE' }); }
                throw fetchErr;
            }
            // Gate PDF: va prima di incrementUsage per non consumare quota.
            // La cache non può aggirare il gate perché viene letta solo dopo il booking.
            if (isPdf) track.contentType = 'pdf';
            if (isPdf && !canUsePdf(getEntitlement(user, brandId))) {
                await logFailed('PREMIUM_REQUIRED');
                return createResponse(403, {
                    error: 'PDF summaries are a Premium feature.',
                    code: 'PREMIUM_REQUIRED',
                    feature: 'pdf',
                    brand: brandId
                });
            }
            fetchTime = Date.now() - fetchStartTime;
            console.log('[TIMING] Web fetch took:', fetchTime, 'ms');
        }
        
        if (!text || text.length < 50) {
            await logFailed('INSUFFICIENT_CONTENT');
            return createResponse(400, {
                error: 'Non è possibile estrarre contenuto sufficiente da questo URL',
                code: 'INSUFFICIENT_CONTENT'
            });
        }
        
        console.log(`[TIMING] Extracted ${text.length} characters from URL`);

        const sourceType = hasTranscript ? 'video' : 'web';
        const brandConfig = getBrand(brandId);
        // Routing cost-aware: piano dell'utente per (brand) + lunghezza contenuto.
        // Calcolato qui così la cache key riflette il modello effettivo.
        const summaryModel = selectSummaryModel({
            requestedModel: body.summaryModel,
            plan: getEntitlement(user, brandId).plan,
            wordCount: text.trim().split(/\s+/).filter(Boolean).length
        });
        const cacheInput = {
            brandId,
            promptProfile: brandConfig.promptProfile,
            outputSchema: brandConfig.outputSchema,
            url: body.url,
            text,
            language,
            summaryProfile,
            squeeze,
            model: summaryModel,
            sourceType,
            videoDurationSeconds: hasTranscript ? videoDurationSeconds : 0,
            description: hasTranscript ? videoDescription : '',
            comments: hasTranscript ? videoComments : []
        };
        // Prenotazione atomica della quota PRIMA di OpenAI (anti-race + anti-abuso costo):
        // se già al limite → 429; refund se il summary a valle fallisce.
        try {
            user = await incrementUsage(user, brandId);
        } catch (e) {
            if (e.code === 'USAGE_LIMIT_REACHED') {
                await logFailed('USAGE_LIMIT_EXCEEDED');
                const entLim = getEntitlement(user, brandId);
                return createResponse(429, apiErrorBody('USAGE_LIMIT_EXCEEDED', {
                    error: 'Riassunti gratuiti esauriti', brand: brandId, plan: 'free', resetDate: entLim.usage.resetDate
                }));
            }
            throw e;
        }

        // Cache solo per lo schema summary (Lemon): gli schemi strutturati (es. Scout)
        // hanno un payload diverso e per ora non vengono cache-ati.
        const cacheable = shouldCacheUrl(body.url) && brandConfig.outputSchema === 'summary';
        if (cacheable) {
            const cacheStartTime = Date.now();
            const cachedSummary = await getCachedSummary(cacheInput);
            if (cachedSummary) {
                console.log('[CACHE] Content hash hit:', { elapsedMs: Date.now() - cacheStartTime });
                // Quota già prenotata sopra; il cache-hit consuma la prenotazione.
                const entHit = getEntitlement(user, brandId);
                await logSummaryEvent({
                    userId: user.id,
                    userPlan: entHit.plan,
                    brandId,
                    url: body.url,
                    language,
                    contentType: isPdf ? 'pdf' : sourceType,
                    cached: true,
                    durationMs: Date.now() - startTime,
                    browser: event.headers?.['x-client'] || event.headers?.['X-Client'],
                    clientVersion: event.headers?.['x-client-version'] || event.headers?.['X-Client-Version'],
                    success: true
                });
                return createResponse(200, {
                    summary: cachedSummary.summary,
                    readingTimeMinutes: cachedSummary.readingTimeMinutes,
                    wordsCount: cachedSummary.wordsCount,
                    stats: cachedSummary.stats,
                    url: body.url,
                    title: title || cachedSummary.title,
                    sourceType,
                    videoDurationSeconds: hasTranscript ? videoDurationSeconds : undefined,
                    cached: true,
                    cachedAt: cachedSummary.cachedAt,
                    cacheHits: cachedSummary.cacheHits,
                    user: { usage: clientUsage(entHit), plan: entHit.plan, trialRemaining: entHit.trialRemaining }
                });
            }
            console.log('[CACHE] Content hash miss:', { elapsedMs: Date.now() - cacheStartTime });
        }
        
        const openaiStartTime = Date.now();
        console.log('[TIMING] Starting OpenAI call...');
        let summary;
        try {
            summary = await summarizeWithOpenAI({
                url: body.url,
                title: title,
                text: text,
                language: body.lang || 'it',
                brand: brandId,
                sourceType,
                summaryProfile,
                squeeze,
                model: summaryModel,
                videoDurationSeconds: hasTranscript ? videoDurationSeconds : undefined,
                description: hasTranscript ? videoDescription : undefined,
                comments: hasTranscript ? videoComments : undefined
            });
        } catch (err) {
            // Summary fallito dopo la prenotazione → refund della quota.
            await refundUsage(user, brandId);
            throw err;
        }
        const openaiTime = Date.now() - openaiStartTime;
        console.log('[TIMING] OpenAI call took:', openaiTime, 'ms');

        // Il testo del riassunto non va nei log: dice cosa ha letto l'utente.
        console.log('Summary received, keys:', Object.keys(summary || {}).join(','));

        if (!summary || (!summary.text && !summary.output)) {
            console.error('Summary object is invalid, type:', typeof summary);
            await refundUsage(user, brandId); // refund: prenotazione non onorata
            await logFailed('INVALID_OPENAI_RESPONSE');
            return createResponse(500, {
                error: 'Risposta OpenAI non valida',
                code: 'INVALID_OPENAI_RESPONSE'
            });
        }

        // Quota già prenotata prima di OpenAI; qui riflettiamo solo lo stato aggiornato.
        const entitlement = getEntitlement(user, brandId);

        // SALVA IN CACHE SE POSSIBILE (solo schema summary)
        if (cacheable && summary.text) {
            console.log('[CACHE] Saving to cache...');
            try {
                const processingTime = Date.now() - startTime;
                await setCachedSummary(cacheInput, {
                    title: title || 'Contenuto web',
                    summary: summary.text,
                    readingTimeMinutes: summary.readingTimeMinutes,
                    wordsCount: summary.wordsCount,
                    stats: summary.stats,
                    charsInput: text.length,
                    processingTimeMs: processingTime
                });
                console.log('[CACHE] Successfully cached summary');
            } catch (cacheError) {
                console.warn('[CACHE] Failed to save to cache:', cacheError.message);
                // Non fallire per errori di cache
            }
        }

        // Log analytics event
        try {
            const analyticsTime = Date.now() - startTime;
            await logSummaryEvent({
                userId: user.id,
                userEmail: user.email,
                userPlan: entitlement.plan,
                brandId,
                url: body.url,
                title: title || 'Contenuto web',
                language: language,
                charsInput: text.length,
                charsOutput: summary.text ? summary.text.length : JSON.stringify(summary.output || {}).length,
                inputTokens: summary.usage?.input_tokens || 0,
                outputTokens: summary.usage?.output_tokens || 0,
                costEstimate: summary.usage?.cost_estimate || 0,
                durationMs: analyticsTime,
                contentType: isPdf ? 'pdf' : sourceType,
                cached: false,
                userAgent: event.headers?.['User-Agent'],
                browser: event.headers?.['x-client'] || event.headers?.['X-Client'],
                clientVersion: event.headers?.['x-client-version'] || event.headers?.['X-Client-Version'],
                success: true
            });
        } catch (analyticsError) {
            console.warn('Analytics logging failed:', analyticsError.message);
            // Non fallire il riassunto per errori analytics
        }
        
        const totalTime = Date.now() - startTime;
        console.log('[TIMING] Total request time:', totalTime, 'ms');
        console.log('[TIMING] Breakdown - Fetch:', fetchTime, 'ms, OpenAI:', openaiTime, 'ms, Other:', totalTime - fetchTime - openaiTime, 'ms');
        
        // Schema summary (Lemon): risposta legacy invariata. Altri schemi (es. Scout):
        // envelope generico con `output` strutturato.
        const baseResponse = {
            url: body.url,
            title: title || 'Contenuto web',
            sourceType: hasTranscript ? 'video' : 'web',
            videoDurationSeconds: hasTranscript && Number.isFinite(videoDurationSeconds) ? videoDurationSeconds : undefined,
            brand: brandId,
            user: { usage: clientUsage(entitlement), plan: entitlement.plan, trialRemaining: entitlement.trialRemaining }
        };
        if (summary.text) {
            return createResponse(200, {
                ...baseResponse,
                summary: summary.text,
                readingTimeMinutes: summary.readingTimeMinutes,
                wordsCount: summary.wordsCount,
                stats: summary.stats
            });
        }
        return createResponse(200, {
            ...baseResponse,
            schema: summary.schema,
            output: summary.output,
            stats: summary.stats
        });
        
    } catch (error) {
        console.error('Error in summarizeUrlHandler:', error);
        await logFailed(String(error?.code || error?.message || 'PROCESSING_ERROR').slice(0, 60));
        console.error('Error message:', error.message);
        console.error('Error stack:', error.stack);
        
        if (error.message.includes('Failed to fetch')) {
            return createResponse(400, {
                error: 'Non è possibile accedere all\'URL specificato',
                code: 'URL_NOT_ACCESSIBLE'
            });
        }
        
        if (error.message.includes('rate limit')) {
            return createResponse(429, {
                error: 'Troppe richieste. Riprova più tardi.',
                retryAfter: 60
            });
        }
        
        return createResponse(500, {
            error: 'Errore nel processare l\'URL: ' + error.message,
            code: 'PROCESSING_ERROR'
        });
    }
}



// Handler per verificare token di autenticazione
// Corpo di /auth/verify. Piano, quota e prove vanno letti dall'entitlement del brand
// richiesto: `user.plan`/`user.usage` sono i campi legacy del brand di default, quindi
// gli altri brand mostravano la quota di LemonSqueezer, e senza `trialRemaining` il
// popup ricadeva su "0/1 riassunti" pur con prove ancora disponibili.
export function buildVerifyBody(user, brandId) {
    const ent = getEntitlement(user, brandId);
    return {
        id: user.id,
        email: user.email,
        name: user.name,
        picture: user.picture,
        plan: ent.plan,
        usage: clientUsage(ent),
        trialRemaining: ent.trialRemaining,
        // Consenso marketing letto dal record utente (default false se mai espresso).
        marketingConsent: user.marketingConsent === true,
        valid: true
    };
}

export async function authVerifyHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'POST') {
            return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
        }
        
        // Estrai token dall'header Authorization
        const authHeader = event.headers['Authorization'] || event.headers['authorization'];
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return createResponse(401, { error: 'Token di autorizzazione mancante' });
        }
        
        const token = authHeader.substring(7);
        
        // Verifica token
        const user = await verifyAuthToken(token);
        const brandId = resolveBrandId(event.headers['x-brand'] || event.headers['X-Brand']);

        return createResponse(200, buildVerifyBody(user, brandId));
        
    } catch (error) {
        console.error('Error in authVerifyHandler:', error);
        return createResponse(401, { 
            error: 'Token non valido: ' + error.message,
            valid: false
        });
    }
}

// Handler per login legacy (placeholder)
// Accesso solo con Google (decisione 2026-11-22): la registrazione con email e
// password non verificava l'indirizzo, quindi permetteva account gratuiti infiniti
// e di occupare l'email di un altro. Gli endpoint restano per rispondere con un
// messaggio chiaro alle versioni vecchie dell'estensione.
function passwordLoginGone(event) {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
    }
    return createResponse(410, {
        error: "L'accesso con email e password non è più disponibile. Accedi con Google: con la stessa email ritrovi il tuo account.",
        code: 'PASSWORD_LOGIN_REMOVED'
    });
}
export async function authLoginHandler(event) { return passwordLoginGone(event); }
export async function authRegisterHandler(event) { return passwordLoginGone(event); }

// Handler per health check
export async function healthHandler(event) {
    return createResponse(200, {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        version: '1.0.0',
        architectureVersion: ARCHITECTURE_VERSION,
        apiVersion: API_VERSION,
        environment: ENVIRONMENT,
        brands: listBrands()
    });
}

// Handler cancellazione account (E14-008): rimuove utente + subscription.
// La cronologia è client-side (chrome.storage), non lato server.
export async function accountDeleteHandler(event) {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
    }
    if (event.httpMethod !== 'POST' && event.httpMethod !== 'DELETE') {
        return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
    }
    let user;
    try {
        user = await requireAuth(event);
    } catch (authError) {
        return createResponse(401, apiErrorBody('AUTH_REQUIRED'));
    }
    try {
        // Se un abbonamento non e' stato annullato su Stripe, NON si cancellano i
        // dati locali: l'addebito continuerebbe e non resterebbe traccia con cui
        // fermarlo. Si risponde con un errore ritentabile.
        const subs = await deleteUserSubscription(user.id);
        if (!canDeleteLocalData(subs)) {
            console.error('account/delete interrotto: abbonamenti non annullati', subs);
            return createResponse(503, {
                error: 'Non è stato possibile annullare l’abbonamento. Riprova tra poco: nessun dato è stato cancellato.',
                code: 'SUBSCRIPTION_CANCEL_FAILED',
                retryable: true
            });
        }
        // L'impronta va scritta PRIMA di cancellare l'utente: se fallisse dopo,
        // chi si riregistra riavrebbe le prove gratuite.
        await markTrialUsed(user.email);
        await deleteUser(user.id);
        // Pulizia del resto: un errore qui non riporta in vita l'account, si registra.
        const customerIds = [...(subs.customerIds || []),
            ...Object.values(user.entitlements || {}).map((e) => e?.stripe_customer_id)];
        const stripeCustomers = await deleteStripeCustomers(customerIds).catch((e) => ({ errors: 1, message: e.message }));
        const events = await deleteUserEvents(user.id).catch((e) => { console.error('Cancellazione eventi fallita:', e.message); return -1; });
        console.log('Account deleted:', user.id, JSON.stringify({ stripeCustomers, events }));
        return createResponse(200, { deleted: true, userId: user.id });
    } catch (error) {
        console.error('Account deletion error:', error.message);
        return createResponse(500, apiErrorBody('INTERNAL_ERROR'));
    }
}

// Handler consenso marketing (GDPR art. 6.1.a e 7): aggiorna il flag per l'utente
// autenticato. Il consenso è separato dai Termini, non è pre-selezionato, è liberamente
// revocabile. Il server registra: granted, timestamp, sorgente, versione del testo.
export async function accountMarketingConsentHandler(event) {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
    }
    if (event.httpMethod !== 'POST') {
        return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
    }
    let user;
    try {
        user = await requireAuth(event);
    } catch (authError) {
        return createResponse(401, apiErrorBody('AUTH_REQUIRED'));
    }
    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return createResponse(400, { error: 'Body non valido', code: 'INVALID_JSON' }); }
    if (typeof body.granted !== 'boolean') {
        return createResponse(400, { error: 'Il campo "granted" deve essere un booleano', code: 'INVALID_REQUEST' });
    }
    try {
        const result = await updateMarketingConsent(user.id, body.granted);
        console.log('Marketing consent updated:', user.id, body.granted);
        return createResponse(200, result);
    } catch (error) {
        console.error('Error in accountMarketingConsentHandler:', error.message);
        return createResponse(500, apiErrorBody('INTERNAL_ERROR'));
    }
}

// Handler ingestione eventi funnel dal client (estensione). Solo metadati.
// Auth opzionale: se presente attribuisce all'utente, altrimenti anonimo.
export async function analyticsEventHandler(event) {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
    }
    if (event.httpMethod !== 'POST') {
        return createResponse(405, apiErrorBody('INTERNAL_ERROR', { error: 'Metodo non supportato. Usa POST.' }));
    }
    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return createResponse(400, apiErrorBody('INVALID_JSON')); }

    if (!CLIENT_ALLOWED_EVENT_TYPES.has(body.event_type)) {
        return createResponse(400, apiErrorBody('INVALID_REQUEST', { error: 'event_type non valido o non consentito dal client', allowed: [...CLIENT_ALLOWED_EVENT_TYPES] }));
    }
    const rawBrand = event.headers?.['x-brand'] || event.headers?.['X-Brand'] || body.brand;
    if (rawBrand && !isValidBrand(rawBrand)) {
        return createResponse(400, apiErrorBody('INVALID_BRAND', { brand: rawBrand }));
    }
    const brandId = resolveBrandId(rawBrand);

    // Auth opzionale
    let user = null;
    try { user = await requireAuth(event); } catch { /* anonimo */ }

    // Endpoint senza login: tetto per indirizzo IP, altrimenti chiunque puo'
    // gonfiare le metriche e i costi di scrittura. Oltre il tetto l'evento si
    // scarta in silenzio (200), cosi' l'estensione non ritenta.
    const ip = event.requestContext?.identity?.sourceIp || 'unknown';
    try {
        await checkWindowLimit(`evt:${ip}`, 'minute', ANALYTICS_EVENTS_PER_IP_PER_MINUTE);
    } catch {
        return createResponse(200, { logged: false, event_type: body.event_type, brand: brandId });
    }

    const eventId = await logClientEvent({
        eventType: body.event_type,
        userId: user?.id || null,
        userPlan: user ? getEntitlement(user, brandId).plan : null,
        brandId,
        url: typeof body.url === 'string' ? body.url : undefined,
        browser: event.headers?.['x-client'] || event.headers?.['X-Client'],
        clientVersion: event.headers?.['x-client-version'] || event.headers?.['X-Client-Version']
    });
    return createResponse(200, { logged: !!eventId, event_id: eventId, event_type: body.event_type, brand: brandId });
}

// Autorizzazione dashboard: chiave admin (header X-Admin-Key o ?key=) OPPURE JWT admin.
// La chiave (SSM /reading-intelligence/<env>/dashboard-admin-key) rende la dashboard usabile
// con una sola URL bookmarkabile, senza login né estrazione di token.
// Sessione firmata per la dashboard. Serve perche' la pagina rimuove la chiave
// dall'URL dopo il primo caricamento: senza sessione, un semplice reload tornerebbe
// non autenticato. Il cookie contiene una scadenza e un HMAC, non la chiave.
const ADMIN_SESSION_MAX_AGE_S = 8 * 60 * 60;

function adminSessionSign(expEpoch, key) {
    return createHmac('sha256', key).update(`admin:${expEpoch}`).digest('base64url');
}

export function adminSessionToken(key, now = Date.now()) {
    const exp = Math.floor(now / 1000) + ADMIN_SESSION_MAX_AGE_S;
    return `${exp}.${adminSessionSign(exp, key)}`;
}

export function adminSessionValid(token, key, now = Date.now()) {
    if (!token || !key) return false;
    const [expRaw, sig] = String(token).split('.');
    const exp = Number(expRaw);
    if (!Number.isFinite(exp) || !sig) return false;
    if (exp * 1000 <= now) return false;           // scaduta
    return safeEqual(sig, adminSessionSign(exp, key));
}

function readCookie(event, name) {
    const raw = event.headers?.cookie || event.headers?.Cookie || '';
    for (const part of String(raw).split(';')) {
        const [k, ...v] = part.trim().split('=');
        if (k === name) return decodeURIComponent(v.join('='));
    }
    return null;
}

async function dashboardAuthorized(event) {
    const cookie = readCookie(event, 'adm_session');
    if (cookie) {
        try { const key = await getSecret('DASHBOARD_ADMIN_KEY'); if (adminSessionValid(cookie, key)) return true; }
        catch { /* chiave non configurata */ }
    }
    const provided = event.headers?.['x-admin-key'] || event.headers?.['X-Admin-Key'];
    if (provided) {
        try { const key = await getSecret('DASHBOARD_ADMIN_KEY'); if (key && safeEqual(provided, key)) return true; }
        catch { /* chiave non configurata */ }
    }
    try { const u = await requireAuth(event); if (u && u.role === 'admin') return true; }
    catch { /* non admin */ }
    return false;
}

// Dashboard interna (#4): metriche portfolio per brand. Gated da chiave admin o JWT admin.
export async function adminMetricsHandler(event) {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
    }
    if (event.httpMethod !== 'GET') {
        return createResponse(405, apiErrorBody('INTERNAL_ERROR', { error: 'Metodo non supportato. Usa GET.' }));
    }
    if (!(await dashboardAuthorized(event))) {
        return createResponse(401, { error: 'Chiave admin mancante o non valida', code: 'ADMIN_REQUIRED' });
    }
    const q = event.queryStringParameters || {};
    const days = Math.min(Math.max(parseInt(q.days || '30', 10) || 30, 1), 365);
    const brand = q.brand && isValidBrand(q.brand) ? q.brand : null;

    const metrics = await computePortfolioMetrics({ days });
    if (brand) {
        return createResponse(200, {
            period: metrics.period, assumptions: metrics.assumptions,
            brand, metrics: metrics.brands[brand],
            comparison: metrics.comparison.filter(c => c.brand === brand)
        });
    }
    return createResponse(200, metrics);
}

// Prezzi pubblici (single-source): importi reali da Stripe (fallback finché i Price
// non esistono). Nessun auth; CORS aperto perché letto dal sito marketing cross-origin.
export async function pricingHandler(event) {
    const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,X-Brand'
    };
    if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: cors, body: '' };
    if (event.httpMethod !== 'GET') return { statusCode: 405, headers: cors, body: JSON.stringify({ error: 'Usa GET' }) };
    const json = (obj) => ({ statusCode: 200, headers: { ...cors, 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
    // Non esporre `source` (stripe|fallback) nel payload pubblico: si espone solo
    // il booleano `configured`, che al client serve per decidere se mostrare la CTA
    // di acquisto (senza price id il checkout fallirebbe).
    const pub = (p) => ({ brand: p.brand, monthly: pubPlan(p.monthly), yearly: pubPlan(p.yearly), configured: Boolean(p.configured) });
    const pubPlan = (x) => ({ amount: x.amount, currency: x.currency, interval: x.interval });
    try {
        const q = event.queryStringParameters || {};
        if (q.brand) {
            if (!isValidBrand(q.brand)) return { statusCode: 400, headers: cors, body: JSON.stringify(apiErrorBody('INVALID_BRAND', { brand: q.brand })) };
            return json(pub(await getBrandPricing(q.brand)));
        }
        const brands = {};
        for (const b of listBrands()) brands[b] = pub(await getBrandPricing(b));
        return json({ brands });
    } catch (e) {
        console.error('Error in pricingHandler:', e);
        return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'Errore recupero prezzi' }) };
    }
}

// Dashboard interna (#4): shell HTML servita same-origin (i fetch a /admin/metrics
// non passano da CORS). La pagina chiede il token admin; nessun dato inline.
export async function adminDashboardHandler(event) {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
    }
    // La shell HTML era servita senza autenticazione. Non contiene dati ne'
    // segreti, ma divulga l'esistenza e la forma della dashboard interna: con la
    // chiave gia' richiesta da /admin/metrics, non c'e' motivo di lasciarla aperta.
    // Accesso: modulo con la chiave inviata in POST (mai nell'indirizzo, che
    // finisce in cronologia e nei log). Se giusta, cookie di sessione e ritorno
    // alla pagina con GET.
    if (event.httpMethod === 'POST') {
        let provided = '';
        try {
            const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
            provided = new URLSearchParams(raw).get('key') || '';
        } catch { /* corpo non valido */ }
        let key = null;
        try { key = await getSecret('DASHBOARD_ADMIN_KEY'); } catch { /* non configurata */ }
        if (key && provided && safeEqual(provided, key)) {
            return {
                statusCode: 303,
                headers: {
                    Location: event.path || '/admin/dashboard',
                    'Set-Cookie': `adm_session=${adminSessionToken(key)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ADMIN_SESSION_MAX_AGE_S}`,
                    'Cache-Control': 'no-store'
                },
                body: ''
            };
        }
    }
    if (!(await dashboardAuthorized(event))) {
        return {
            statusCode: 401,
            headers: {
                ...getCorsHeaders(event),
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'WWW-Authenticate': 'Bearer realm="admin"'
            },
            body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accesso</title>'
                + '<form method="post" style="font:15px system-ui;max-width:320px;margin:15vh auto;display:grid;gap:10px">'
                + '<label for="k">Chiave admin</label><input id="k" name="key" type="password" autocomplete="current-password" required autofocus>'
                + '<button type="submit">Entra</button></form>'
        };
    }
    // Sessione firmata: la pagina ripulisce la chiave dall'URL, quindi senza
    // cookie un reload risulterebbe non autenticato.
    // SameSite=Strict: nessuna richiesta cross-site puo' usarla, nemmeno una POST
    // verso /admin/config.
    const headers = {
        ...getCorsHeaders(event),
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
    };
    try {
        const key = await getSecret('DASHBOARD_ADMIN_KEY');
        if (key) {
            headers['Set-Cookie'] = `adm_session=${adminSessionToken(key)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ADMIN_SESSION_MAX_AGE_S}`;
        }
    } catch { /* senza chiave configurata non si emette sessione */ }
    return { statusCode: 200, headers, body: dashboardHtml() };
}

// Handler per statistiche utente
export async function userStatsHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'GET') {
            return createResponse(405, { error: 'Metodo non supportato. Usa GET.' });
        }

        // Verifica autenticazione
        const user = await requireAuth(event);
        
        // Ottieni parametri query
        const days = parseInt(event.queryStringParameters?.days || '30', 10);
        
        if (days < 1 || days > 365) {
            return createResponse(400, { error: 'Il parametro days deve essere tra 1 e 365' });
        }
        
        const stats = await getUserStats(user.id, days);
        
        return createResponse(200, {
            stats,
            user: {
                id: user.id,
                email: user.email,
                plan: user.plan
            },
            period: `${days} giorni`
        });
        
    } catch (error) {
        console.error('Error in userStatsHandler:', error);
        
        if (error.message.includes('Token non valido') || error.message.includes('autorizzazione mancante')) {
            return createResponse(401, { error: error.message, code: 'AUTH_REQUIRED' });
        }
        
        return createResponse(500, { error: 'Errore recupero statistiche utente' });
    }
}

// Handler per statistiche globali (admin only)
export async function globalStatsHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'GET') {
            return createResponse(405, { error: 'Metodo non supportato. Usa GET.' });
        }

        // Verifica autenticazione e autorizzazione admin
        const user = await requireAuth(event);

        // Admin authorization check - required for sensitive analytics
        if (user.role !== 'admin') {
            return createResponse(403, {
                error: 'Accesso riservato agli amministratori',
                code: 'ADMIN_REQUIRED'
            });
        }
        
        const days = parseInt(event.queryStringParameters?.days || '7', 10);
        
        if (days < 1 || days > 90) {
            return createResponse(400, { error: 'Il parametro days deve essere tra 1 e 90' });
        }
        
        const stats = await getGlobalStats(days);
        
        return createResponse(200, {
            stats,
            period: `${days} giorni`,
            generated_at: new Date().toISOString()
        });
        
    } catch (error) {
        console.error('Error in globalStatsHandler:', error);
        
        if (error.message.includes('Token non valido') || error.message.includes('autorizzazione mancante')) {
            return createResponse(401, { error: error.message, code: 'AUTH_REQUIRED' });
        }
        
        return createResponse(500, { error: 'Errore recupero statistiche globali' });
    }
}

// Handler per trending domains
export async function trendingDomainsHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'GET') {
            return createResponse(405, { error: 'Metodo non supportato. Usa GET.' });
        }

        // Solo admin: fa uno Scan dell'intera tabella analytics e mostra i domini di tutti gli utenti.
        if (!(await dashboardAuthorized(event))) return createResponse(401, { error: 'Non autorizzato', code: 'AUTH_REQUIRED' });
        const days = parseInt(event.queryStringParameters?.days || '7', 10);
        const limit = parseInt(event.queryStringParameters?.limit || '20', 10);
        
        if (days < 1 || days > 30) {
            return createResponse(400, { error: 'Il parametro days deve essere tra 1 e 30' });
        }
        
        if (limit < 1 || limit > 100) {
            return createResponse(400, { error: 'Il parametro limit deve essere tra 1 e 100' });
        }
        
        const trending = await getTrendingDomains(days, limit);
        
        return createResponse(200, {
            trending_domains: trending,
            period: `${days} giorni`,
            limit,
            generated_at: new Date().toISOString()
        });
        
    } catch (error) {
        console.error('Error in trendingDomainsHandler:', error);
        return createResponse(500, { error: 'Errore recupero domini trending' });
    }
}

// Handler per statistiche cache
export async function cacheStatsHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'GET') {
            return createResponse(405, { error: 'Metodo non supportato. Usa GET.' });
        }

        // Solo admin (chiave, cookie o JWT admin): un utente qualsiasi non deve vedere la cache.
        if (!(await dashboardAuthorized(event))) return createResponse(401, { error: 'Non autorizzato', code: 'AUTH_REQUIRED' });
        const user = { email: 'admin' };
        
        const stats = await getCacheStats();
        
        return createResponse(200, {
            cache_stats: stats,
            generated_at: new Date().toISOString(),
            generated_by: user.email
        });
        
    } catch (error) {
        console.error('Error in cacheStatsHandler:', error);
        
        if (error.message.includes('Token non valido') || error.message.includes('autorizzazione mancante')) {
            return createResponse(401, { error: error.message, code: 'AUTH_REQUIRED' });
        }
        
        return createResponse(500, { error: 'Errore recupero statistiche cache' });
    }
}

// Handler per pulizia cache
export async function cleanCacheHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'POST') {
            return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
        }

        // Solo admin: la pulizia costa letture/scritture DynamoDB.
        if (!(await dashboardAuthorized(event))) return createResponse(401, { error: 'Non autorizzato', code: 'AUTH_REQUIRED' });
        const user = { email: 'admin' };
        
        const result = await cleanExpiredCache();
        
        return createResponse(200, {
            result,
            cleaned_at: new Date().toISOString(),
            cleaned_by: user.email
        });
        
    } catch (error) {
        console.error('Error in cleanCacheHandler:', error);
        
        if (error.message.includes('Token non valido') || error.message.includes('autorizzazione mancante')) {
            return createResponse(401, { error: error.message, code: 'AUTH_REQUIRED' });
        }
        
        return createResponse(500, { error: 'Errore pulizia cache' });
    }
}

// Handler per creare sessione checkout Stripe
export async function createCheckoutHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'POST') {
            return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
        }

        // Richiede autenticazione
        const user = await requireAuth(event);
        
        let body;
        try {
            body = JSON.parse(event.body);
        } catch (error) {
            return createResponse(400, { error: 'Body della richiesta non valido', code: 'INVALID_JSON' });
        }

        const planType = body.planType || 'premium_monthly';

        if (!['premium_monthly', 'premium_yearly'].includes(planType)) {
            return createResponse(400, { error: 'Piano non valido. Usa premium_monthly o premium_yearly.' });
        }

        // Brand corrente: checkout crea la subscription del brand giusto (vita commerciale separata).
        const checkoutBrand = resolveBrandId(event.headers?.['x-brand'] || event.headers?.['X-Brand'] || body.brand);
        // Un secondo checkout con abbonamento gia' attivo creerebbe una seconda
        // subscription fatturata. Chi ha cancellato a fine periodo resta premium e
        // deve riattivare, non ricomprare.
        if (getEntitlement(user, checkoutBrand).plan === 'premium') {
            return createResponse(409, { error: 'Abbonamento già attivo per questo brand.', code: 'ALREADY_SUBSCRIBED' });
        }
        const checkoutSession = await createCheckoutSession(user.id, user.email, checkoutBrand, planType);
        // Funnel: avvio checkout (best-effort, metadati soltanto).
        await logEvent({
            eventType: 'checkout_started', source: 'server', userId: user.id,
            userEmail: user.email, userPlan: getEntitlement(user, checkoutBrand).plan, brandId: checkoutBrand
        });

        return createResponse(200, {
            checkout_session: checkoutSession,
            user: {
                id: user.id,
                email: user.email,
                currentPlan: user.plan
            }
        });
        
    } catch (error) {
        console.error('Error in createCheckoutHandler:', error);
        
        if (error.message.includes('Token non valido') || error.message.includes('autorizzazione mancante')) {
            return createResponse(401, { error: error.message, code: 'AUTH_REQUIRED' });
        }
        
        return createResponse(500, { error: 'Errore creazione sessione pagamento: ' + error.message });
    }
}

// Handler per verificare sessione checkout
export async function verifyCheckoutHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'POST') {
            return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
        }

        // L'endpoint era privo di autenticazione e assegnava il piano in base a una
        // sessione di pagamento: chiunque conoscesse un sessionId poteva far
        // riattivare il premium all'utente di quella sessione.
        let user;
        try { user = await requireAuth(event); } catch (e) { return createResponse(401, { error: e.message, code: 'AUTH_REQUIRED' }); }

        let body;
        try {
            body = JSON.parse(event.body);
        } catch (error) {
            return createResponse(400, { error: 'Body della richiesta non valido', code: 'INVALID_JSON' });
        }

        if (!body.sessionId) {
            return createResponse(400, { error: 'sessionId richiesto' });
        }

        // La sessione deve appartenere a chi chiama.
        const verification = await verifyCheckoutSession(body.sessionId, user.id);
        
        return createResponse(200, {
            verification,
            timestamp: new Date().toISOString()
        });
        
    } catch (error) {
        console.error('Error in verifyCheckoutHandler:', error);
        return createResponse(500, { error: 'Errore verifica sessione pagamento: ' + error.message });
    }
}

// Handler per webhook Stripe
export const stripeWebhookHandler = async (event) => {
    try {
        console.log('Stripe webhook received');
        
        // Normalizza headers case-insensitive
        const headers = Object.fromEntries(
            Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
        );
        
        const signature = headers['stripe-signature'];
        
        if (!signature) {
            console.error('Missing Stripe signature in headers');
            return {
                statusCode: 400,
                body: JSON.stringify({ error: 'Missing Stripe signature' })
            };
        }

        // event.body arriva RAW da Function URL - NON modificare
        const rawBody = event.body;
        
        const result = await handleStripeWebhook(rawBody, signature);
        console.log('Stripe webhook processed successfully');
        
        return {
            statusCode: 200,
            body: JSON.stringify(result)
        };
        
    } catch (error) {
        console.error('Error in stripeWebhookHandler:', error);
        return {
            statusCode: 500,
            body: JSON.stringify({ error: 'Internal server error' })
        };
    }
};

// Handler per ottenere subscription utente
export async function getUserSubscriptionHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'GET') {
            return createResponse(405, { error: 'Metodo non supportato. Usa GET.' });
        }

        // Richiede autenticazione
        const user = await requireAuth(event);
        
        const subscription = await getUserSubscription(user.id, resolveBrandId(event.headers?.['x-brand'] || event.headers?.['X-Brand']));
        
        return createResponse(200, {
            user: {
                id: user.id,
                email: user.email,
                plan: user.plan,
                usage: user.usage
            },
            subscription: subscription || null,
            has_active_subscription: subscription && subscription.status === 'active'
        });
        
    } catch (error) {
        console.error('Error in getUserSubscriptionHandler:', error);
        
        if (error.message.includes('Token non valido') || error.message.includes('autorizzazione mancante')) {
            return createResponse(401, { error: error.message, code: 'AUTH_REQUIRED' });
        }
        
        return createResponse(500, { error: 'Errore recupero subscription: ' + error.message });
    }
}

// Handler per cancellare subscription
export async function cancelSubscriptionHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }
        
        if (event.httpMethod !== 'POST') {
            return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
        }

        // Richiede autenticazione
        const user = await requireAuth(event);
        
        const rawBrandC = event.headers?.['x-brand'] || event.headers?.['X-Brand'];
        const result = await cancelSubscription(user.id, resolveBrandId(rawBrandC));
        
        return createResponse(200, {
            result,
            user: {
                id: user.id,
                email: user.email
            },
            canceled_at: new Date().toISOString()
        });
        
    } catch (error) {
        console.error('Error in cancelSubscriptionHandler:', error);
        
        if (error.message.includes('Token non valido') || error.message.includes('autorizzazione mancante')) {
            return createResponse(401, { error: error.message, code: 'AUTH_REQUIRED' });
        }
        
        return createResponse(500, { error: 'Errore cancellazione subscription: ' + error.message });
    }
}

// Handler per apertura Customer Portal Stripe (BIF-47): gestione abbonamento esistente
export async function paymentsPortalHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: getCorsHeaders(event),
                body: ''
            };
        }

        if (event.httpMethod !== 'POST') {
            return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
        }

        // Richiede autenticazione
        const user = await requireAuth(event);

        const rawBrandC = event.headers?.['x-brand'] || event.headers?.['X-Brand'];
        const result = await createPortalSession(user.id, resolveBrandId(rawBrandC));

        return createResponse(200, result);

    } catch (error) {
        console.error('Error in paymentsPortalHandler:', error);

        if (error.message.includes('Token non valido') || error.message.includes('autorizzazione mancante')) {
            return createResponse(401, { error: error.message, code: 'AUTH_REQUIRED' });
        }

        if (error.code === 'NO_SUBSCRIPTION') {
            return createResponse(404, { error: error.message, code: 'NO_SUBSCRIPTION' });
        }

        return createResponse(500, { error: 'Errore apertura portale: ' + error.message });
    }
}

// Trascrizione video/audio generico (Tier-1 MVP). Riceve un URL media diretto, lo
// trascrive (OpenAI) e restituisce il testo, che l'estensione re-invia a /summarize-url
// nel path video. Premium-only: la trascrizione ha COGS elevati (non sotto la quota free).
export async function transcribeHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') {
            return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
        }
        if (event.httpMethod !== 'POST') {
            return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });
        }

        let user;
        try {
            user = await requireAuth(event);
        } catch (authError) {
            return createResponse(401, { error: authError.message, code: 'AUTH_REQUIRED' });
        }

        let body;
        try { body = JSON.parse(event.body); } catch { return createResponse(400, { error: 'Body non valido', code: 'INVALID_JSON' }); }
        if (!body.mediaUrl || typeof body.mediaUrl !== 'string') {
            return createResponse(400, { error: 'mediaUrl è richiesto', code: 'MISSING_MEDIA_URL' });
        }

        const rawBrand = event.headers?.['x-brand'] || event.headers?.['X-Brand'] || body.brand;
        if (rawBrand !== undefined && rawBrand !== null && rawBrand !== '' && !isValidBrand(rawBrand)) {
            return createResponse(400, apiErrorBody('INVALID_BRAND', { brand: rawBrand }));
        }
        const brandId = resolveBrandId(rawBrand);

        // Gate premium: la trascrizione audio è riservata al piano premium (costo per minuto).
        if (getEntitlement(user, brandId).plan !== 'premium') {
            return createResponse(403, {
                error: 'La sintesi dei video è riservata al piano premium.',
                code: 'PREMIUM_REQUIRED',
                brand: brandId
            });
        }

        // Gli stessi limiti del path asincrono. Prima erano applicati solo ai job:
        // il path sincrono restava una via libera con lo stesso costo per minuto.
        // Si registra anche qui un job, cosi' i due percorsi condividono il conteggio
        // invece di avere due budget separati (o nessuno).
        let accounting = null;
        let slotHeld = false;
        try {
            const { active, last24h, minutes, incomplete } = await countUserJobs(user.id);
            // Il conteggio letto resta utile per il messaggio, ma il posto si
            // prenota in modo atomico piu' sotto: il confronto qui sopra da solo
            // non e' un tetto rigido.
            if (active >= MAX_ACTIVE_JOBS) {
                return createResponse(429, { error: `Hai già ${active} trascrizioni in corso.`, code: 'TRANSCRIBE_BUSY', active });
            }
            if (incomplete) {
                // Conteggio non attendibile: su un limite che protegge da un costo
                // reale si sceglie di rifiutare, non di concedere.
                return createResponse(429, { error: 'Verifica dei consumi non disponibile, riprova tra poco.', code: 'TRANSCRIBE_BUSY' });
            }
            if (minutes >= MAX_MINUTES_PER_DAY) {
                return createResponse(429, { error: 'Limite giornaliero di minuti trascritti raggiunto.', code: 'TRANSCRIBE_MINUTES_LIMIT', minutes });
            }
            const monthMinutes = await getMonthlyMinutes(user.id);
            if (monthMinutes >= TRANSCRIPTION_LIMITS.maxMinutesPerMonth) {
                return createResponse(429, {
                    error: `Hai usato i ${TRANSCRIPTION_LIMITS.maxMinutesPerMonth} minuti di video di questo mese. Il conteggio riparte il primo del mese.`,
                    code: 'TRANSCRIBE_MONTHLY_LIMIT', minutes: monthMinutes
                });
            }
            if (last24h >= MAX_JOBS_PER_DAY) {
                return createResponse(429, { error: 'Limite giornaliero di trascrizioni raggiunto.', code: 'TRANSCRIBE_DAILY_LIMIT' });
            }
            if (!(await reserveSlot(user.id))) {
                return createResponse(429, { error: 'Hai già il massimo di trascrizioni in corso.', code: 'TRANSCRIBE_BUSY' });
            }
            slotHeld = true;
            accounting = await createJob({ userId: user.id, brandId, mediaUrl: body.mediaUrl, mediaKind: 'file', lang: body.lang || 'it' });
            await updateJob(accounting.jobId, { status: 'running' });
        } catch (limitErr) {
            console.error('conteggio trascrizioni non disponibile (sincrono):', limitErr?.message);
        }

        try {
            const { text, model, durationSeconds } = await transcribeMedia(body.mediaUrl);
            // Minuti effettivamente consumati: senza questo dato il budget non
            // vedeva nulla del percorso sincrono (20 trascrizioni = 0 minuti).
            if (accounting) {
                await updateJob(accounting.jobId, {
                    status: 'done',
                    durationSeconds: Math.round(durationSeconds || 0),
                    minutesUsed: Math.max(1, Math.ceil((durationSeconds || 0) / 60))
                }).catch(() => {});
            }
            await addMonthlyMinutes(user.id, Math.max(1, Math.ceil((durationSeconds || 0) / 60)))
                .catch((e) => console.error('conteggio minuti mensili fallito:', e?.message));
            if (slotHeld) await releaseSlot(user.id);
            return createResponse(200, { transcript: text, model, code: 'OK' });
        } catch (err) {
            if (accounting) await updateJob(accounting.jobId, { status: 'error', code: err?.code || 'TRANSCRIPTION_FAILED' }).catch(() => {});
            if (slotHeld) await releaseSlot(user.id);
            const map = {
                INVALID_MEDIA_URL: [400, 'URL del media non valido'],
                BLOCKED_URL: [400, 'URL non consentito (indirizzo privato o locale).'],
                UNSUPPORTED_MEDIA: [415, 'Formato non supportato: serve un video/audio con sorgente diretta (mp4, webm, m4a…). Streaming protetti o DRM non sono accessibili.'],
                MEDIA_TOO_LARGE: [413, 'Media troppo grande per la sintesi (limite ~24MB per ora).'],
                MEDIA_FETCH_FAILED: [502, 'Impossibile scaricare il media dalla sorgente.'],
                NO_SPEECH: [422, 'Nessun parlato riconosciuto nel media.'],
                TRANSCRIPTION_FAILED: [502, 'Trascrizione non riuscita, riprova.']
            };
            const [status, message] = map[err.code] || [500, 'Errore di trascrizione.'];
            console.error('transcribeHandler error:', err.code || err.message);
            return createResponse(status, { error: message, code: err.code || 'TRANSCRIBE_ERROR' });
        }
    } catch (error) {
        console.error('Error in transcribeHandler:', error);
        return createResponse(500, { error: 'Errore interno', code: 'INTERNAL_ERROR' });
    }
}

// POST /transcribe-job — avvia la trascrizione asincrona di un video lungo/HLS.
// Ritorna subito 202 + jobId: la pipeline (ffmpeg + trascrizione a segmenti) non
// starebbe nei 29s di API Gateway. Premium-only come il path sincrono.
export async function transcribeJobStartHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
        if (event.httpMethod !== 'POST') return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });

        let user;
        try { user = await requireAuth(event); } catch (e) { return createResponse(401, { error: e.message, code: 'AUTH_REQUIRED' }); }

        let body;
        try { body = JSON.parse(event.body); } catch { return createResponse(400, { error: 'Body non valido', code: 'INVALID_JSON' }); }
        if (!body.mediaUrl || typeof body.mediaUrl !== 'string') {
            return createResponse(400, { error: 'mediaUrl è richiesto', code: 'MISSING_MEDIA_URL' });
        }

        const rawBrand = event.headers?.['x-brand'] || event.headers?.['X-Brand'] || body.brand;
        if (rawBrand !== undefined && rawBrand !== null && rawBrand !== '' && !isValidBrand(rawBrand)) {
            return createResponse(400, apiErrorBody('INVALID_BRAND', { brand: rawBrand }));
        }
        const brandId = resolveBrandId(rawBrand);

        if (getEntitlement(user, brandId).plan !== 'premium') {
            return createResponse(403, { error: 'La sintesi dei video è riservata al piano premium.', code: 'PREMIUM_REQUIRED', brand: brandId });
        }

        // Guard SSRF prima di accettare il job (evita di accodare lavoro inutile).
        let url;
        try { url = new URL(body.mediaUrl); } catch { return createResponse(400, { error: 'URL del media non valido', code: 'INVALID_MEDIA_URL' }); }
        if (!['http:', 'https:'].includes(url.protocol)) return createResponse(400, { error: 'URL del media non valido', code: 'INVALID_MEDIA_URL' });
        try {
            await assertPublicUrl(url);
        } catch {
            return createResponse(400, { error: 'URL non consentito (indirizzo privato o locale).', code: 'BLOCKED_URL' });
        }

        // Anti-abuso: la trascrizione ha un costo per minuto. Il controllo sta PRIMA
        // della creazione del job, cosi' non si accoda lavoro che poi va scartato.
        try {
            const { active, last24h, minutes, incomplete } = await countUserJobs(user.id);
            // Il conteggio letto resta utile per il messaggio, ma il posto si
            // prenota in modo atomico piu' sotto: il confronto qui sopra da solo
            // non e' un tetto rigido.
            if (active >= MAX_ACTIVE_JOBS) {
                return createResponse(429, {
                    error: `Hai già ${active} trascrizioni in corso. Attendi che finiscano.`,
                    code: 'TRANSCRIBE_BUSY',
                    active
                });
            }
            if (incomplete) {
                // Conteggio non attendibile: su un limite che protegge da un costo
                // reale si sceglie di rifiutare, non di concedere.
                return createResponse(429, { error: 'Verifica dei consumi non disponibile, riprova tra poco.', code: 'TRANSCRIBE_BUSY' });
            }
            if (minutes >= MAX_MINUTES_PER_DAY) {
                return createResponse(429, { error: 'Limite giornaliero di minuti trascritti raggiunto.', code: 'TRANSCRIBE_MINUTES_LIMIT', minutes });
            }
            const monthMinutes = await getMonthlyMinutes(user.id);
            if (monthMinutes >= TRANSCRIPTION_LIMITS.maxMinutesPerMonth) {
                return createResponse(429, {
                    error: `Hai usato i ${TRANSCRIPTION_LIMITS.maxMinutesPerMonth} minuti di video di questo mese. Il conteggio riparte il primo del mese.`,
                    code: 'TRANSCRIBE_MONTHLY_LIMIT', minutes: monthMinutes
                });
            }
            if (last24h >= MAX_JOBS_PER_DAY) {
                return createResponse(429, {
                    error: 'Limite giornaliero di trascrizioni raggiunto.',
                    code: 'TRANSCRIBE_DAILY_LIMIT'
                });
            }
        } catch (countErr) {
            // Se il conteggio non è disponibile (indice assente), non si blocca l'utente:
            // si registra e si prosegue. Il limite è una protezione, non un gate di accesso.
            console.error('countUserJobs fallito, limite non applicato:', countErr?.message);
        }

        const workerName = process.env.TRANSCRIBE_WORKER_FUNCTION;
        if (!workerName) {
            console.error('TRANSCRIBE_WORKER_FUNCTION non configurato');
            return createResponse(503, { error: 'Trascrizione asincrona non disponibile.', code: 'ASYNC_UNAVAILABLE' });
        }

        // Tetto RIGIDO sulla concorrenza: incremento condizionale, atomico lato
        // DynamoDB. Il confronto letto piu' sopra serve solo al messaggio; qui due
        // richieste simultanee non possono passare entrambe.
        if (!(await reserveSlot(user.id))) {
            return createResponse(429, {
                error: 'Hai già il massimo di trascrizioni in corso. Attendi che finiscano.',
                code: 'TRANSCRIBE_BUSY'
            });
        }

        let job;
        try {
            job = await createJob({
                userId: user.id,
                brandId,
                mediaUrl: body.mediaUrl,
                mediaKind: body.mediaKind === 'hls' ? 'hls' : 'file',
                lang: body.lang || 'it'
            });
        } catch (createErr) {
            await releaseSlot(user.id); // il posto prenotato non resta occupato
            throw createErr;
        }

        // Invocazione asincrona: la risposta non attende il worker.
        try {
            await lambdaClient.send(new InvokeCommand({
                FunctionName: workerName,
                InvocationType: 'Event',
                Payload: Buffer.from(JSON.stringify({ jobId: job.jobId, mediaUrl: body.mediaUrl, lang: body.lang || 'it', userId: user.id }))
            }));
        } catch (invokeErr) {
            console.error('invoke worker fallito:', invokeErr?.message);
            await updateJob(job.jobId, { status: 'error', code: 'ASYNC_UNAVAILABLE' }).catch(() => {});
            await releaseSlot(user.id); // il worker non partira': il posto va restituito
            return createResponse(503, { error: 'Trascrizione asincrona non disponibile.', code: 'ASYNC_UNAVAILABLE' });
        }

        return createResponse(202, { jobId: job.jobId, status: job.status, code: 'ACCEPTED' });
    } catch (error) {
        console.error('Error in transcribeJobStartHandler:', error);
        return createResponse(500, { error: 'Errore interno', code: 'INTERNAL_ERROR' });
    }
}

// GET /transcribe-job?id=... — stato del job (polling del client).
export async function transcribeJobStatusHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
        if (event.httpMethod !== 'GET') return createResponse(405, { error: 'Metodo non supportato. Usa GET.' });

        let user;
        try { user = await requireAuth(event); } catch (e) { return createResponse(401, { error: e.message, code: 'AUTH_REQUIRED' }); }

        const jobId = event.queryStringParameters?.id;
        if (!jobId) return createResponse(400, { error: 'Parametro id richiesto', code: 'MISSING_JOB_ID' });

        const job = await getJob(jobId);
        // Ownership: un job di un altro utente è indistinguibile da uno inesistente.
        if (!job || job.userId !== user.id) return createResponse(404, { error: 'Job non trovato', code: 'JOB_NOT_FOUND' });

        return createResponse(200, publicJobView(job));
    } catch (error) {
        console.error('Error in transcribeJobStatusHandler:', error);
        return createResponse(500, { error: 'Errore interno', code: 'INTERNAL_ERROR' });
    }
}

// POST /extract-pdf — estrae il testo da un PDF caricato dall'utente.
//
// Perche' esiste: un PDF aperto da disco ha URL file://, che il backend non puo'
// scaricare. Qui il client invia i BYTE del file scelto dall'utente, quindi non
// serve alcun permesso file:// nell'estensione.
// Fa SOLO estrazione (operazione a costo trascurabile, nessuna chiamata LLM): il
// riassunto resta su /summarize-url, dove vivono quota, cache e routing modelli.
const PDF_UPLOAD_MAX_BYTES = CONTENT_LIMITS.maxPdfUploadBytes; // base64 ~4.7MB, sotto i limiti Lambda/API GW

// Forma della risposta di estrazione. Pura per poter verificare che un taglio non
// sia mai silenzioso: un PDF di una pagina con 60.000 caratteri veniva riassunto sui
// primi 40.000 e la risposta era indistinguibile da una completa.
export function buildPdfExtractionResult(text, title) {
    const limit = CONTENT_LIMITS.maxTextChars;
    const characters = String(text || '').length;
    const truncated = characters > limit;
    return {
        text: String(text || '').slice(0, limit),
        title,
        characters,
        usedCharacters: Math.min(characters, limit),
        truncated,
        code: 'OK'
    };
}

export async function extractPdfHandler(event) {
    try {
        if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: getCorsHeaders(event), body: '' };
        if (event.httpMethod !== 'POST') return createResponse(405, { error: 'Metodo non supportato. Usa POST.' });

        let user;
        try { user = await requireAuth(event); } catch (e) { return createResponse(401, { error: e.message, code: 'AUTH_REQUIRED' }); }

        // Gate PDF: prima del decoding/estrazione, nessun consumo di quota.
        const brandPdf = resolveBrandId(event.headers?.['x-brand'] || event.headers?.['X-Brand']);
        if (!canUsePdf(getEntitlement(user, brandPdf))) {
            return createResponse(403, {
                error: 'PDF summaries are a Premium feature.',
                code: 'PREMIUM_REQUIRED',
                feature: 'pdf',
                brand: brandPdf
            });
        }

        let body;
        try { body = JSON.parse(event.body); } catch { return createResponse(400, { error: 'Body non valido', code: 'INVALID_JSON' }); }
        if (!body.dataBase64 || typeof body.dataBase64 !== 'string') {
            return createResponse(400, { error: 'dataBase64 è richiesto', code: 'MISSING_FILE' });
        }

        let buffer;
        try { buffer = Buffer.from(body.dataBase64, 'base64'); } catch { return createResponse(400, { error: 'File non decodificabile', code: 'INVALID_FILE' }); }
        if (!buffer.length) return createResponse(400, { error: 'File vuoto', code: 'INVALID_FILE' });
        if (buffer.length > PDF_UPLOAD_MAX_BYTES) {
            return createResponse(413, { error: 'PDF troppo grande.', code: 'PDF_TOO_LARGE', maxBytes: PDF_UPLOAD_MAX_BYTES });
        }
        // Firma del formato: %PDF-. Evita di passare a pdfjs un file che non e' un PDF.
        if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
            return createResponse(400, { error: 'Il file non è un PDF.', code: 'NOT_A_PDF' });
        }

        let text;
        try {
            text = await extractPdfText(buffer);
        } catch (err) {
            if (err?.code === 'CONTENT_TOO_LONG' || /TOO_LONG/.test(String(err?.message))) {
                return createResponse(400, { error: 'PDF troppo lungo per un riassunto affidabile.', code: 'CONTENT_TOO_LONG' });
            }
            console.error('extractPdfHandler: estrazione fallita:', err?.message);
            return createResponse(422, { error: 'PDF non leggibile.', code: 'PDF_UNREADABLE' });
        }

        if (!text || text.length < 50) {
            return createResponse(422, { error: 'Questo PDF non contiene testo selezionabile.', code: 'PDF_NO_TEXT' });
        }
        // Documento troppo lungo: messaggio esplicito, nessun riassunto parziale
        // silenzioso (scelta di prodotto: meglio dire che non e' supportato).
        if (text.length > CONTENT_LIMITS.tooLongChars) {
            return createResponse(400, { error: 'PDF troppo lungo per un riassunto affidabile.', code: 'CONTENT_TOO_LONG', characters: text.length });
        }

        const title = typeof body.filename === 'string' && body.filename.trim()
            ? body.filename.trim().replace(/\.pdf$/i, '').slice(0, 200)
            : 'Documento PDF';
        // Il taglio a maxTextChars non puo' essere silenzioso: un PDF di una pagina
        // con 60.000 caratteri veniva riassunto sui primi 40.000 e la risposta era
        // indistinguibile da una completa. La parzialita' e' un dato esplicito, e il
        // client la mostra come avviso.
        return createResponse(200, buildPdfExtractionResult(text, title));
    } catch (error) {
        console.error('Error in extractPdfHandler:', error);
        return createResponse(500, { error: 'Errore interno', code: 'INTERNAL_ERROR' });
    }
}

// GET /config — limiti pubblici del backend IN ESECUZIONE.
//
// Perche' esiste: generare i valori nel pacchetto al build inserisce i DEFAULT, non
// gli override d'ambiente attivi sull'ambiente distribuito. Senza questo endpoint il
// browser poteva applicare una soglia diversa da quella che il server fa rispettare.
// Il server resta l'autorita': il client usa questi valori per decidere in anticipo,
// ma ogni limite e' comunque riapplicato lato server.
export async function configHandler(event) {
    const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,X-Brand'
    };
    if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: cors, body: '' };
    if (event.httpMethod !== 'GET') return { statusCode: 405, headers: cors, body: JSON.stringify({ error: 'Usa GET' }) };
    return {
        statusCode: 200,
        headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900' },
        body: JSON.stringify({ limits: publicLimits(), version: API_VERSION })
    };
}

// Caricamento degli override con cache: una lettura per container ogni CONFIG_TTL,
// non una per richiesta. Se la lettura fallisce si resta sui valori correnti: una
// configurazione non raggiungibile non deve bloccare il servizio.
const CONFIG_TTL_MS = Number(process.env.CONFIG_TTL_MS || 60 * 1000);
let lastConfigLoad = 0;
async function refreshPolicy() {
    if (Date.now() - lastConfigLoad < CONFIG_TTL_MS) return;
    lastConfigLoad = Date.now();
    try {
        const active = await readActiveConfig();
        applyOverrides(active?.values || {}, active?.version ?? null);
    } catch (e) {
        console.warn('override di configurazione non leggibili, si usano i valori correnti:', e?.message);
    }
}

// Override attivi + valori nuovi, meno le chiavi da riportare al default.
export function mergeConfigValues(current = {}, values = {}, reset = []) {
    const merged = { ...(current || {}), ...values };
    for (const k of reset) delete merged[k];
    return merged;
}

// GET /admin/config — valori effettivi, schema e storico delle versioni.
// POST /admin/config — nuova versione, validata. Protetto dalla chiave admin.
export async function adminConfigHandler(event) {
    const cors = getCorsHeaders(event);
    if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: cors, body: '' };
    if (!(await dashboardAuthorized(event))) {
        return createResponse(401, { error: 'Chiave amministrativa mancante o non valida', code: 'ADMIN_KEY_REQUIRED' });
    }

    if (event.httpMethod === 'GET') {
        const [active, history] = await Promise.all([
            readActiveConfig().catch(() => null),
            listConfigVersions().catch(() => ({ versions: [] }))
        ]);
        return createResponse(200, {
            effective: effectiveValues(),
            overrides: active?.values || {},
            version: active?.version ?? null,
            updatedAt: active?.updatedAt ?? null,
            schema: CONFIG_SCHEMA,
            history: history.versions || []
        });
    }

    if (event.httpMethod !== 'POST') {
        return createResponse(405, { error: 'Usa GET o POST', code: 'METHOD_NOT_ALLOWED' });
    }

    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return createResponse(400, { error: 'Body non valido', code: 'INVALID_JSON' }); }

    const { values, errors } = validateConfig(body.values || {});
    const reset = Array.isArray(body.reset) ? body.reset.filter((k) => k in CONFIG_SCHEMA) : [];
    if (errors.length) {
        // Nessuna applicazione parziale: un cambio con voci non valide viene
        // rifiutato per intero, altrimenti lo stato risultante e' imprevedibile.
        return createResponse(400, { error: 'Valori non validi', code: 'INVALID_CONFIG', errors });
    }
    // La nuova versione parte da quella attiva: salvare un solo valore non deve
    // riportare ai default tutti gli altri override (applyOverrides azzera le chiavi
    // assenti).
    const active = await readActiveConfig().catch(() => null);
    const merged = mergeConfigValues(active?.values, values, reset);
    const problems = checkConsistency({ ...effectiveValues(), ...merged });
    if (problems.length) {
        return createResponse(400, { error: 'Configurazione incoerente', code: 'INCONSISTENT_CONFIG', problems });
    }

    const record = await writeConfig(merged, String(body.updatedBy || 'admin').slice(0, 60));
    applyOverrides(record.values, record.version);
    return createResponse(200, {
        applied: POLICY_STATE.values,
        effective: effectiveValues(),
        version: record.version,
        updatedAt: record.updatedAt
    });
}

// Handler principale (router)
export async function handler(event, context) {
    currentRequestId = event?.requestContext?.requestId || context?.awsRequestId || null;
    console.log('Request received:', { path: event.path || event.rawPath, method: event.httpMethod, requestId: currentRequestId });

    const path = event.path || event.rawPath;

    // Gli override sono validi per tutta l'invocazione: si caricano qui, una volta,
    // prima di qualunque decisione che dipenda da un limite.
    await refreshPolicy();

    switch (path) {
        case '/summarize-url':
            return await summarizeUrlHandler(event);
        case '/extract-pdf':
            return await extractPdfHandler(event);
        case '/transcribe':
            return await transcribeHandler(event);
        case '/transcribe-job':
            return event.httpMethod === 'GET'
                ? await transcribeJobStatusHandler(event)
                : await transcribeJobStartHandler(event);
        case '/auth/google':
            return await handleGoogleAuth(event);
        case '/auth/login':
            return await authLoginHandler(event);
        case '/auth/register':
            return await authRegisterHandler(event);
        case '/auth/verify':
            return await authVerifyHandler(event);
        case '/analytics/user-stats':
            return await userStatsHandler(event);
        case '/analytics/global-stats':
            return await globalStatsHandler(event);
        case '/analytics/trending-domains':
            return await trendingDomainsHandler(event);
        case '/cache/stats':
            return await cacheStatsHandler(event);
        case '/cache/clean':
            return await cleanCacheHandler(event);
        case '/payments/create-checkout':
            return await createCheckoutHandler(event);
        case '/payments/verify-checkout':
            return await verifyCheckoutHandler(event);
        case '/payments/webhook':
            return await stripeWebhookHandler(event);
        case '/payments/subscription':
            return await getUserSubscriptionHandler(event);
        case '/payments/cancel':
            return await cancelSubscriptionHandler(event);
        case '/payments/portal':
            return await paymentsPortalHandler(event);
        case '/health':
            return await healthHandler(event);
        case '/account/delete':
            return await accountDeleteHandler(event);
        case '/account/marketing-consent':
            return await accountMarketingConsentHandler(event);
        case '/analytics/event':
            return await analyticsEventHandler(event);
        case '/admin/metrics':
            return await adminMetricsHandler(event);
        case '/admin/dashboard':
            return await adminDashboardHandler(event);
        case '/admin/config':
            return await adminConfigHandler(event);
        case '/config':
            return await configHandler(event);
        case '/pricing':
            return await pricingHandler(event);
        default:
            return createResponse(404, {
                error: 'Endpoint non trovato',
                availableEndpoints: [
                    '/summarize', 
                    '/summarize-url',
                    '/auth/google',
                    '/auth/login',
                    '/auth/register',
                    '/auth/verify',
                    '/analytics/user-stats',
                    '/analytics/global-stats', 
                    '/analytics/trending-domains',
                    '/cache/stats',
                    '/cache/clean',
                    '/payments/create-checkout',
                    '/payments/verify-checkout',
                    '/payments/webhook',
                    '/payments/subscription',
                    '/payments/cancel',
                    '/account/delete',
                    '/analytics/event',
                    '/health'
                ]
            });
    }
}
