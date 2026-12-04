import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { RelaySession } from '../relay.js';
import PersonalityCache from '../PersonalityCache.js';
import { startApp, FakeDatabase, FakeOpenAI, testPersonality, TWILIO_NUMBER } from './helpers.js';

const setup = { type: 'setup', callSid: 'CA9', from: '+15559998888', to: TWILIO_NUMBER, customParameters: { called: TWILIO_NUMBER } };
const prompt = text => ({ type: 'prompt', voicePrompt: text, lang: 'en-US', last: true });

async function session(openAIUtility = new FakeOpenAI()) {
    const database = new FakeDatabase();
    const personalityCache = new PersonalityCache();
    await personalityCache.load(new FakeDatabase({
        personality: [testPersonality],
        phone_personality: [{ phone: TWILIO_NUMBER, name: 'tester' }],
    }));
    const sent = [];
    const s = new RelaySession(data => sent.push(JSON.parse(data)), {
        database, personalityCache, openAIUtility, logger: { log() {}, warn() {}, error() {} },
    });
    const handle = message => s.handle(JSON.stringify(message));
    const settle = async () => { await s.queue; await s.reply?.done; await s.lastReply?.done; };
    const history = async () => (await database.getDocument('calls', { callSid: 'CA9' }))?.userMessages;
    return { s, sent, handle, settle, history, openAIUtility };
}

describe('RelaySession', () => {
    it('streams the reply as text tokens, then a final last:true', async () => {
        const t = await session(new FakeOpenAI('Hi there. How are you?'));
        await t.handle(setup);
        await t.handle(prompt('hello'));
        await t.settle();
        assert.deepEqual(t.sent, [
            { type: 'text', token: 'Hi ', last: false },
            { type: 'text', token: 'there. ', last: false },
            { type: 'text', token: 'How ', last: false },
            { type: 'text', token: 'are ', last: false },
            { type: 'text', token: 'you?', last: false },
            { type: 'text', token: '', last: true },
        ]);
        assert.deepEqual(await t.history(), [
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'Hi there. How are you?' },
        ]);
    });

    it('uses the personality for the called number', async () => {
        const t = await session();
        await t.handle(setup);
        await t.handle(prompt('hello'));
        await t.settle();
        assert.equal(t.openAIUtility.requests[0].personality.name, 'tester');
    });

    it('ignores partial prompts and empty speech', async () => {
        const t = await session();
        await t.handle(setup);
        await t.handle({ type: 'prompt', voicePrompt: 'hel', last: false });
        await t.handle(prompt('   '));
        await t.settle();
        assert.equal(t.openAIUtility.requests.length, 0);
    });

    it('strips markdown symbols from tokens', async () => {
        const t = await session(new FakeOpenAI('**Bold** #1 `code`'));
        await t.handle(setup);
        await t.handle(prompt('hi'));
        await t.settle();
        assert.equal(t.sent.map(m => m.token).join(''), 'Bold 1 code');
    });

    it('apologises when OpenAI fails, and keeps the call going', async () => {
        const t = await session(new FakeOpenAI(new Error('rate limited')));
        await t.handle(setup);
        await t.handle(prompt('hello'));
        await t.settle();
        assert.equal(t.sent.length, 1);
        assert.equal(t.sent[0].last, true);
        assert.match(t.sent[0].token, /Sorry/);
        assert.deepEqual(await t.history(), [{ role: 'user', content: 'hello' }]);
    });

    it('on interrupt mid-stream, stops the stream and keeps only what was heard', async () => {
        const openAI = new FakeOpenAI('Once upon a time there was a very long story.');
        openAI.hold = true;
        const t = await session(openAI);
        await t.handle(setup);
        await t.handle(prompt('tell me a story'));
        await t.handle({ type: 'interrupt', utteranceUntilInterrupt: 'Once', durationUntilInterruptMs: 300 });
        await t.settle();
        assert.equal(t.sent.length, 1, 'nothing more is sent after the interrupt');
        assert.deepEqual(await t.history(), [
            { role: 'user', content: 'tell me a story' },
            { role: 'assistant', content: 'Once...' },
        ]);
    });

    it('on interrupt after streaming finished (still being spoken), trims the stored reply', async () => {
        const t = await session(new FakeOpenAI('A long reply the caller only heard part of.'));
        await t.handle(setup);
        await t.handle(prompt('go'));
        await t.settle();
        await t.handle({ type: 'interrupt', utteranceUntilInterrupt: 'A long reply', durationUntilInterruptMs: 900 });
        await t.handle(prompt('stop, new topic'));
        await t.settle();
        assert.deepEqual((await t.history()).map(m => m.content), [
            'go', 'A long reply...', 'stop, new topic', 'A long reply the caller only heard part of.',
        ]);
        // The model saw the trimmed history on the second turn.
        assert.equal(t.openAIUtility.requests[1].userMessages[1].content, 'A long reply...');
    });

    it('drops the reply entirely when interrupted before any of it was heard', async () => {
        const t = await session(new FakeOpenAI('Unheard words.'));
        await t.handle(setup);
        await t.handle(prompt('go'));
        await t.settle();
        await t.handle({ type: 'interrupt', utteranceUntilInterrupt: '', durationUntilInterruptMs: 0 });
        assert.deepEqual((await t.history()).map(m => m.role), ['user']);
    });

    it('ignores an interrupt of the welcome greeting', async () => {
        const t = await session();
        await t.handle(setup);
        await t.handle({ type: 'interrupt', utteranceUntilInterrupt: 'Hello, test', durationUntilInterruptMs: 200 });
        assert.deepEqual(await t.history(), []);
    });
});

describe('relay over HTTP and WebSocket', () => {
    let ctx;
    afterEach(async () => ctx?.close());

    it('/relay-webhook answers with ConversationRelay TwiML for the called number', async () => {
        ctx = await startApp({ env: { RELAY_VOICE: 'abc123-v4' } });
        const res = await ctx.twilioRequest('/relay-webhook', { CallSid: 'CA1', Called: TWILIO_NUMBER, From: '+1555' }, { method: 'POST' });
        assert.equal(res.status, 200);
        assert.match(res.text, /<Connect action="\/relay-ended"><ConversationRelay url="wss:\/\/voice.example.com\/relay"/);
        assert.match(res.text, /welcomeGreeting="Hello, test caller!"/);
        assert.match(res.text, /ttsProvider="ElevenLabs"/);
        assert.match(res.text, /voice="abc123-v4"/);
        assert.match(res.text, /interruptible="any"/);
        assert.match(res.text, /<Parameter name="called" value="\+15550001111"\/>/);
    });

    it('/relay-webhook also works with GET', async () => {
        ctx = await startApp();
        const res = await ctx.twilioRequest('/relay-webhook', { CallSid: 'CA1', Called: TWILIO_NUMBER });
        assert.equal(res.status, 200);
        assert.match(res.text, /<ConversationRelay/);
    });

    it('/relay-ended hangs up, apologising first if the session failed', async () => {
        ctx = await startApp();
        const ok = await ctx.twilioRequest('/relay-ended', { CallSid: 'CA1', SessionStatus: 'completed' }, { method: 'POST' });
        assert.match(ok.text, /<Response><Hangup\/><\/Response>/);
        const failed = await ctx.twilioRequest('/relay-ended', { CallSid: 'CA1', SessionStatus: 'failed', ErrorCode: '64105' }, { method: 'POST' });
        assert.match(failed.text, /Sorry, something went wrong.*<Hangup\/>/);
    });

    it('runs a conversation over a signed WebSocket', async () => {
        ctx = await startApp({ openAIUtility: new FakeOpenAI('Hello back!') });
        const ws = await ctx.relaySocket();
        ws.sendJson(setup);
        ws.sendJson(prompt('hello'));
        const tokens = [];
        for (let m = await ws.next(); ; m = await ws.next()) {
            tokens.push(m.token);
            if (m.last) break;
        }
        assert.equal(tokens.join(''), 'Hello back!');
        ws.close();
    });

    it('refuses an unsigned WebSocket', async () => {
        ctx = await startApp();
        await assert.rejects(ctx.relaySocket({ sign: false }), /HTTP 403/);
    });

    it('refuses WebSockets on other paths', async () => {
        ctx = await startApp();
        await assert.rejects(ctx.relaySocket({ path: '/other' }));
    });
});
