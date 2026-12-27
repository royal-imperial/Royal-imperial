import admin from 'firebase-admin';

function getFirebaseAdminApp() {
    if (admin.apps.length > 0) {
        return admin.app();
    }

    const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!rawServiceAccount) {
        throw new Error('Variable FIREBASE_SERVICE_ACCOUNT_JSON manquante.');
    }

    const serviceAccount = JSON.parse(rawServiceAccount);

    return admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
}

function normalizeEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    const parts = clean.split('@');
    if (parts.length !== 2) return clean;
    let [local, domain] = parts;
    if (domain === 'gmail.com' || domain === 'googlemail.com') {
        local = local.split('+')[0].replace(/\./g, '');
        domain = 'gmail.com';
    }
    return `${local}@${domain}`;
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({
            ok: false,
            error: 'Méthode non autorisée. Utilisez POST.'
        });
    }

    try {
        const expectedSecret = process.env.ARENA_WEBHOOK_SECRET;
        const payload = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const providedSecret = req.headers['x-arena-secret'] || payload?.secret;

        if (!expectedSecret || providedSecret !== expectedSecret) {
            return res.status(401).json({
                ok: false,
                error: 'Signature webhook invalide.'
            });
        }

        const {
            refCode,
            eventType, // 'activation' | 'deposit' | 'withdraw' | 'vip_upgrade' | 'suspend' | 'unsuspend'
            playerEmail,
            playerId,
            amountFcfa,
            channel,
            action // 'notify' | 'approve' | 'reject'
        } = payload;

        if (!eventType || !playerEmail) {
            return res.status(400).json({
                ok: false,
                error: 'Champs requis manquants : eventType et playerEmail.'
            });
        }

        const normEmail = normalizeEmail(playerEmail);
        const txRefCode = refCode || `TX-${Date.now()}`;
        const normalizedAction = action || 'notify';
        const amount = Number(amountFcfa || 0);

        const app = getFirebaseAdminApp();
        const db = admin.firestore(app);

        const appId = process.env.FIREBASE_APP_ID || 'royal-imperial';
        const playerDocRef = db.doc(`artifacts/${appId}/public/data/players/${normEmail}`);
        const txDocRef = db.doc(`artifacts/${appId}/public/data/transactions/${txRefCode}`);

        const result = await db.runTransaction(async (t) => {
            const existingTx = await t.get(txDocRef);
            if (existingTx.exists && existingTx.data()?.status === 'approved' && normalizedAction === 'approve') {
                return {
                    alreadyProcessed: true,
                    refCode: txRefCode,
                    status: existingTx.data().status
                };
            }

            const playerSnap = await t.get(playerDocRef);
            const currentPlayer = playerSnap.exists ? playerSnap.data() : {
                email: normEmail,
                balance: 0,
                bonusWonAmount: 0,
                referralEarnings: 0,
                isActivated: false,
                isVip: false,
                hasMadeFirstDeposit: false
            };

            let nextBalance = Number(currentPlayer.balance || 0);
            let isActivated = Boolean(currentPlayer.isActivated);
            let isVip = Boolean(currentPlayer.isVip);
            let hasMadeFirstDeposit = Boolean(currentPlayer.hasMadeFirstDeposit);
            let accountStatus = currentPlayer.accountStatus || 'active';
            let isBlocked = Boolean(currentPlayer.isBlocked);
            let txStatus = normalizedAction === 'approve' ? 'approved' : (normalizedAction === 'reject' ? 'rejected' : 'pending');
            const existingActivities = Array.isArray(currentPlayer.activities) ? currentPlayer.activities : [];
            let nextActivities = existingActivities;

            if (normalizedAction === 'approve') {
                let activityTitle = 'Validation Administrateur';
                let activityCategory = 'deposit';
                let activityAmount = amount;
                let activityPositive = true;

                if (eventType === 'activation') {
                    isActivated = true;
                    isBlocked = false;
                    accountStatus = 'active';
                    activityTitle = 'Activation de Compte Validée';
                    activityCategory = 'deposit';
                    activityAmount = amount || 3000;
                    activityPositive = false;
                } else if (eventType === 'vip_upgrade') {
                    isVip = true;
                    isActivated = true;
                    isBlocked = false;
                    accountStatus = 'active';
                    activityTitle = 'Migration Statut VIP Validée';
                    activityCategory = 'deposit';
                    activityAmount = amount || 50000;
                    activityPositive = false;
                } else if (eventType === 'deposit') {
                    nextBalance += amount;
                    if (amount >= 5000) {
                        hasMadeFirstDeposit = true;
                    }
                    activityTitle = 'Dépôt Validé par Admin';
                    activityCategory = 'deposit';
                    activityAmount = amount;
                    activityPositive = true;
                } else if (eventType === 'withdraw') {
                    if (nextBalance < amount) {
                        throw new Error('Solde principal insuffisant pour valider le retrait.');
                    }
                    nextBalance -= amount;
                    activityTitle = 'Retrait Validé par Admin';
                    activityCategory = 'withdraw';
                    activityAmount = amount;
                    activityPositive = false;
                } else if (eventType === 'suspend') {
                    isBlocked = true;
                    accountStatus = 'suspended';
                    activityTitle = 'Compte Suspendu par Admin';
                    activityCategory = 'security';
                    activityAmount = 0;
                    activityPositive = false;
                } else if (eventType === 'unsuspend') {
                    isBlocked = false;
                    accountStatus = 'active';
                    activityTitle = 'Compte Réactivé par Admin';
                    activityCategory = 'security';
                    activityAmount = 0;
                    activityPositive = false;
                }

                const nowLabel = new Date().toLocaleDateString('fr-FR') + ' à ' + new Date().toLocaleTimeString('fr-FR');
                const serverActivity = {
                    category: activityCategory,
                    type: eventType,
                    refCode: txRefCode,
                    status: 'approved',
                    confirmedByAdmin: true,
                    title: activityTitle,
                    detail: `Réf ${txRefCode} • Canal ${(channel || 'telegram').toUpperCase()} • Confirmé serveur`,
                    amount: activityAmount,
                    isPositive: activityPositive,
                    dateStr: nowLabel
                };

                // Met à jour toute entrée existante portant cette référence (ex: demande en attente)
                const updatedExisting = existingActivities.map((a) => {
                    const matchesRef =
                        a?.refCode === txRefCode ||
                        (typeof a?.detail === 'string' && a.detail.includes(txRefCode)) ||
                        (typeof a?.subtitle === 'string' && a.subtitle.includes(txRefCode));
                    if (!matchesRef) return a;
                    return {
                        ...a,
                        status: 'approved',
                        confirmedByAdmin: true,
                        title: activityTitle
                    };
                });

                const alreadyLogged = updatedExisting.some(
                    (a) =>
                        (a?.refCode === txRefCode || (typeof a?.detail === 'string' && a.detail.includes(txRefCode))) &&
                        (a?.status === 'approved' || a?.confirmedByAdmin === true || a?.type === eventType)
                );
                nextActivities = alreadyLogged
                    ? updatedExisting
                    : [serverActivity, ...updatedExisting].slice(0, 200);

                t.set(playerDocRef, {
                    email: normEmail,
                    playerId: playerId || currentPlayer.playerId || null,
                    balance: nextBalance,
                    isActivated,
                    isVip,
                    hasMadeFirstDeposit,
                    accountStatus,
                    isBlocked,
                    activities: nextActivities,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
            } else if (normalizedAction === 'reject') {
                const nowLabel = new Date().toLocaleDateString('fr-FR') + ' à ' + new Date().toLocaleTimeString('fr-FR');
                const rejectActivity = {
                    category: eventType === 'withdraw' ? 'withdraw' : 'deposit',
                    type: `${eventType}_rejected`,
                    refCode: txRefCode,
                    status: 'rejected',
                    confirmedByAdmin: false,
                    title: 'Opération Refusée par Admin',
                    detail: `Réf ${txRefCode} • Canal ${(channel || 'telegram').toUpperCase()} • Rejetée serveur`,
                    amount: amount,
                    isPositive: false,
                    dateStr: nowLabel
                };

                const updatedExisting = existingActivities.map((a) => {
                    const matchesRef =
                        a?.refCode === txRefCode ||
                        (typeof a?.detail === 'string' && a.detail.includes(txRefCode)) ||
                        (typeof a?.subtitle === 'string' && a.subtitle.includes(txRefCode));
                    if (!matchesRef) return a;
                    return {
                        ...a,
                        status: 'rejected',
                        confirmedByAdmin: false,
                        title: 'Opération Refusée par Admin'
                    };
                });

                const alreadyLogged = updatedExisting.some(
                    (a) =>
                        (a?.refCode === txRefCode || (typeof a?.detail === 'string' && a.detail.includes(txRefCode))) &&
                        (a?.status === 'rejected' || a?.type === `${eventType}_rejected`)
                );
                nextActivities = alreadyLogged
                    ? updatedExisting
                    : [rejectActivity, ...updatedExisting].slice(0, 200);

                t.set(playerDocRef, {
                    email: normEmail,
                    activities: nextActivities,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
            }

            t.set(txDocRef, {
                refCode: txRefCode,
                eventType,
                action: normalizedAction,
                status: txStatus,
                playerId: playerId || null,
                playerEmail: normEmail,
                amountFcfa: amount,
                channel: channel || 'whatsapp',
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                createdAt: existingTx.exists ? existingTx.data().createdAt : admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            return {
                alreadyProcessed: false,
                refCode: txRefCode,
                status: txStatus,
                balance: nextBalance,
                isActivated,
                isVip,
                hasMadeFirstDeposit,
                accountStatus,
                isBlocked
            };
        });

        return res.status(200).json({
            ok: true,
            message: result.alreadyProcessed
                ? 'Transaction déjà approuvée (idempotence respectée).'
                : 'Événement traité côté serveur avec succès.',
            data: result
        });
    } catch (error) {
        console.error('[IMPÉRIAL ARENA WEBHOOK ERROR]', error);
        return res.status(500).json({
            ok: false,
            error: error?.message || 'Erreur interne du serveur.'
        });
    }
}
