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

function matchesTxRef(activity, txRefCode) {
    if (!activity || !txRefCode) return false;
    const target = String(txRefCode).trim().toUpperCase();
    if (String(activity.refCode || '').trim().toUpperCase() === target) return true;
    const detail = String(activity.detail || '');
    const subtitle = String(activity.subtitle || '');
    return detail.toUpperCase().includes(target) || subtitle.toUpperCase().includes(target);
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-arena-secret');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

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
        const txRefCode = String(refCode || `TX-${Date.now()}`).trim().toUpperCase();
        const normalizedAction = action || 'notify';
        const amount = Number(amountFcfa || 0);

        const app = getFirebaseAdminApp();
        const db = admin.firestore(app);

        const appId = process.env.FIREBASE_APP_ID || 'royal-imperial';
        const playerDocRef = db.doc(`artifacts/${appId}/public/data/players/${normEmail}`);
        const txDocRef = db.doc(`artifacts/${appId}/public/data/transactions/${txRefCode}`);

        const result = await db.runTransaction(async (t) => {
            const existingTx = await t.get(txDocRef);
            if (existingTx.exists) {
                const prevStatus = existingTx.data()?.status;
                if (
                    (normalizedAction === 'approve' && prevStatus === 'approved') ||
                    (normalizedAction === 'reject' && prevStatus === 'rejected')
                ) {
                    return {
                        alreadyProcessed: true,
                        refCode: txRefCode,
                        status: prevStatus,
                        shouldDistributeReferral: false
                    };
                }
            }

            const playerSnap = await t.get(playerDocRef);
            const currentPlayer = playerSnap.exists ? playerSnap.data() : {
                email: normEmail,
                balance: 0,
                totalDeposits: 0,
                bonusWonAmount: 0,
                referralEarnings: 0,
                isActivated: false,
                isVip: false,
                hasMadeFirstDeposit: false,
                accountStatus: 'active',
                isBlocked: false,
                activities: []
            };

            let nextBalance = Number(currentPlayer.balance || 0);
            let nextTotalDeposits = Number(currentPlayer.totalDeposits || 0);
            let isActivated = Boolean(currentPlayer.isActivated);
            let isVip = Boolean(currentPlayer.isVip);
            let hasMadeFirstDeposit = Boolean(currentPlayer.hasMadeFirstDeposit);
            let accountStatus = currentPlayer.accountStatus || 'active';
            let isBlocked = Boolean(currentPlayer.isBlocked);
            const existingActivities = Array.isArray(currentPlayer.activities) ? currentPlayer.activities : [];
            let nextActivities = existingActivities;
            let txStatus = 'pending';
            let shouldDistributeReferral = false;

            const nowLabel = `${new Date().toLocaleDateString('fr-FR')} à ${new Date().toLocaleTimeString('fr-FR')}`;

            if (normalizedAction === 'approve') {
                txStatus = 'approved';
                let activityTitle = 'Opération Confirmée';
                let activityCategory = 'deposit';
                let activityAmount = amount;
                let activityPositive = true;

                if (eventType === 'activation') {
                    isActivated = true;
                    isBlocked = false;
                    accountStatus = 'active';
                    activityTitle = 'Activation de Compte Confirmée';
                    activityCategory = 'deposit';
                    activityAmount = amount || 3000;
                    activityPositive = false;
                } else if (eventType === 'vip_upgrade') {
                    isVip = true;
                    isActivated = true;
                    isBlocked = false;
                    accountStatus = 'active';
                    activityTitle = 'Statut VIP Élite Activé';
                    activityCategory = 'deposit';
                    activityAmount = amount || 50000;
                    activityPositive = false;
                } else if (eventType === 'deposit') {
                    nextBalance += amount;
                    nextTotalDeposits += amount;
                    if (amount >= 5000) {
                        hasMadeFirstDeposit = true;
                    }
                    activityTitle = 'Dépôt Confirmé';
                    activityCategory = 'deposit';
                    activityAmount = amount;
                    activityPositive = true;
                    shouldDistributeReferral = amount > 0;
                } else if (eventType === 'withdraw') {
                    if (nextBalance < amount) {
                        throw new Error('Solde principal insuffisant pour valider le retrait.');
                    }
                    nextBalance -= amount;
                    activityTitle = 'Retrait Validé';
                    activityCategory = 'withdraw';
                    activityAmount = amount;
                    activityPositive = false;
                } else if (eventType === 'suspend') {
                    isBlocked = true;
                    accountStatus = 'suspended';
                    activityTitle = 'Compte Suspendu';
                    activityCategory = 'security';
                    activityAmount = 0;
                    activityPositive = false;
                } else if (eventType === 'unsuspend') {
                    isBlocked = false;
                    accountStatus = 'active';
                    activityTitle = 'Compte Réactivé';
                    activityCategory = 'security';
                    activityAmount = 0;
                    activityPositive = false;
                }

                const serverActivity = {
                    category: activityCategory,
                    type: eventType,
                    refCode: txRefCode,
                    status: 'approved',
                    confirmedByAdmin: true,
                    title: activityTitle,
                    detail: `Réf ${txRefCode}`,
                    amount: activityAmount,
                    isPositive: activityPositive,
                    dateStr: nowLabel
                };

                let matchedExisting = false;
                const updatedExisting = existingActivities.map((a) => {
                    if (!matchesTxRef(a, txRefCode)) return a;
                    matchedExisting = true;
                    return {
                        ...a,
                        refCode: txRefCode,
                        status: 'approved',
                        confirmedByAdmin: true,
                        title: activityTitle,
                        dateStr: nowLabel
                    };
                });

                nextActivities = matchedExisting
                    ? updatedExisting
                    : [serverActivity, ...updatedExisting].slice(0, 200);

                t.set(playerDocRef, {
                    email: normEmail,
                    playerId: playerId || currentPlayer.playerId || null,
                    balance: nextBalance,
                    totalDeposits: nextTotalDeposits,
                    isActivated,
                    isVip,
                    hasMadeFirstDeposit,
                    accountStatus,
                    isBlocked,
                    activities: nextActivities,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
            } else if (normalizedAction === 'reject') {
                txStatus = 'rejected';
                const rejectTitle = eventType === 'withdraw' ? 'Retrait Refusé' : 'Opération Refusée';
                const rejectActivity = {
                    category: eventType === 'withdraw' ? 'withdraw' : 'deposit',
                    type: `${eventType}_rejected`,
                    refCode: txRefCode,
                    status: 'rejected',
                    confirmedByAdmin: false,
                    title: rejectTitle,
                    detail: `Réf ${txRefCode}`,
                    amount,
                    isPositive: false,
                    dateStr: nowLabel
                };

                let matchedExisting = false;
                const updatedExisting = existingActivities.map((a) => {
                    if (!matchesTxRef(a, txRefCode)) return a;
                    matchedExisting = true;
                    return {
                        ...a,
                        refCode: txRefCode,
                        status: 'rejected',
                        confirmedByAdmin: false,
                        title: rejectTitle,
                        dateStr: nowLabel
                    };
                });

                nextActivities = matchedExisting
                    ? updatedExisting
                    : [rejectActivity, ...updatedExisting].slice(0, 200);

                t.set(playerDocRef, {
                    activities: nextActivities,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
            } else {
                txStatus = 'pending';
            }

            t.set(txDocRef, {
                refCode: txRefCode,
                eventType,
                playerEmail: normEmail,
                playerId: playerId || currentPlayer.playerId || null,
                amountFcfa: amount,
                channel: channel || 'unknown',
                status: txStatus,
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            return {
                alreadyProcessed: false,
                refCode: txRefCode,
                eventType,
                playerEmail: normEmail,
                amountFcfa: amount,
                status: txStatus,
                balance: nextBalance,
                totalDeposits: nextTotalDeposits,
                isActivated,
                isVip,
                hasMadeFirstDeposit,
                accountStatus,
                isBlocked,
                shouldDistributeReferral
            };
        });

        // Distribution automatique des commissions parrainage (10% / 5% / 2%) sur dépôt validé
        if (normalizedAction === 'approve' && eventType === 'deposit' && result.shouldDistributeReferral && amount > 0) {
            const depositorSnap = await playerDocRef.get();
            const depositorData = depositorSnap.exists ? depositorSnap.data() : null;
            let currentRefCode = depositorData?.referredByCode || depositorData?.referredBy || null;

            const tiers = [
                { rate: 0.10, label: 'Niveau 1 (10%)' },
                { rate: 0.05, label: 'Niveau 2 (5%)' },
                { rate: 0.02, label: 'Niveau 3 (2%)' }
            ];

            for (const tier of tiers) {
                if (!currentRefCode) break;
                const refSnap = await db.doc(`artifacts/${appId}/public/data/referral_index/${String(currentRefCode).toUpperCase()}`).get();
                if (!refSnap.exists || !refSnap.data()?.normEmail) break;

                const sponsorRef = db.doc(`artifacts/${appId}/public/data/players/${refSnap.data().normEmail}`);
                const sponsorSnap = await sponsorRef.get();
                if (!sponsorSnap.exists) break;

                const sponsor = sponsorSnap.data();
                if (sponsor.hasMadeFirstDeposit) {
                    const commission = Math.round(amount * tier.rate);
                    const nowLabel = `${new Date().toLocaleDateString('fr-FR')} à ${new Date().toLocaleTimeString('fr-FR')}`;
                    const sponsorLogs = Array.isArray(sponsor.referralLogs) ? sponsor.referralLogs : [];
                    const sponsorActs = Array.isArray(sponsor.activities) ? sponsor.activities : [];

                    sponsorLogs.unshift({
                        fromName: depositorData?.name || normEmail,
                        levelLabel: tier.label,
                        amount: commission,
                        dateStr: nowLabel
                    });
                    sponsorActs.unshift({
                        category: 'deposit',
                        type: 'referral',
                        status: 'approved',
                        confirmedByAdmin: true,
                        title: `Commission Parrainage ${tier.label}`,
                        detail: `Réf ${txRefCode} • Filleul : ${depositorData?.name || normEmail}`,
                        amount: commission,
                        isPositive: true,
                        dateStr: nowLabel
                    });

                    await sponsorRef.set({
                        balance: Number(sponsor.balance || 0) + commission,
                        referralEarnings: Number(sponsor.referralEarnings || 0) + commission,
                        referralLogs: sponsorLogs.slice(0, 200),
                        activities: sponsorActs.slice(0, 200),
                        updatedAt: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });
                }
                currentRefCode = sponsor.referredByCode || sponsor.referredBy || null;
            }
        }

        return res.status(200).json({
            ok: true,
            message: result.alreadyProcessed
                ? 'Transaction déjà traitée (idempotence respectée).'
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
