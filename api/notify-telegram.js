export default async function handler(req, res) {
    // Autoriser les requêtes cross-origin (CORS) depuis GitHub Pages
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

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
        const botToken = process.env.TELEGRAM_BOT_TOKEN;
        const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID || '7413842233';

        if (!botToken) {
            return res.status(500).json({
                ok: false,
                error: 'Variable TELEGRAM_BOT_TOKEN manquante sur Vercel.'
            });
        }

        const payload = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const {
            refCode,
            eventType = 'withdraw',
            playerEmail,
            amountFcfa = 0,
            channel = 'site'
        } = payload;

        if (!playerEmail || !refCode) {
            return res.status(400).json({
                ok: false,
                error: 'Champs requis manquants : refCode et playerEmail.'
            });
        }

        const cleanEmail = String(playerEmail).trim().toLowerCase();
        const amount = Number(amountFcfa || 0);
        const callbackBase = `${eventType}|${refCode}|${cleanEmail}|${amount}`;

        const text = [
            '🔔 *Nouvelle demande — Impérial Arena*',
            `• *Type :* \`${eventType}\``,
            `• *Réf :* \`${refCode}\``,
            `• *Joueur :* \`${cleanEmail}\``,
            `• *Montant :* *${amount.toLocaleString('fr-FR')} FCFA*`,
            `• *Canal :* \`${channel}\``
        ].join('\n');

        const telegramRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: String(adminChatId),
                text,
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '✅ Valider', callback_data: `approve|${callbackBase}`.slice(0, 64) },
                            { text: '❌ Refuser', callback_data: `reject|${callbackBase}`.slice(0, 64) }
                        ]
                    ]
                }
            })
        });

        const telegramData = await telegramRes.json();
        if (!telegramRes.ok || !telegramData.ok) {
            return res.status(502).json({
                ok: false,
                error: 'Échec envoi notification Telegram.',
                details: telegramData
            });
        }

        return res.status(200).json({
            ok: true,
            messageId: telegramData.result?.message_id || null
        });
    } catch (error) {
        console.error('[NOTIFY TELEGRAM ERROR]', error);
        return res.status(500).json({
            ok: false,
            error: error?.message || 'Erreur interne du serveur.'
        });
    }
}
