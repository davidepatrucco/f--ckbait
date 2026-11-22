// Regressioni dell'audit di sicurezza del 2026-11-21.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dashboardHtml } from '../src/dashboard-page.mjs';

test('dashboard: un codice errore con HTML non diventa markup', () => {
    const script = dashboardHtml().match(/<script>([\s\S]*?)<\/script>/)[1];
    const escH = new Function(script.match(/const escH=[^\n]*/)[0] + '; return escH;')();
    const kv = new Function('escH', script.match(/function kv\(k,v\)[^\n]*/)[0] + '; return kv;')(escH);
    const out = kv('404 <img src=x onerror=alert(1)>', 3);
    assert.ok(!out.includes('<img'), out);
    assert.ok(out.includes('&lt;img'));
});

test('handler: cache e trending-domains richiedono l\'admin', () => {
    const src = readFileSync(new URL('../lambda/handler.mjs', import.meta.url), 'utf8');
    for (const fn of ['cacheStatsHandler', 'cleanCacheHandler', 'trendingDomainsHandler']) {
        const body = src.slice(src.indexOf(`export async function ${fn}`)).split('\nexport ')[0];
        assert.match(body, /dashboardAuthorized\(event\)/, fn);
    }
});

test('accesso Google su account con password: la password viene tolta', () => {
    const src = readFileSync(new URL('../src/auth-google.mjs', import.meta.url), 'utf8');
    assert.match(src, /if \(user\.password_hash\) \{[\s\S]*?await dropPasswordLogin\(user\.id\)/);
});

test('cancellazione account: impronta prove prima, poi Stripe ed eventi', () => {
    const src = readFileSync(new URL('../lambda/handler.mjs', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('export async function accountDeleteHandler')).split('\nexport ')[0];
    const iMark = body.indexOf('await markTrialUsed(user.email)');
    const iDel = body.indexOf('await deleteUser(user.id)');
    assert.ok(iMark > 0 && iMark < iDel, 'markTrialUsed deve precedere deleteUser');
    assert.match(body, /deleteStripeCustomers\(/);
    assert.match(body, /deleteUserEvents\(user\.id\)/);
});

test('nuovo utente Google con email gia\' cancellata: zero prove', () => {
    const src = readFileSync(new URL('../src/auth-google.mjs', import.meta.url), 'utf8');
    assert.match(src, /hasUsedTrial\(email\)[\s\S]{0,60}trialRemaining: 0/);
});
