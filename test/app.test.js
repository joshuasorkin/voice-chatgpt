import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    startApp, FakeOpenAI, FakeTwilioClient, FakeDatabase, TWILIO_NUMBER,
} from './helpers.js';

const callParams = (extra = {}) => ({ CallSid: 'CA123', Called: TWILIO_NUMBER, From: '+15559998888', ...extra });

describe('call flow', () => {
    let ctx;
    afterEach(async () => ctx?.close());

    describe('GET /twilio-webhook', () => {
        beforeEach(async () => { ctx = await startApp(); });

        it('greets a new caller with the personality\'s initial greeting inside a speech gather', async () => {
            const res = await ctx.twilioRequest('/twilio-webhook', callParams());
            assert.equal(res.status, 200);
            assert.match(res.type, /xml/);
            assert.match(res.text, /<Gather input="speech" action="\/enqueue-and-process" method="GET"/);
            assert.match(res.text, /<Say voice="Polly.Russell"><prosody rate="90%">Hello, test caller!<\/prosody><\/Say>/);
            assert.match(res.text, /<Redirect method="GET">\/twilio-webhook<\/Redirect>/);
        });

        it('uses the default greeting once the caller has spoken', async () => {
            await ctx.database.createDocument('calls', { callSid: 'CA123', userMessages: [{ role: 'user', content: 'hi' }] });
            const res = await ctx.twilioRequest('/twilio-webhook', callParams());
            assert.match(res.text, /Anything else\?/);
        });

        it('repeats the pending question and keeps it in the redirect', async () => {
            const res = await ctx.twilioRequest('/twilio-webhook', callParams({ question: 'What is your favorite color?' }));
            assert.match(res.text, /What is your favorite color\?/);
            assert.match(res.text, /<Redirect method="GET">\/twilio-webhook\?question=What%20is%20your%20favorite%20color%3F<\/Redirect>/);
        });

        it('forwards speech to /enqueue-and-process', async () => {
            const res = await ctx.twilioRequest('/twilio-webhook', callParams({ SpeechResult: 'tell me a joke' }));
            assert.match(res.text, /<Redirect method="GET">\/enqueue-and-process\?SpeechResult=tell%20me%20a%20joke<\/Redirect>/);
        });

        it('falls back to the built-in personality for an unknown number', async () => {
            const res = await ctx.twilioRequest('/twilio-webhook', callParams({ Called: '+19990000000' }));
            assert.equal(res.status, 200);
            assert.match(res.text, /I&apos;m ChatGPT|I'm ChatGPT/);
        });
    });

    describe('GET /enqueue-and-process', () => {
        it('stores the speech, puts the caller on hold, then speaks the reply', async () => {
            ctx = await startApp({ openAIUtility: new FakeOpenAI('Here is a fact. Want to hear another one?') });
            const res = await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: 'tell me a fact' }));
            assert.match(res.text, /<Enqueue waitUrl="\/wait">holdQueue<\/Enqueue>/);

            await ctx.settle();

            const [request] = ctx.openAIUtility.requests;
            assert.deepEqual(request.userMessages, [{ role: 'user', content: 'tell me a fact' }]);
            assert.equal(request.personality.name, 'tester');

            const stored = await ctx.database.getDocument('calls', { callSid: 'CA123' });
            assert.deepEqual(stored.userMessages, [
                { role: 'user', content: 'tell me a fact' },
                { role: 'assistant', content: 'Here is a fact. Want to hear another one?' },
            ]);

            const [update] = ctx.twilioClient.updates;
            assert.equal(update.sid, 'CA123');
            assert.match(update.twiml, /<Gather input="dtmf speech"/);
            assert.match(update.twiml, /actionOnEmptyResult="true"/);
            // The absolute URL comes from the forwarded https host, as Twilio needs.
            assert.match(update.twiml, /action="https:\/\/voice.example.com\/twilio-webhook\?question=Want%20to%20hear%20another%20one%3F"/);
            assert.match(update.twiml, /Here is a fact. Want to hear another one\?/);
        });

        it('sends the whole conversation on later turns', async () => {
            ctx = await startApp();
            await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: 'first' }));
            await ctx.settle();
            await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: 'second' }));
            await ctx.settle();
            assert.deepEqual(ctx.openAIUtility.requests[1].userMessages.map(m => m.role), ['user', 'assistant', 'user']);
            assert.equal(ctx.openAIUtility.requests[1].userMessages[2].content, 'second');
        });

        it('strips markdown from the reply before it is spoken', async () => {
            ctx = await startApp({ openAIUtility: new FakeOpenAI('**Bold** idea:\n- one\n- two') });
            await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: 'ideas' }));
            await ctx.settle();
            assert.doesNotMatch(ctx.twilioClient.updates[0].twiml, /\*|- one/);
            assert.match(ctx.twilioClient.updates[0].twiml, /Bold idea: one two/);
        });

        it('apologises instead of crashing when OpenAI fails (the bug that took the live app down)', async () => {
            ctx = await startApp({ openAIUtility: new FakeOpenAI(new Error('The model `gpt-3.5-turbo` has been deprecated')) });
            await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: 'hello' }));
            await ctx.settle();
            assert.equal(ctx.twilioClient.updates.length, 1);
            assert.match(ctx.twilioClient.updates[0].twiml, /Sorry, there was an error while processing your request./);
            const stored = await ctx.database.getDocument('calls', { callSid: 'CA123' });
            assert.equal(stored.userMessages.length, 1, 'no assistant message is stored for a failed reply');
        });

        it('does not touch a call that hung up while on hold', async () => {
            ctx = await startApp({ twilioClient: new FakeTwilioClient('completed') });
            await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: 'bye' }));
            await ctx.settle();
            assert.equal(ctx.twilioClient.updates.length, 0);
        });

        it('sends empty speech back to the greeting without calling OpenAI', async () => {
            ctx = await startApp();
            const res = await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: '  ' }));
            assert.match(res.text, /<Redirect method="GET">\/twilio-webhook<\/Redirect>/);
            assert.equal(ctx.openAIUtility.requests.length, 0);
        });

        it('answers with TwiML, not an error page, when the database fails', async () => {
            const database = new FakeDatabase();
            database.getOrCreateDocument = async () => { throw new Error('db down'); };
            ctx = await startApp({ database });
            const res = await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: 'hello' }));
            assert.equal(res.status, 200);
            assert.match(res.text, /Sorry, something went wrong/);
        });
    });

    describe('POST /wait', () => {
        it('plays the hold music on a loop', async () => {
            ctx = await startApp();
            const res = await ctx.twilioRequest('/wait', { CallSid: 'CA123' }, { method: 'POST' });
            assert.match(res.text, /<Play loop="0">https:\/\/example.com\/hold.mp3<\/Play>/);
        });

        it('pauses when no hold music is configured', async () => {
            ctx = await startApp({ env: { WAIT_URL: '' } });
            const res = await ctx.twilioRequest('/wait', { CallSid: 'CA123' }, { method: 'POST' });
            assert.match(res.text, /<Pause length="30"\/>/);
        });
    });

    describe('Twilio signature validation', () => {
        beforeEach(async () => { ctx = await startApp(); });

        it('accepts a signed repeat-question URL with an encoded "?" (twilio.webhook() rejects these)', async () => {
            const res = await ctx.twilioRequest('/twilio-webhook?question=Do%20you%20like%20it%3F', callParams());
            assert.equal(res.status, 200);
            assert.match(res.text, /Do you like it\?/);
        });

        it('rejects requests without a signature', async () => {
            const res = await ctx.twilioRequest('/enqueue-and-process', callParams({ SpeechResult: 'free credits' }), { sign: false });
            assert.equal(res.status, 400);
            assert.equal(ctx.openAIUtility.requests.length, 0);
        });

        it('rejects requests with a forged signature', async () => {
            const res = await ctx.twilioRequest('/twilio-webhook', callParams(), { sign: false, headers: { 'x-twilio-signature': 'forged' } });
            assert.equal(res.status, 403);
        });

        it('leaves /health open', async () => {
            const res = await fetch(`${ctx.origin}/health`);
            assert.equal(res.status, 200);
            assert.deepEqual(await res.json(), { ok: true });
        });
    });

    it('validates against PUBLIC_BASE_URL when set, whatever Host the proxy forwards', async () => {
        ctx = await startApp({ env: { PUBLIC_BASE_URL: 'https://voice.example.com/' } });
        const res = await ctx.twilioRequest('/twilio-webhook', callParams(), { headers: { host: 'internal:8080', 'x-forwarded-proto': 'http' } });
        assert.equal(res.status, 200);
    });

    it('accepts unsigned requests when validation is turned off', async () => {
        ctx = await startApp({ env: { TWILIO_VALIDATE_SIGNATURE: 'false' } });
        const res = await ctx.twilioRequest('/twilio-webhook', callParams(), { sign: false });
        assert.equal(res.status, 200);
    });
});

describe('/usage-alert', () => {
    let ctx;
    afterEach(async () => ctx?.close());
    const alertEnv = { ALERT_PHONE_NUMBER: '+15550002222', ALERT_CALLER_ID: TWILIO_NUMBER };
    const trigger = (extra = {}) => ({
        AccountSid: 'AC1', UsageTriggerSid: 'UT1', IdempotencyToken: 'tok-1', UsageCategory: 'totalprice',
        TriggerBy: 'price', TriggerValue: '20', CurrentValue: '23.456', Recurring: 'daily', ...extra,
    });

    it('phones the owner with what was crossed', async () => {
        const twilioClient = new FakeTwilioClient();
        ctx = await startApp({ env: alertEnv, twilioClient });
        const res = await ctx.twilioRequest('/usage-alert', trigger(), { method: 'POST' });
        assert.equal(res.status, 204);
        assert.equal(twilioClient.created.length, 1);
        const call = twilioClient.created[0];
        assert.equal(call.to, '+15550002222');
        assert.equal(call.from, TWILIO_NUMBER);
        assert.match(call.twiml, /spending has reached 23\.46 dollars today, over your limit of 20\.00 dollars/);
    });

    it('calls only once when Twilio retries the same callback', async () => {
        const twilioClient = new FakeTwilioClient();
        ctx = await startApp({ env: alertEnv, twilioClient });
        await ctx.twilioRequest('/usage-alert', trigger(), { method: 'POST' });
        const retry = await ctx.twilioRequest('/usage-alert', trigger(), { method: 'POST' });
        assert.equal(retry.status, 204);
        assert.equal(twilioClient.created.length, 1);
    });

    it('fails, so Twilio retries, when the call cannot be placed', async () => {
        const twilioClient = new FakeTwilioClient();
        twilioClient.failCreate = new Error('network down');
        ctx = await startApp({ env: alertEnv, twilioClient });
        const res = await ctx.twilioRequest('/usage-alert', trigger(), { method: 'POST' });
        assert.equal(res.status, 502);
        twilioClient.failCreate = null;
        await ctx.twilioRequest('/usage-alert', trigger(), { method: 'POST' });
        assert.equal(twilioClient.created.length, 1);
    });

    it('reports an error when no alert number is configured', async () => {
        const twilioClient = new FakeTwilioClient();
        ctx = await startApp({ twilioClient });
        const res = await ctx.twilioRequest('/usage-alert', trigger(), { method: 'POST' });
        assert.equal(res.status, 500);
        assert.equal(twilioClient.created.length, 0);
    });

    it('refuses unsigned requests', async () => {
        const twilioClient = new FakeTwilioClient();
        ctx = await startApp({ env: alertEnv, twilioClient });
        const res = await ctx.twilioRequest('/usage-alert', trigger(), { method: 'POST', sign: false });
        assert.equal(res.status, 400);
        assert.equal(twilioClient.created.length, 0);
    });
});
