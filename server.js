require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');
const { marked } = require('marked');
const admin = require('firebase-admin');

const app = express();
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}
const historyFilePath = path.join(dataDir, 'chat_histories.json');

if (!admin.apps.length) {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
            projectId: 'otomo-a935f'
        });
    } else {
        admin.initializeApp({
            projectId: 'otomo-a935f'
        });
    }
}

function loadHistories() {
    if (!fs.existsSync(historyFilePath)) {
        return {};
    }
    try {
        return JSON.parse(fs.readFileSync(historyFilePath, 'utf8'));
    } catch (err) {
        console.error('履歴ファイルの読み込みエラー:', err);
        return {};
    }
}

function saveHistories(data) {
    fs.writeFileSync(historyFilePath, JSON.stringify(data, null, 2), 'utf8');
}

function getUserMessages(uid) {
    const all = loadHistories();
    return Array.isArray(all[uid]) ? all[uid] : [];
}

function appendUserMessage(uid, role, content, isHtml = false) {
    const all = loadHistories();
    if (!Array.isArray(all[uid])) {
        all[uid] = [];
    }
    all[uid].push({
        role,
        content,
        isHtml,
        createdAt: new Date().toISOString()
    });
    saveHistories(all);
    return all[uid].length;
}

function clearUserMessages(uid) {
    const all = loadHistories();
    all[uid] = [];
    saveHistories(all);
}

async function verifyAuthToken(req) {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
        return null;
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
        return null;
    }
    try {
        const decoded = await admin.auth().verifyIdToken(idToken);
        if (!decoded || !decoded.uid) return null;
        return decoded;
    } catch (err) {
        console.error('IDトークン検証エラー:', err.message);
        return null;
    }
}

const upload = multer({ dest: uploadDir });
const ai = new GoogleGenAI();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const chatSessions = {};

async function retryOperation(fn, retries = 3, delay = 2000) {
    for (let i = 0; i < retries; i++) {
        try {
            return await fn();
        } catch (error) {
            const status = error?.status || error?.response?.status;
            if (status === 503 && i < retries - 1) {
                console.log(`APIが混雑しています（503）。${delay / 1000}秒後に再試行します... (${i + 1}/${retries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
                delay *= 2;
            } else {
                throw error;
            }
        }
    }
}

app.post('/api/parse-sheet', upload.single('sheet'), async (req, res) => {
    const file = req.file;
    try {
        if (!file) {
            return res.status(400).json({ error: '楽譜の画像またはファイルをアップロードしてください。' });
        }

        const fileBuffer = fs.readFileSync(file.path);
        const base64Data = fileBuffer.toString('base64');
        const mimeType = file.mimetype || 'image/png';

        let response;
        await retryOperation(async () => {
            response = await ai.models.generateContent({
                model: 'gemini-3.6-flash',
                contents: [
                    {
                        inlineData: {
                            data: base64Data,
                            mimeType
                        }
                    },
                    `この楽譜（画像または楽譜ファイル）から演奏順の音符を読み取り、JSON配列のみで出力してください。
各要素は {"note":"C4","beats":1} の形式にしてください。
- note は音名とオクターブ（例: "C4", "D4", "Eb4", "F#4", "G4", "A4", "Bb4"）。休符の場合は "REST"。
- beats は4分音符を1とした拍数（全音符=4, 2分=2, 4分=1, 8分=0.5, 16分=0.25）。
コードや説明文、マークダウン記号は一切含めず、純粋なJSON配列だけを返してください。`
                ]
            });
        });

        const rawText = (response.text || '').trim()
            .replace(/^```json\s*/i, '')
            .replace(/^```\s*/i, '')
            .replace(/```$/i, '')
            .trim();

        const parsed = JSON.parse(rawText);
        if (!Array.isArray(parsed)) {
            throw new Error('配列形式ではありません');
        }

        const notes = parsed
            .map((item, idx) => ({
                id: idx + 1,
                note: String(item.note || 'C4').trim(),
                beats: Math.max(0.25, Number(item.beats) || 1)
            }))
            .filter(item => item.note.length > 0);

        res.json({ notes });
    } catch (error) {
        console.error('Sheet parse error:', error);
        res.status(500).json({ error: '楽譜の読み取りに失敗しました。別の画像・ファイルでお試しください。' });
    } finally {
        if (file && file.path && fs.existsSync(file.path)) {
            fs.unlink(file.path, () => {});
        }
    }
});

app.get('/api/history', async (req, res) => {
    const decodedUser = await verifyAuthToken(req);
    if (!decodedUser) {
        return res.status(401).json({ error: '認証が必要です。' });
    }
    const messages = getUserMessages(decodedUser.uid);
    res.json({ messages });
});

app.delete('/api/history', async (req, res) => {
    const decodedUser = await verifyAuthToken(req);
    if (!decodedUser) {
        return res.status(401).json({ error: '認証が必要です。' });
    }
    clearUserMessages(decodedUser.uid);
    res.json({ ok: true, messages: [] });
});

app.post('/api/chat', upload.single('media'), async (req, res) => {
    const file = req.file;
    try {
        const { message, sessionId = 'default' } = req.body;
        const decodedUser = await verifyAuthToken(req);
        const effectiveSessionId = decodedUser ? decodedUser.uid : sessionId;

        if (!message && !file) {
            return res.status(400).json({ error: "メッセージまたはファイルを送信してください。" });
        }

        if (!chatSessions[effectiveSessionId]) {
            chatSessions[effectiveSessionId] = ai.chats.create({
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

        const chat = chatSessions[effectiveSessionId];
        let response;

        await retryOperation(async () => {
            if (file) {
                const fileBuffer = fs.readFileSync(file.path);
                const base64Data = fileBuffer.toString('base64');

                response = await chat.sendMessage({
                    message: [
                        message || "このファイルについて解説してください。",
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

        const rawText = response.text || "";
        const htmlReply = await marked.parse(rawText);

        if (decodedUser) {
            const userDisplay = (message || '') + (file ? ` [${file.originalname}]` : '');
            appendUserMessage(decodedUser.uid, 'user', userDisplay, false);
            appendUserMessage(decodedUser.uid, 'assistant', htmlReply, true);
        }

        res.json({ reply: htmlReply });
    } catch (error) {
        console.error("API Error:", error);
        res.status(500).json({ error: "AIの応答取得に失敗しました。しばらく待ってから再度お試しください。" });
    } finally {
        if (file && file.path && fs.existsSync(file.path)) {
            fs.unlink(file.path, () => {});
        }
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`otomo サーバー起動完了: http://localhost:${PORT}`);
});
