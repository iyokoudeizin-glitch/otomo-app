require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');
const { marked } = require('marked');

const app = express();
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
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

app.post('/api/chat', upload.single('media'), async (req, res) => {
    const file = req.file;
    try {
        const { message, sessionId = 'default' } = req.body;

        if (!message && !file) {
            return res.status(400).json({ error: "メッセージまたはファイルを送信してください。" });
        }

        if (!chatSessions[sessionId]) {
            chatSessions[sessionId] = ai.chats.create({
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

        const chat = chatSessions[sessionId];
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
