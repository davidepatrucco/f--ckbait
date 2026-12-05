// auth.mjs - Gestione autenticazione e piano freemium

import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import {
    getUserById,
    getUserByEmail,
    createUser,
    updateLastLogin,
    incrementBrandUsage,
    decrementBrandUsage,
    consumeBrandTrial,
    refundBrandTrial,
    formatUserFromDynamoDB
} from './dynamodb.mjs';
import { getFreeTrial, getFreeLimit, DEFAULT_BRAND } from './brands.mjs';
import { SecretsManager } from './secrets.mjs';
import { v4 as uuidv4 } from 'uuid';

// Configurazione
const secretsManager = new SecretsManager();
const PASSWORD_MIN_LENGTH = parseInt(process.env.PASSWORD_MIN_LENGTH || '8', 10);

/**
 * Verifica token Google e crea/aggiorna utente
 */
export async function loginWithGoogle(googleToken) {
    try {
        // Verifica token Google
        const response = await fetch(`https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${googleToken}`);
        
        if (!response.ok) {
            throw new Error('Token Google non valido');
        }
        
        const tokenInfo = await response.json();
        
        if (!tokenInfo.email || !tokenInfo.verified_email) {
            throw new Error('Email non verificata');
        }
        
        // Ottieni informazioni profilo utente
        const profileResponse = await fetch(`https://www.googleapis.com/oauth2/v1/userinfo?access_token=${googleToken}`);
        const profile = await profileResponse.json();
        
        const userId = profile.id;
        const userEmail = profile.email;
        
        // Trova utente esistente
        let dynamoUser = await getUserById(userId);
        let user;
        
        if (!dynamoUser) {
            // Crea nuovo utente
            const newUser = {
                id: userId,
                email: userEmail,
                name: profile.name || userEmail,
                picture: profile.picture,
                plan: 'free',
                usage: {
                    used: 0,
                    limit: getFreeLimit(DEFAULT_BRAND),
                    resetDate: getNextResetDate()
                },
                createdAt: new Date().toISOString(),
                lastLogin: new Date().toISOString()
            };
            
            await createUser(newUser);
            user = newUser;
        } else {
            // Utente esistente - aggiorna ultimo login
            await updateLastLogin(userId);
            user = formatUserFromDynamoDB(dynamoUser);
            // Il reset mensile è per-brand ed è gestito lazy al momento del riassunto.
        }

        // Genera JWT token. Nessun `plan` globale: il piano è per-brand e va letto
        // sempre dal record fresco (regola "no global plan in JWT").
        const jwtSecret = await secretsManager.getSecret('JWT_SECRET');
        const authToken = jwt.sign(
            { userId: user.id, email: user.email },
            jwtSecret,
            { expiresIn: '30d' }
        );
        
        return {
            ...user,
            authToken
        };
        
    } catch (error) {
        console.error('Error in loginWithGoogle:', error);
        throw new Error('Login fallito: ' + error.message);
    }
}

/**
 * Registra un utente con email e password
 */
export async function registerWithEmail(email, password, name) {
    try {
        if (!email || !password) {
            throw new Error('Email e password richieste');
        }
        if (password.length < PASSWORD_MIN_LENGTH) {
            throw new Error(`Password troppo corta (min ${PASSWORD_MIN_LENGTH} caratteri)`);
        }

        const existingUser = await getUserByEmail(email);
        if (existingUser) {
            throw new Error('Email già registrata');
        }

        const { hash, salt } = await hashPassword(password);
        const userId = uuidv4();

        const newUser = {
            id: userId,
            email,
            name: name || email,
            picture: null,
            plan: 'free',
            usage: {
                used: 0,
                limit: getFreeLimit(DEFAULT_BRAND),
                resetDate: getNextResetDate()
            },
            createdAt: new Date().toISOString(),
            lastLogin: new Date().toISOString(),
            authProvider: 'password',
            passwordHash: hash,
            passwordSalt: salt
        };

        await createUser(newUser);

        const jwtSecret = await secretsManager.getSecret('JWT_SECRET');
        const authToken = jwt.sign(
            { userId: newUser.id, email: newUser.email },
            jwtSecret,
            { expiresIn: '30d' }
        );

        const { passwordHash, passwordSalt, ...publicUser } = newUser;
        return {
            ...publicUser,
            authToken
        };
    } catch (error) {
        console.error('Error in registerWithEmail:', error);
        throw new Error('Registrazione fallita: ' + error.message);
    }
}

/**
 * Login con email e password
 */
export async function loginWithEmail(email, password) {
    try {
        if (!email || !password) {
            throw new Error('Email e password richieste');
        }

        const dynamoUser = await getUserByEmail(email);
        if (!dynamoUser) {
            throw new Error('Credenziali non valide');
        }

        if (!dynamoUser.password_hash || !dynamoUser.password_salt) {
            throw new Error('Account non abilitato al login con password');
        }

        const isValid = await verifyPassword(password, dynamoUser.password_salt, dynamoUser.password_hash);
        if (!isValid) {
            throw new Error('Credenziali non valide');
        }

        await updateLastLogin(dynamoUser.id);
        const user = formatUserFromDynamoDB(dynamoUser);
        // Reset mensile per-brand: gestito lazy al momento del riassunto.

        const jwtSecret = await secretsManager.getSecret('JWT_SECRET');
        const authToken = jwt.sign(
            { userId: user.id, email: user.email },
            jwtSecret,
            { expiresIn: '30d' }
        );

        return {
            ...user,
            authToken
        };
    } catch (error) {
        console.error('Error in loginWithEmail:', error);
        throw new Error('Login fallito: ' + error.message);
    }
}

/**
 * Login di test (solo per ambienti di sviluppo)
 */

/**
 * Verifica JWT token
 */
export async function verifyAuthToken(token) {
    try {
        const jwtSecret = await secretsManager.getSecret('JWT_SECRET');
        const decoded = jwt.verify(token, jwtSecret);
        const dynamoUser = await getUserById(decoded.userId);
        
        if (!dynamoUser) {
            throw new Error('Utente non trovato');
        }
        
        // Il reset mensile è per-brand ed è gestito lazy in canUserSummarize/incrementUsage.
        return formatUserFromDynamoDB(dynamoUser);
    } catch (error) {
        throw new Error('Token non valido: ' + error.message);
    }
}

/**
 * Restituisce l'entitlement per uno specifico brand (o un default free se assente).
 */
export function getEntitlement(user, brandId) {
    const freeLimit = getFreeLimit(brandId);
    const raw = user?.entitlements?.[brandId];
    if (!raw) {
        return { plan: 'free', usage: { used: 0, limit: freeLimit, resetDate: null }, trialRemaining: getFreeTrial(brandId), subscriptionStatus: 'none', exists: false };
    }
    return {
        plan: raw.plan || 'free',
        usage: {
            used: raw.usage_used || 0,
            // Il piu' alto tra il limite salvato sull'utente e quello corrente della
            // policy: il salvato e' una copia del giorno in cui l'entitlement e' nato, e
            // da solo non seguirebbe un aumento fatto dalla configurazione a runtime.
            // Il premium non ha limite (canUserSummarize/incrementUsage escono prima).
            // Policy a 0 = quota ricorrente abolita: vale anche per chi ha una copia
            // salvata piu' alta, altrimenti i vecchi account la terrebbero per sempre.
            limit: freeLimit <= 0 ? 0 : Math.max(Number(raw.usage_limit) || 0, freeLimit),
            resetDate: raw.usage_reset_date || null
        },
        // Prove iniziali: assenti sugli entitlement creati prima di questa funzione,
        // dove valgono come "non ancora usate" (l'utente riceve comunque le prove).
        trialRemaining: Number.isFinite(raw.trial_remaining) ? raw.trial_remaining : getFreeTrial(brandId),
        subscriptionStatus: raw.subscription_status || 'none',
        stripeCustomerId: raw.stripe_customer_id || null,
        stripeSubscriptionId: raw.stripe_subscription_id || null,
        exists: true
    };
}

/**
 * Quota come va comunicata al client. Senza quota ricorrente (limit 0) e con prove
 * residue, le estensioni fino alla 1.3.8 spengono il pulsante perche' confrontano
 * solo used >= limit (0 >= 0). A loro si comunica come limite il numero di prove
 * rimaste: il pulsante resta attivo e si spegne da solo a prove finite.
 */
export function clientUsage(ent) {
    if (ent.plan !== 'premium' && ent.usage.limit <= 0 && ent.trialRemaining > 0) {
        return { ...ent.usage, used: 0, limit: ent.trialRemaining };
    }
    return ent.usage;
}

/**
 * Verifica se l'utente può fare un riassunto per uno specifico brand.
 * Quota indipendente per brand. Reset mensile valutato lazy.
 */
export function canUserSummarize(user, brandId = DEFAULT_BRAND) {
    const ent = getEntitlement(user, brandId);
    if (ent.plan === 'premium') {
        return { canSummarize: true };
    }
    // Le prove gratuite iniziali precedono il limite giornaliero.
    if (ent.trialRemaining > 0) {
        return { canSummarize: true, usingTrial: true, trialRemaining: ent.trialRemaining };
    }
    // Se il periodo è scaduto, l'utilizzo effettivo riparte da 0.
    // Data di reset assente (entitlement seminato da updateUserPlan prima del fix) vale
    // come periodo scaduto: altrimenti il contatore non ripartirebbe mai.
    const expired = !ent.usage.resetDate || new Date() > new Date(ent.usage.resetDate);
    const effectiveUsed = expired ? 0 : ent.usage.used;
    if (effectiveUsed >= ent.usage.limit) {
        return {
            canSummarize: false,
            reason: 'Riassunti gratuiti esauriti',
            resetDate: ent.usage.resetDate
        };
    }
    return { canSummarize: true };
}

/**
 * Incrementa il contatore di utilizzo per uno specifico brand.
 */
export async function incrementUsage(user, brandId = DEFAULT_BRAND) {
    const ent = getEntitlement(user, brandId);
    if (ent.plan === 'premium') {
        return user;
    }
    // Prima si consumano le prove iniziali. Il seed include trial_remaining cosi'
    // l'entitlement nasce completo; su quelli preesistenti l'attributo viene creato
    // al primo uso con il valore pieno (l'utente riceve comunque le prove).
    if (ent.trialRemaining > 0) {
        const afterTrial = await consumeBrandTrial(user.id, brandId, {
            plan: ent.plan,
            usage_used: ent.usage.used,
            usage_limit: ent.usage.limit,
            usage_reset_date: ent.usage.resetDate || getNextResetDate(),
            trial_remaining: ent.trialRemaining,
            subscription_status: ent.subscriptionStatus,
            stripe_customer_id: ent.stripeCustomerId,
            stripe_subscription_id: ent.stripeSubscriptionId
        });
        if (afterTrial) {
            const u = formatUserFromDynamoDB(afterTrial);
            // Ricevuta della prenotazione: refundUsage deve restituire ESATTAMENTE
            // cio' che e' stato consumato, e per la quota anche nel periodo giusto.
            u.reservation = { type: 'trial', brandId };
            return u;
        }
        // Prove esaurite tra la lettura e la scrittura: si prosegue con la quota.
    }
    // Data di reset assente (entitlement seminato da updateUserPlan prima del fix) vale
    // come periodo scaduto: altrimenti il contatore non ripartirebbe mai.
    // Nessuna quota ricorrente: il ramo di reset qui sotto scrive usage_used = 1 senza
    // guardia sul limite e regalerebbe un riassunto al giorno.
    if (ent.usage.limit <= 0) {
        const e = new Error('USAGE_LIMIT_REACHED');
        e.code = 'USAGE_LIMIT_REACHED';
        throw e;
    }
    const expired = !ent.usage.resetDate || new Date() > new Date(ent.usage.resetDate);
    // Semina l'entitlement con i valori correnti (continuità per utenti legacy).
    // Se il compare-and-swap sul reset perde la corsa (un'altra richiesta ha gia'
    // aperto il nuovo periodo), si ritenta come incremento normale: cosi' la guardia
    // sul limite torna ad applicarsi invece di essere scavalcata.
    const reserve = (asReset) => incrementBrandUsage(user.id, brandId, {
        seed: {
            plan: ent.plan,
            usage_used: ent.usage.used,
            usage_limit: ent.usage.limit,
            usage_reset_date: ent.usage.resetDate || getNextResetDate(),
            subscription_status: ent.subscriptionStatus,
            stripe_customer_id: ent.stripeCustomerId,
            stripe_subscription_id: ent.stripeSubscriptionId
        },
        resetIfExpired: asReset,
        resetDate: getNextResetDate(),
        // Data letta: rende il reset un compare-and-swap (vedi incrementBrandUsage).
        expectedResetDate: ent.usage.resetDate || null,
        // Guardia atomica anti-race: non superare il limite (lancia USAGE_LIMIT_REACHED).
        limit: ent.usage.limit
    });
    let updated;
    try {
        updated = await reserve(expired);
    } catch (e) {
        if (expired && e?.code === 'RESET_RACE_LOST') updated = await reserve(false);
        else throw e;
    }
    const result = formatUserFromDynamoDB(updated);
    const period = getEntitlement(result, brandId).usage.resetDate || null;
    result.reservation = { type: 'daily', brandId, period };
    return result;
}

/**
 * Rimborsa un utilizzo prenotato (refund) quando il summary a valle fallisce.
 * No-op per i premium (non consumano quota).
 */
export async function refundUsage(user, brandId = DEFAULT_BRAND) {
    const ent = getEntitlement(user, brandId);
    if (ent.plan === 'premium') return;
    // Va restituito cio' che e' stato effettivamente consumato: incrementUsage lo
    // annota su lastConsumption. Senza, un fallimento dopo una prova rimborserebbe
    // la quota giornaliera (mai consumata) e la prova resterebbe persa.
    const receipt = user?.reservation;
    // Senza ricevuta non si rimborsa: meglio non restituire nulla che scalare il
    // contatore sbagliato (o quello di un altro brand/periodo).
    if (!receipt || receipt.brandId !== brandId) return;
    if (receipt.type === 'trial') {
        await refundBrandTrial(user.id, brandId);
        return;
    }
    await decrementBrandUsage(user.id, brandId, receipt.period);
}

/**
 * Prossima data di reset della quota free: mezzanotte UTC del giorno successivo
 * (quota giornaliera: 1 summary/giorno).
 */
function getNextResetDate() {
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
    return next.toISOString();
}

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scryptAsync(password, salt);
    return {
        salt: salt.toString('hex'),
        hash: hash.toString('hex')
    };
}

async function verifyPassword(password, saltHex, hashHex) {
    const salt = Buffer.from(saltHex, 'hex');
    const hash = Buffer.from(hashHex, 'hex');
    const derived = await scryptAsync(password, salt);
    if (derived.length !== hash.length) return false;
    return crypto.timingSafeEqual(derived, hash);
}

function scryptAsync(password, salt) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, 64, (err, derivedKey) => {
            if (err) reject(err);
            else resolve(derivedKey);
        });
    });
}

/**
 * Middleware per autenticazione
 */
export async function requireAuth(event) {
    const authHeader = event.headers?.['Authorization'] || event.headers?.['authorization'];
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        throw new Error('Token di autorizzazione mancante');
    }
    
    const token = authHeader.substring(7);
    return await verifyAuthToken(token);
}
