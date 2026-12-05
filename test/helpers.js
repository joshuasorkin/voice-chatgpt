// In-memory stand-ins for MongoDB, OpenAI and the Twilio REST client, plus a
// helper that runs the app on a random port and signs requests the way Twilio does.

import http from 'node:http';
import twilio from 'twilio';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { attachRelay } from '../relay.js';
import { loadConfig } from '../config.js';
import PersonalityCache from '../PersonalityCache.js';

export const AUTH_TOKEN = 'test-auth-token';
export const TWILIO_NUMBER = '+15550001111';

export class FakeDatabase {
    constructor(collections = {}) {
        this.collections = structuredClone(collections);
    }
    #collection(name) {
        return (this.collections[name] ??= []);
    }
    #matches(document, query) {
        return Object.entries(query).every(([key, value]) => document[key] === value);
    }
    async getDocument(name, query) {
        const document = this.#collection(name).find(d => this.#matches(d, query));
        return document ? structuredClone(document) : null;
    }
    async getOrCreateDocument(name, query, data) {
        const existing = await this.getDocument(name, query);
        if (existing) return existing;
        this.#collection(name).push(structuredClone(data));
        return structuredClone(data);
    }
    async createDocument(name, data) {
        this.#collection(name).push(structuredClone(data));
    }
    async pushToDocumentArray(name, keyDocument, valueDocument, keyUpdate, valueUpdate) {
        const document = this.#collection(name).find(d => d[keyDocument] === valueDocument);
        if (!document) return { matchedCount: 0, modifiedCount: 0 };
        (document[keyUpdate] ??= []).push(structuredClone(valueUpdate));
        return { matchedCount: 1, modifiedCount: 1 };
    }
    async popFromDocumentArray(name, keyDocument, valueDocument, keyUpdate) {
        const document = this.#collection(name).find(d => d[keyDocument] === valueDocument);
        document?.[keyUpdate]?.pop();
        return { matchedCount: document ? 1 : 0, modifiedCount: document ? 1 : 0 };
    }
    async getCollectionAsDictionary(name, key) {
        return Object.fromEntries(this.#collection(name).map(d => [d[key], structuredClone(d)]));
    }
}

// Stands in for OpenAIUtility. `reply` is a string, an Error to throw, or a
// function of (userMessages, personality).
export class FakeOpenAI {
    constructor(reply = 'Sure thing. What else would you like to know?') {
        this.reply = reply;
        this.requests = [];
    }
    async chatGPTGenerate(userMessages, personality) {
        this.requests.push({ userMessages: structuredClone(userMessages), personality });
        if (this.reply instanceof Error) throw this.reply;
        return typeof this.reply === 'function' ? this.reply(userMessages, personality) : this.reply;
    }

    // Streams the reply word by word. With `hold` set, stops after the first
    // word and waits until aborted, like a long reply being cut off.
    async *streamReply(userMessages, personality, { signal } = {}) {
        this.requests.push({ userMessages: structuredClone(userMessages), personality });
        if (this.reply instanceof Error) throw this.reply;
        const text = typeof this.reply === 'function' ? this.reply(userMessages, personality) : this.reply;
        const words = text.match(/\S+\s*/g) ?? [];
        for (const [index, word] of words.entries()) {
            if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
            yield word;
            if (this.hold && index === 0) {
                // Like the real SDK: an aborted stream just ends, no error.
                await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                return;
            }
        }
    }
}

export class FakeTwilioClient {
    constructor(status = 'in-progress') {
        this.status = status;
        this.updates = [];
        this.created = [];
        this.failCreate = null;
        // Like the real client: calls(sid) for one call, calls.create() for a new one.
        this.calls = Object.assign(sid => ({
            fetch: async () => ({ sid, status: this.status }),
            update: async params => { this.updates.push({ sid, ...params }); return { sid }; },
        }), {
            create: async params => {
                if (this.failCreate) throw this.failCreate;
                this.created.push(params);
                return { sid: `CA-new-${this.created.length}` };
            },
        });
    }
}

export const testPersonality = {
    name: 'tester',
    response_initial: 'Hello, test caller!',
    response_default: 'Anything else?',
    messages: [{ role: 'system', content: 'Be a test.' }],
};

export async function startApp({
    env = {},
    openAIUtility = new FakeOpenAI(),
    twilioClient = new FakeTwilioClient(),
    database = new FakeDatabase(),
} = {}) {
    const config = loadConfig({
        TWILIO_AUTH_TOKEN: AUTH_TOKEN,
        TWILIO_SAY_VOICE: 'Polly.Russell',
        TWILIO_SAY_PROSODY_RATE: '90%',
        WAIT_URL: 'https://example.com/hold.mp3',
        ...env,
    });
    const personalityCache = new PersonalityCache();
    await personalityCache.load(new FakeDatabase({
        personality: [testPersonality],
        phone_personality: [{ phone: TWILIO_NUMBER, name: 'tester' }],
    }));

    const logger = { log() {}, warn() {}, error() {} };
    const app = createApp({ config, database, personalityCache, openAIUtility, twilioClient, logger });
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    attachRelay(server, { config, database, personalityCache, openAIUtility, logger });
    const origin = `http://127.0.0.1:${server.address().port}`;

    // Sends a request as Twilio would, signed for the public https URL that
    // Fly's proxy forwards to us.
    async function twilioRequest(path, params = {}, { method = 'GET', sign = true, headers = {} } = {}) {
        const query = new URLSearchParams(method === 'GET' ? params : {}).toString();
        const fullPath = query ? `${path}${path.includes('?') ? '&' : '?'}${query}` : path;
        const publicUrl = `https://voice.example.com${fullPath}`;
        const body = method === 'POST' ? new URLSearchParams(params).toString() : undefined;
        const signature = twilio.getExpectedTwilioSignature(AUTH_TOKEN, publicUrl, method === 'POST' ? params : {});
        // node:http rather than fetch, which would overwrite the Host header.
        return new Promise((resolve, reject) => {
            const request = http.request(`${origin}${fullPath}`, {
                method,
                headers: {
                    host: 'voice.example.com',
                    'x-forwarded-proto': 'https',
                    ...(body && { 'content-type': 'application/x-www-form-urlencoded' }),
                    ...(sign && { 'x-twilio-signature': signature }),
                    ...headers,
                },
            }, response => {
                let text = '';
                response.setEncoding('utf8');
                response.on('data', chunk => { text += chunk; });
                response.on('end', () => resolve({ status: response.statusCode, text, type: response.headers['content-type'] }));
            });
            request.on('error', reject);
            request.end(body);
        });
    }

    // Opens the relay WebSocket as Twilio would. Resolves once connected, with
    // `next()` to await the next message from the app; rejects if refused.
    function relaySocket({ sign = true, path = '/relay' } = {}) {
        const signature = twilio.getExpectedTwilioSignature(AUTH_TOKEN, `wss://voice.example.com${path}`, {});
        const ws = new WebSocket(`${origin.replace('http', 'ws')}${path}`, {
            headers: { host: 'voice.example.com', ...(sign && { 'x-twilio-signature': signature }) },
        });
        const inbox = [];
        const waiting = [];
        ws.on('message', data => {
            const message = JSON.parse(data.toString());
            const waiter = waiting.shift();
            if (waiter) waiter(message); else inbox.push(message);
        });
        ws.sendJson = message => ws.send(JSON.stringify(message));
        ws.next = () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise(resolve => waiting.push(resolve));
        return new Promise((resolve, reject) => {
            ws.on('open', () => resolve(ws));
            ws.on('unexpected-response', (req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
            ws.on('error', reject);
        });
    }

    return {
        app, origin, relaySocket, database, openAIUtility, twilioClient, twilioRequest,
        settle: () => Promise.all([...app.locals.pending]),
        close: () => new Promise(resolve => server.close(resolve)),
    };
}
