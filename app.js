// The Twilio webhook endpoints. Everything external (database, OpenAI, the
// Twilio REST client) is passed in, so tests can run the real call flow
// against fakes.
//
// Call flow:
//   1. Caller dials in -> GET /twilio-webhook: greeting inside a speech <Gather>.
//   2. Caller speaks   -> GET /enqueue-and-process: store their words, put them
//      on hold (<Enqueue>, music from /wait) and ask OpenAI in the background.
//   3. Reply arrives   -> the live call is redirected (REST API) to TwiML that
//      speaks the reply inside a new <Gather>, then back to step 1 with the
//      reply's closing question to repeat if the caller stays silent.

import express from 'express';
import twilio from 'twilio';

import Call from './Call.js';
import { RELAY_PATH } from './relay.js';
import StringAnalyzer from './StringAnalyzer.js';
import TwimlBuilder from './twimlBuilder.js';

const { VoiceResponse } = twilio.twiml;
const ENDED_STATUSES = new Set(['completed', 'canceled', 'failed', 'busy', 'no-answer']);

export function createApp({ config, database, personalityCache, openAIUtility, twilioClient, logger = console }) {
    const app = express();
    // Fly.io terminates TLS; trust its X-Forwarded-* headers so req.protocol is
    // https, which Twilio signature checks and absolute URLs depend on.
    app.set('trust proxy', true);
    app.use(express.urlencoded({ extended: false }));

    const twimlBuilder = new TwimlBuilder(config.twilio);
    const stringAnalyzer = new StringAnalyzer();
    // Background OpenAI work still running; tests await it.
    const pending = new Set();
    app.locals.pending = pending;

    // Twilio sends its parameters in the query string for GET and the body for POST.
    const param = (req, name) => req.query?.[name] ?? req.body?.[name];
    const baseUrl = req => config.publicBaseUrl ?? `${req.protocol}://${req.get('host')}`;

    // Rejects requests not signed with our Twilio auth token, so nobody else
    // can spend our OpenAI credit. Not twilio.webhook(): it turns every %3F in
    // the URL into "?" before checking, which breaks our ?question=...%3F URLs.
    function twilioOnly(req, res, next) {
        if (!config.twilio.validateSignature) return next();
        const signature = req.get('x-twilio-signature');
        if (!signature) return res.status(400).type('text/plain').send('Missing X-Twilio-Signature header');
        const url = baseUrl(req) + req.originalUrl;
        const params = req.method === 'POST' ? (req.body ?? {}) : {};
        if (!twilio.validateRequest(config.twilio.authToken, signature, url, params)) {
            logger.warn(`Rejected request with a bad Twilio signature: ${req.method} ${req.path}`);
            return res.status(403).type('text/plain').send('Invalid Twilio signature');
        }
        next();
    }
    const sendTwiml = (res, twiml) => res.type('text/xml').send(twiml.toString());

    app.get('/health', (req, res) => res.json({ ok: true }));

    app.get('/twilio-webhook', twilioOnly, async (req, res, next) => {
        try {
            const twiml = new VoiceResponse();
            const speechResult = param(req, 'SpeechResult');
            if (speechResult) {
                twiml.redirect({ method: 'GET' }, `/enqueue-and-process?SpeechResult=${encodeURIComponent(speechResult)}`);
                return sendTwiml(res, twiml);
            }

            const personality = personalityCache.getPersonality(param(req, 'Called'));
            const question = req.query.question;
            let greeting = question;
            if (!greeting) {
                const call = new Call(database, param(req, 'CallSid'));
                await call.getOrCreate();
                greeting = call.userMessages.length === 0
                    ? personality.response_initial
                    : personality.response_default;
            }

            const gather = twiml.gather({
                input: 'speech',
                action: '/enqueue-and-process',
                method: 'GET',
                speechTimeout: config.twilio.speechTimeout,
                timeout: config.twilio.gatherTimeout,
            });
            twimlBuilder.sayReading(gather, greeting);
            // Silence: come back here and ask again.
            twiml.redirect({ method: 'GET' }, `/twilio-webhook${question ? `?question=${encodeURIComponent(question)}` : ''}`);
            sendTwiml(res, twiml);
        } catch (error) {
            next(error);
        }
    });

    app.get('/enqueue-and-process', twilioOnly, async (req, res, next) => {
        try {
            const userSpeech = param(req, 'SpeechResult')?.trim();
            if (!userSpeech) {
                const twiml = new VoiceResponse();
                twiml.redirect({ method: 'GET' }, '/twilio-webhook');
                return sendTwiml(res, twiml);
            }

            const personality = personalityCache.getPersonality(param(req, 'Called'));
            const call = new Call(database, param(req, 'CallSid'));
            await call.getOrCreate();
            await call.addUserMessage(userSpeech);

            const twiml = new VoiceResponse();
            twiml.enqueue({ waitUrl: '/wait' }, 'holdQueue');

            const task = processCall(call, baseUrl(req), personality)
                .catch(error => logger.error('processCall failed', error))
                .finally(() => pending.delete(task));
            pending.add(task);

            sendTwiml(res, twiml);
        } catch (error) {
            next(error);
        }
    });

    // Hold music while OpenAI thinks. Twilio requests the waitUrl with POST.
    app.post('/wait', twilioOnly, (req, res) => {
        const twiml = new VoiceResponse();
        if (config.twilio.waitUrl) twiml.play({ loop: 0 }, config.twilio.waitUrl);
        else twiml.pause({ length: 30 });
        sendTwiml(res, twiml);
    });

    // ConversationRelay flow: point a number's voice webhook here (GET or POST)
    // instead of /twilio-webhook. Twilio then handles speech both ways and
    // talks to us over the WebSocket in relay.js.
    app.all('/relay-webhook', twilioOnly, (req, res) => {
        const called = param(req, 'Called') ?? param(req, 'To');
        const personality = personalityCache.getPersonality(called);
        const { relay } = config;
        const twiml = new VoiceResponse();
        const conversationRelay = twiml.connect({ action: '/relay-ended' }).conversationRelay({
            url: `${baseUrl(req).replace(/^http/, 'ws')}${RELAY_PATH}`,
            welcomeGreeting: personality.response_initial,
            language: relay.language,
            ttsProvider: relay.ttsProvider,
            ...(relay.voice && { voice: relay.voice }),
            ...(relay.transcriptionProvider && { transcriptionProvider: relay.transcriptionProvider }),
            ...(relay.interruptSensitivity && { interruptSensitivity: relay.interruptSensitivity }),
            interruptible: 'any',
        });
        if (called) conversationRelay.parameter({ name: 'called', value: called });
        sendTwiml(res, twiml);
    });

    // Twilio calls this when the relay session ends. If it failed (say, the
    // WebSocket dropped), apologise rather than leave the caller in silence.
    app.post('/relay-ended', twilioOnly, (req, res) => {
        const twiml = new VoiceResponse();
        const status = param(req, 'SessionStatus');
        if (status === 'failed') {
            logger.error(`Relay session failed: ${param(req, 'ErrorCode')} ${param(req, 'ErrorMessage')}`);
            twimlBuilder.say(twiml, 'Sorry, something went wrong. Please call back.');
        }
        twiml.hangup();
        sendTwiml(res, twiml);
    });

    // Callback for Twilio usage triggers (Console: Usage > Triggers). Phones
    // the owner and reads out what was crossed. Twilio retries callbacks, so
    // each IdempotencyToken is only acted on once.
    const alertsSent = new Set();
    app.post('/usage-alert', twilioOnly, async (req, res) => {
        const { phoneNumber, callerId } = config.alert;
        const token = param(req, 'IdempotencyToken') ?? param(req, 'UsageTriggerSid');
        const value = Number(param(req, 'CurrentValue'));
        const limit = Number(param(req, 'TriggerValue'));
        const money = param(req, 'TriggerBy') === 'price';
        const amount = n => (money ? `${n.toFixed(2)} dollars` : String(n));
        const period = { daily: 'today', monthly: 'this month', yearly: 'this year' }[param(req, 'Recurring')] ?? 'so far';
        const message = `This is your voice chat G P T app. Twilio usage alert: ${param(req, 'UsageCategory') === 'totalprice' ? 'spending' : param(req, 'UsageCategory')} `
            + `has reached ${amount(value)} ${period}, over your limit of ${amount(limit)}. Please check your Twilio account.`;
        logger.warn(`Usage alert: ${message}`);

        if (!phoneNumber || !callerId) {
            logger.error('Usage alert received, but ALERT_PHONE_NUMBER or ALERT_CALLER_ID is not set');
            return res.status(500).type('text/plain').send('Alert phone number not configured');
        }
        if (alertsSent.has(token)) return res.sendStatus(204);
        try {
            const twiml = new VoiceResponse();
            twimlBuilder.say(twiml, message);
            twimlBuilder.say(twiml, message);
            await twilioClient.calls.create({ to: phoneNumber, from: callerId, twiml: twiml.toString() });
            alertsSent.add(token);
            res.sendStatus(204);
        } catch (error) {
            logger.error('Could not place the usage alert call', error);
            res.status(502).type('text/plain').send('Could not place the alert call');
        }
    });

    // An unexpected failure still gives the caller something to hear rather
    // than Twilio's "application error" message.
    app.use((error, req, res, next) => {
        logger.error(`Error handling ${req.method} ${req.path}`, error);
        const twiml = new VoiceResponse();
        twimlBuilder.say(twiml, 'Sorry, something went wrong. Please try again.');
        twiml.redirect({ method: 'GET' }, '/twilio-webhook');
        res.status(200);
        sendTwiml(res, twiml);
    });

    // While the caller is on hold: get the reply, then take the call out of the
    // queue by pointing it at TwiML that speaks the reply.
    async function processCall(call, absoluteUrl, personality) {
        let text;
        try {
            text = stringAnalyzer.toSpeech(await openAIUtility.chatGPTGenerate(call.userMessages, personality));
            await call.addAssistantMessage(text);
        } catch (error) {
            logger.error('OpenAI request failed', error);
            text = 'Sorry, there was an error while processing your request.';
        }

        const twilioCall = twilioClient.calls(call.callSid);
        const { status } = await twilioCall.fetch();
        if (ENDED_STATUSES.has(status)) {
            logger.log(`Call ${call.callSid} ended (${status}) before the reply was ready`);
            return;
        }
        await twilioCall.update({ twiml: sayAndGather(text, absoluteUrl).toString() });
    }

    // Speak the reply inside a Gather, so the caller can press a key to skip
    // ahead or start talking once it ends.
    function sayAndGather(text, absoluteUrl) {
        const twiml = new VoiceResponse();
        const question = stringAnalyzer.getFinalQuestion(text);
        const gather = twiml.gather({
            input: 'dtmf speech',
            speechTimeout: config.twilio.speechTimeout,
            method: 'GET',
            action: `${absoluteUrl}/twilio-webhook${question ? `?question=${encodeURIComponent(question)}` : ''}`,
            actionOnEmptyResult: true,
        });
        for (const fragment of stringAnalyzer.splitStringIntoFragments(text, config.twilio.maxSayLength)) {
            twimlBuilder.say(gather, fragment);
        }
        return twiml;
    }

    return app;
}
