require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const { GoogleGenAI } = require('@google/genai');
const { marked } = require('marked');

const app = express();
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}
const upload = multer({
    dest: uploadDir,
    limits: { fileSize: 25 * 1024 * 1024 }
});

const ai = new GoogleGenAI();

// --- Firebase Admin 初期化 ---
if (!admin.apps.length) {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount)
        });
    } else {
        admin.initializeApp({
            credential: admin.credential.applicationDefault()
        });
    }
}

const db = admin.firestore();
const FREE_CHAT_LIMIT = 5;
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// セッション管理（ユーザーUIDごとに保持）
const chatSessions = {};

async function retryOperation(fn, retries = 3, delay = 2000) {
    for (let i = 0; i < retries; i++) {
        try {
            return await fn();
        } catch (error) {
            if (error.status === 503 && i < retries - 1) {
                console.log(`APIが混雑しています（503）。${delay / 1000}秒後に再試行します... (${i + 1}/${retries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
                delay *= 2;
            } else {
                throw error;
            }
        }
    }
}

// --- 認証ミドルウェア（ログイン必須） ---
async function requireAuth(req, res, next) {
    try {
        const authHeader = req.headers.authorization || '';
        const match = authHeader.match(/^Bearer\s+(.+)$/i);
        if (!match) {
            return res.status(401).json({ error: 'ログインが必要です。' });
        }
        const decoded = await admin.auth().verifyIdToken(match[1]);
        req.authUser = decoded;
        next();
    } catch (err) {
        console.error('Auth verification error:', err);
        return res.status(401).json({ error: '認証トークンが無効または期限切れです。再ログインしてください。' });
    }
}

// --- ユーザードキュメント取得・作成 ---
async function getOrCreateUserProfile(decodedToken) {
    const uid = decodedToken.uid;
    const email = (decodedToken.email || '').toLowerCase();
    const userRef = db.collection('users').doc(uid);
    const snap = await userRef.get();

    const envAdmin = email && ADMIN_EMAILS.includes(email);

    if (!snap.exists) {
        const profile = {
            uid,
            email: decodedToken.email || '',
            displayName: decodedToken.name || '名前未設定ユーザー',
            role: envAdmin ? 'admin' : 'user',
            isPro: false,
            chatCount: 0,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };
        await userRef.set(profile);
        return {
            ...profile,
            isUnlimited: profile.role === 'admin' || profile.isPro === true,
            remainingChats: profile.role === 'admin' || profile.isPro ? null : FREE_CHAT_LIMIT
        };
    }

    const data = snap.data();
    const role = (data.role === 'admin' || envAdmin) ? 'admin' : 'user';
    const isPro = Boolean(data.isPro);
    const chatCount = Number(data.chatCount || 0);

    const updates = {
        email: decodedToken.email || data.email || '',
        displayName: decodedToken.name || data.displayName || '名前未設定ユーザー',
        role,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };
    await userRef.set(updates, { merge: true });

    const isUnlimited = role === 'admin' || isPro;
    return {
        uid,
        email: updates.email,
        displayName: updates.displayName,
        role,
        isPro,
        chatCount,
        isUnlimited,
        remainingChats: isUnlimited ? null : Math.max(0, FREE_CHAT_LIMIT - chatCount)
    };
}

// --- チャット履歴読み込み ---
async function getUserMessages(uid) {
    const snap = await db
        .collection('users')
        .doc(uid)
        .collection('messages')
        .orderBy('createdAt', 'asc')
        .limit(200)
        .get();

    return snap.docs.map(doc => {
        const d = doc.data();
        return {
            id: doc.id,
            role: d.role,
            content: d.content,
            mediaName: d.mediaName || null,
            createdAt: d.createdAt ? d.createdAt.toMillis() : Date.now()
        };
    });
}

// --- 自分のプロフィール＆チャット履歴取得 ---
app.get('/api/me', requireAuth, async (req, res) => {
    try {
        const profile = await getOrCreateUserProfile(req.authUser);
        const messages = await getUserMessages(profile.uid);
        res.json({ user: profile, messages });
    } catch (error) {
        console.error('/api/me error:', error);
        res.status(500).json({ error: 'ユーザー情報の取得に失敗しました。' });
    }
});

// --- 課金プラン有効化（無制限化） ---
app.post('/api/billing/upgrade', requireAuth, async (req, res) => {
    try {
        const profile = await getOrCreateUserProfile(req.authUser);
        const { plan = 'pro_monthly' } = req.body || {};

        await db.collection('users').doc(profile.uid).set({
            isPro: true,
            plan,
            upgradedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        const updated = await getOrCreateUserProfile(req.authUser);
        res.json({
            message: '課金プランが有効になりました！チャットが無制限で使えます。',
            user: updated
        });
    } catch (error) {
        console.error('/api/billing/upgrade error:', error);
        res.status(500).json({ error: '課金処理の更新に失敗しました。' });
    }
});

// --- チャット送信（ログイン必須・回数制限・履歴保存） ---
app.post('/api/chat', requireAuth, upload.single('media'), async (req, res) => {
    const file = req.file;
    try {
        const profile = await getOrCreateUserProfile(req.authUser);
        const message = (req.body.message || '').trim();

        if (!message && !file) {
            return res.status(400).json({ error: 'メッセージまたはファイルを入力してください。' });
        }

        if (!profile.isUnlimited && profile.chatCount >= FREE_CHAT_LIMIT) {
            return res.status(403).json({
                code: 'CHAT_LIMIT_REACHED',
                error: `無料プランの上限（${FREE_CHAT_LIMIT}回）に達しました。課金すると無制限に利用できます。`,
                user: profile
            });
        }

        if (!chatSessions[profile.uid]) {
            chatSessions[profile.uid] = ai.chats.create({
                model: 'gemini-3.6-flash',
                config: {
                    systemInstruction: `あなたは音楽学習プラットフォーム「otomo」の優秀なAIアシスタントです。音楽理論、楽譜の読み方、楽器の練習方法などを分かりやすく教えてください。

【出力のルール】
- 前置きの挨拶や不要な相槌（「〜ですね」「お答えします」など）は省き、結論から簡潔に答えてください。
- 長文の段落は避け、要点は箇条書きを使って分かりやすくまとめてください。
- またHTMLタグなどの余計な記述は表示させないようにしてください。`
                }
            });
        }

        const chat = chatSessions[profile.uid];
        let response;

        await retryOperation(async () => {
            if (file) {
                const fileBuffer = fs.readFileSync(file.path);
                const base64Data = fileBuffer.toString('base64');

                response = await chat.sendMessage({
                    message: [
                        message || 'このファイルについて解説してください。',
                        {
                            inlineData: {
                                data: base64Data,
                                mimeType: file.mimetype
                            }
                        }
                    ]
                });
            } else {
                response = await chat.sendMessage({ message });
            }
        });

        const rawText = response.text || '';
        const htmlReply = marked.parse(rawText);

        // ユーザー発言とAI応答をアカウントごとに保存
        const userCol = db.collection('users').doc(profile.uid).collection('messages');
        await userCol.add({
            role: 'user',
            content: message || '(ファイル添付)',
            mediaName: file ? file.originalname : null,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
        await userCol.add({
            role: 'assistant',
            content: htmlReply,
            mediaName: null,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        // 管理者・課金ユーザー以外は利用回数を +1
        if (!profile.isUnlimited) {
            await db.collection('users').doc(profile.uid).set({
                chatCount: admin.firestore.FieldValue.increment(1),
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
        }

        const updatedProfile = await getOrCreateUserProfile(req.authUser);

        res.json({
            reply: htmlReply,
            user: updatedProfile
        });
    } catch (error) {
        console.error('API Error:', error);
        res.status(500).json({ error: 'AIの応答取得に失敗しました。しばらく待ってから再度お試しください。' });
    } finally {
        if (file && file.path && fs.existsSync(file.path)) {
            try {
                fs.unlinkSync(file.path);
            } catch (unlinkErr) {
                console.error('Failed to remove temp file:', unlinkErr);
            }
        }
    }
});

// --- 管理者API：全利用者一覧 ---
app.get('/api/admin/users', requireAuth, async (req, res) => {
    try {
        const caller = await getOrCreateUserProfile(req.authUser);
        if (caller.role !== 'admin') {
            return res.status(403).json({ error: '管理者権限が必要です。' });
        }

        const snap = await db.collection('users').orderBy('updatedAt', 'desc').limit(100).get();
        const users = snap.docs.map(doc => {
            const d = doc.data();
            const role = d.role || 'user';
            const isPro = Boolean(d.isPro);
            const chatCount = Number(d.chatCount || 0);
            return {
                uid: doc.id,
                email: d.email || '',
                displayName: d.displayName || '名前未設定',
                role,
                isPro,
                chatCount,
                isUnlimited: role === 'admin' || isPro
            };
        });

        res.json({ users });
    } catch (error) {
        console.error('/api/admin/users error:', error);
        res.status(500).json({ error: '利用者一覧の取得に失敗しました。' });
    }
});

// --- 管理者API：特定利用者のチャット履歴閲覧 ---
app.get('/api/admin/users/:targetUid/chats', requireAuth, async (req, res) => {
    try {
        const caller = await getOrCreateUserProfile(req.authUser);
        if (caller.role !== 'admin') {
            return res.status(403).json({ error: '管理者権限が必要です。' });
        }

        const targetUid = req.params.targetUid;
        const targetSnap = await db.collection('users').doc(targetUid).get();
        if (!targetSnap.exists) {
            return res.status(404).json({ error: '対象ユーザーが見つかりません。' });
        }

        const targetData = targetSnap.data();
        const messages = await getUserMessages(targetUid);

        res.json({
            targetUser: {
                uid: targetUid,
                email: targetData.email || '',
                displayName: targetData.displayName || '名前未設定',
                role: targetData.role || 'user',
                isPro: Boolean(targetData.isPro),
                chatCount: Number(targetData.chatCount || 0)
            },
            messages
        });
    } catch (error) {
        console.error('/api/admin/users/:targetUid/chats error:', error);
        res.status(500).json({ error: '対象ユーザーのチャット履歴取得に失敗しました。' });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`otomo サーバー起動完了: http://localhost:${PORT}`);
});
