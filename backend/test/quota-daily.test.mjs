import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canUserSummarize } from '../src/auth.mjs';
import { getFreeLimit, listBrands } from '../src/brands.mjs';

// La quota ricorrente di default e' 0 (finite le prove serve Premium). Qui si prova il
// meccanismo giornaliero, che resta attivabile dalla configurazione: lo si accende a 1.
import { applyOverrides as __setPolicy } from '../src/policy.mjs';
__setPolicy({ 'plan.free.dailySummaries': 1 });


const future = new Date(Date.now() + 3600_000).toISOString();
const past = new Date(Date.now() - 3600_000).toISOString();

describe('A3 quota free = 1/giorno', () => {
    it('freeLimit = 1 per tutti i brand', () => {
        for (const b of listBrands()) assert.equal(getFreeLimit(b), 1, `freeLimit ${b}`);
    });
    it('free con 1 uso nel giorno corrente → bloccato (limite giornaliero)', () => {
        const user = { entitlements: { scout: { plan: 'free', trial_remaining: 0, usage_used: 1, usage_limit: 1, usage_reset_date: future } } };
        const r = canUserSummarize(user, 'scout');
        assert.equal(r.canSummarize, false);
        assert.match(r.reason, /esauriti/);
    });
    it('free con 0 usi → consentito', () => {
        const user = { entitlements: { scout: { plan: 'free', trial_remaining: 0, usage_used: 0, usage_limit: 1, usage_reset_date: future } } };
        assert.equal(canUserSummarize(user, 'scout').canSummarize, true);
    });
    it('periodo scaduto (resetDate passato) → riparte da 0, consentito', () => {
        const user = { entitlements: { scout: { plan: 'free', trial_remaining: 0, usage_used: 1, usage_limit: 1, usage_reset_date: past } } };
        assert.equal(canUserSummarize(user, 'scout').canSummarize, true);
    });
    it('premium → sempre consentito', () => {
        const user = { entitlements: { scout: { plan: 'premium', trial_remaining: 0, usage_used: 999, usage_limit: 1, usage_reset_date: future } } };
        assert.equal(canUserSummarize(user, 'scout').canSummarize, true);
    });
});

describe('limite free modificato a runtime', () => {
    it('vale subito anche per gli utenti gia esistenti', async () => {
        const { applyOverrides } = await import('../src/policy.mjs');
        const { getEntitlement, canUserSummarize } = await import('../src/auth.mjs');
        const future = new Date(Date.now() + 86400000).toISOString();
        const user = { id: 'u', entitlements: { lemonsqueezer: { plan: 'free', trial_remaining: 0, usage_used: 1, usage_limit: 1, usage_reset_date: future } } };
        assert.equal(canUserSummarize(user, 'lemonsqueezer').canSummarize, false);
        applyOverrides({ 'plan.free.dailySummaries': 10 });
        try {
            assert.equal(getFreeLimit('lemonsqueezer'), 10);
            assert.equal(getEntitlement(user, 'lemonsqueezer').usage.limit, 10);
            assert.equal(canUserSummarize(user, 'lemonsqueezer').canSummarize, true);
        } finally {
            applyOverrides({});
        }
        assert.equal(getFreeLimit('lemonsqueezer'), 0);
    });
});

describe('default: nessuna quota dopo le prove', () => {
    it('finite le prove non si riassume piu, nemmeno il giorno dopo', async () => {
        const { applyOverrides } = await import('../src/policy.mjs');
        const { getEntitlement, canUserSummarize, incrementUsage } = await import('../src/auth.mjs');
        applyOverrides({});
        assert.equal(getFreeLimit('lemonsqueezer'), 0);
        // Copia salvata piu' alta (vecchio account) e periodo scaduto: i due casi che
        // prima concedevano un riassunto.
        const user = { id: 'u', entitlements: { lemonsqueezer: { plan: 'free', trial_remaining: 0, usage_used: 0, usage_limit: 10, usage_reset_date: past } } };
        assert.equal(getEntitlement(user, 'lemonsqueezer').usage.limit, 0);
        assert.equal(canUserSummarize(user, 'lemonsqueezer').canSummarize, false);
        await assert.rejects(() => incrementUsage(user, 'lemonsqueezer'), { code: 'USAGE_LIMIT_REACHED' });
    });
    it('con prove residue si riassume', async () => {
        const { canUserSummarize } = await import('../src/auth.mjs');
        const user = { id: 'u', entitlements: { lemonsqueezer: { plan: 'free', trial_remaining: 2, usage_used: 0, usage_limit: 0, usage_reset_date: past } } };
        assert.equal(canUserSummarize(user, 'lemonsqueezer').canSummarize, true);
    });
});
