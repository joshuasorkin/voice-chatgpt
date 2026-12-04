// ConversationRelay: Twilio turns the caller's speech into text and sends it
// over a WebSocket; we stream the model's reply back as text, which Twilio
// speaks as it arrives. The caller can interrupt at any time.
//
// Twilio -> us: setup, prompt, interrupt, dtmf, error
// us -> Twilio: { type: 'text', token, last }
// Protocol: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages

import twilio from 'twilio';
import { WebSocketServer } from 'ws';

import Call from './Call.js';

export const RELAY_PATH = '/relay';
const APOLOGY = 'Sorry, I had trouble with that. Could you say it again?';

// Markdown symbols a voice would read aloud. Per token, since a reply is
// spoken before it is complete.
const cleanToken = token => token.replace(/[*#`]/g, '');

export class RelaySession {
    constructor(send, { database, personalityCache, openAIUtility, logger = console }) {
        this.send = message => send(JSON.stringify(message));
        this.deps = { database, personalityCache, openAIUtility, logger };
        this.call = null;
        this.personality = null;
        // The reply being streamed, so an interruption or a new prompt can stop it.
        this.reply = null;
        // Messages are handled one at a time, in order, so the history stays
        // consistent; the streaming of a reply runs outside this queue.
        this.queue = Promise.resolve();
    }

    handle(raw) {
        this.queue = this.queue
            .then(() => this.#dispatch(JSON.parse(raw)))
            .catch(error => this.deps.logger.error('Relay message failed', error));
        return this.queue;
    }

    // Stops the reply in progress and waits for it to wind down.
    async stop() {
        const reply = this.reply;
        if (!reply) return;
        reply.controller.abort();
        await reply.done;
    }

    async #dispatch(message) {
        switch (message.type) {
            case 'setup': {
                const called = message.customParameters?.called ?? message.to;
                this.personality = this.deps.personalityCache.getPersonality(called);
                this.call = new Call(this.deps.database, message.callSid);
                await this.call.getOrCreate();
                break;
            }
            case 'prompt': {
                const text = message.voicePrompt?.trim();
                if (!message.last || !text || !this.call) break;
                await this.stop();
                await this.call.addUserMessage(text);
                this.#startReply();
                break;
            }
            case 'interrupt':
                await this.stop();
                await this.#keepOnlyWhatWasHeard(message.utteranceUntilInterrupt ?? '');
                break;
            case 'error':
                this.deps.logger.error(`ConversationRelay error: ${message.description}`);
                break;
            default:
                break; // dtmf, info: nothing to do
        }
    }

    #startReply() {
        const controller = new AbortController();
        const reply = { controller, stored: false, spoken: '' };
        reply.done = this.#streamReply(reply).finally(() => {
            if (this.reply === reply) this.reply = null;
        });
        this.reply = reply;
        this.lastReply = reply;
    }

    async #streamReply(reply) {
        const { openAIUtility, logger } = this.deps;
        let text = '';
        try {
            const tokens = openAIUtility.streamReply(this.call.userMessages, this.personality, { signal: reply.controller.signal });
            for await (const raw of tokens) {
                const token = cleanToken(raw);
                if (!token) continue;
                text += token;
                this.send({ type: 'text', token, last: false });
            }
            // The OpenAI SDK ends an aborted stream quietly rather than throwing.
            if (reply.controller.signal.aborted) {
                reply.spoken = text;
                return;
            }
            this.send({ type: 'text', token: '', last: true });
            if (text.trim()) {
                await this.call.addAssistantMessage(text.trim());
                reply.stored = true;
            }
        } catch (error) {
            if (reply.controller.signal.aborted) {
                reply.spoken = text; // the interrupt handler records what was heard
                return;
            }
            logger.error('OpenAI stream failed', error);
            this.send({ type: 'text', token: APOLOGY, last: true });
        }
    }

    // The caller talked over the reply: the history should hold only the part
    // they heard, so the model doesn't think it said things nobody heard.
    async #keepOnlyWhatWasHeard(heard) {
        const reply = this.lastReply;
        if (!reply || reply.interrupted) return;
        reply.interrupted = true;
        const content = heard.trim() ? `${heard.trim()}...` : '';
        if (reply.stored) await this.call.removeLastMessage();
        if (content) await this.call.addAssistantMessage(content);
    }
}

// Twilio signs the WebSocket handshake like a webhook with no parameters.
// The URL it signs is the wss:// one; also accept https:// to be safe.
function isSignedByTwilio(req, config) {
    const signature = req.headers['x-twilio-signature'];
    if (!signature) return false;
    const host = config.publicBaseUrl ? new URL(config.publicBaseUrl).host : req.headers.host;
    return ['wss', 'https'].some(scheme =>
        twilio.validateRequest(config.twilio.authToken, signature, `${scheme}://${host}${req.url}`, {}));
}

// Serves ConversationRelay WebSockets at RELAY_PATH on the app's HTTP server.
export function attachRelay(server, { config, logger = console, ...deps }) {
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
        const { pathname } = new URL(req.url, 'http://localhost');
        if (pathname !== RELAY_PATH) return socket.destroy();
        if (config.twilio.validateSignature && !isSignedByTwilio(req, config)) {
            logger.warn('Rejected relay WebSocket with a bad Twilio signature');
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            return socket.destroy();
        }
        wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    });

    wss.on('connection', ws => {
        const session = new RelaySession(data => ws.send(data), { ...deps, logger });
        ws.on('message', data => session.handle(data.toString()));
        ws.on('close', () => session.stop());
        ws.on('error', error => logger.error('Relay WebSocket error', error));
    });

    return wss;
}
