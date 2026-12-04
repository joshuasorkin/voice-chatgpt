import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import Call from '../Call.js';
import { loadConfig } from '../config.js';
import OpenAIUtility, { VOICE_LENGTH_PROMPT, VOICE_SYSTEM_PROMPT } from '../OpenAIUtility.js';
import PersonalityCache from '../PersonalityCache.js';
import StringAnalyzer from '../StringAnalyzer.js';
import { FakeDatabase, testPersonality } from './helpers.js';

const sa = new StringAnalyzer();

describe('StringAnalyzer.splitStringIntoFragments', () => {
    it('keeps short text whole', () => {
        assert.deepEqual(sa.splitStringIntoFragments('Hello there.', 2000), ['Hello there.']);
    });

    it('accepts the limit as a string, as it comes from the environment', () => {
        assert.deepEqual(sa.splitStringIntoFragments('aaa bbb ccc', '7'), ['aaa bbb', 'ccc']);
    });

    it('breaks at sentence ends, then spaces, never mid-word when avoidable', () => {
        const text = 'One two three. Four five six seven. Eight.';
        const fragments = sa.splitStringIntoFragments(text, 20);
        assert.deepEqual(fragments, ['One two three.', 'Four five six seven.', 'Eight.']);
        for (const f of fragments) assert.ok(f.length <= 20);
    });

    it('hard-cuts a single word longer than the limit', () => {
        assert.deepEqual(sa.splitStringIntoFragments('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
    });

    it('returns nothing for empty text', () => {
        assert.deepEqual(sa.splitStringIntoFragments('', 10), []);
    });
});

describe('StringAnalyzer.getFinalQuestion', () => {
    it('finds a closing question', () => {
        assert.equal(sa.getFinalQuestion('Paris is lovely. Have you been?'), 'Have you been?');
    });
    it('returns null when the text does not end with a question', () => {
        assert.equal(sa.getFinalQuestion('Is it? It is.'), null);
    });
    it('keeps only what follows a colon', () => {
        assert.equal(sa.getFinalQuestion("That's all. My question: what's next?"), "what's next?");
    });
    it('does not crash on a non-string (the live crash: str.match is not a function)', () => {
        assert.equal(sa.getFinalQuestion(new Error('boom')), null);
    });
});

describe('StringAnalyzer.toSpeech', () => {
    it('removes markdown the voice would read aloud', () => {
        const md = '# Title\n**Bold** and *italic* and `code`.\n- item one\n- item two\nSee [docs](https://x.y).';
        assert.equal(sa.toSpeech(md), 'Title Bold and italic and code. item one item two See docs.');
    });
    it('leaves plain speech alone', () => {
        assert.equal(sa.toSpeech("It's 5 o'clock, isn't it?"), "It's 5 o'clock, isn't it?");
    });
});

describe('PersonalityCache', () => {
    const database = new FakeDatabase({
        personality: [testPersonality],
        phone_personality: [{ phone: '+1', name: 'tester' }, { phone: '+2', name: 'deleted' }],
    });

    it('maps a number to its personality', async () => {
        const cache = new PersonalityCache();
        await cache.load(database);
        assert.equal(cache.getPersonality('+1').name, 'tester');
    });

    it('falls back for unknown numbers and dangling mappings', async () => {
        const cache = new PersonalityCache();
        await cache.load(database);
        assert.equal(cache.getPersonality('+3').name, 'standard');
        assert.equal(cache.getPersonality('+2').name, 'standard');
        assert.equal(cache.getPersonality(undefined).name, 'standard');
    });
});

describe('Call', () => {
    it('creates the call once and appends messages in order', async () => {
        const database = new FakeDatabase();
        const call = new Call(database, 'CA1');
        await call.getOrCreate();
        await call.addUserMessage('hi');
        await call.addAssistantMessage('hello');

        const again = new Call(database, 'CA1');
        await again.getOrCreate();
        assert.deepEqual(again.userMessages, [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hello' },
        ]);
        assert.equal(database.collections.calls.length, 1);
    });
});

describe('OpenAIUtility', () => {
    function fakeClient(response) {
        const calls = [];
        return {
            calls,
            chat: { completions: { create: async request => { calls.push(request); return typeof response === 'function' ? response() : response; } } },
        };
    }
    const ok = { choices: [{ message: { content: '  Hi there!  ' }, finish_reason: 'stop' }] };

    it('sends voice rules, personality, the length limit, then conversation, to the configured model', async () => {
        const client = fakeClient(ok);
        const util = new OpenAIUtility({ model: 'some-model' }, client);
        const reply = await util.chatGPTGenerate([{ role: 'user', content: 'hey', _id: 'x' }], testPersonality);
        assert.equal(reply, 'Hi there!');
        const [request] = client.calls;
        assert.equal(request.model, 'some-model');
        assert.deepEqual(request.messages, [
            { role: 'system', content: VOICE_SYSTEM_PROMPT },
            { role: 'system', content: 'Be a test.' },
            { role: 'system', content: VOICE_LENGTH_PROMPT },
            { role: 'user', content: 'hey' },
        ]);
        assert.equal('reasoning_effort' in request, false);
    });

    it('passes reasoning effort and token limit only when configured', async () => {
        const client = fakeClient(ok);
        await new OpenAIUtility({ model: 'm', reasoningEffort: 'low', maxCompletionTokens: 500 }, client)
            .chatGPTGenerate([], testPersonality);
        assert.equal(client.calls[0].reasoning_effort, 'low');
        assert.equal(client.calls[0].max_completion_tokens, 500);
    });

    it('throws API errors instead of returning them as the reply', async () => {
        const client = fakeClient(() => { throw new Error('model_not_found'); });
        await assert.rejects(new OpenAIUtility({ model: 'm' }, client).chatGPTGenerate([], testPersonality), /model_not_found/);
    });

    it('throws when the model returns no text', async () => {
        const client = fakeClient({ choices: [{ message: { content: '' }, finish_reason: 'length' }] });
        await assert.rejects(new OpenAIUtility({ model: 'm' }, client).chatGPTGenerate([], testPersonality), /finish_reason: length/);
    });
});

describe('loadConfig', () => {
    it('has working defaults', () => {
        const config = loadConfig({});
        assert.equal(config.port, 3000);
        assert.equal(config.openai.model, 'gpt-5-mini');
        assert.equal(config.twilio.validateSignature, false);
        assert.equal(config.publicBaseUrl, null);
    });

    it('turns signature validation on with an auth token unless disabled', () => {
        assert.equal(loadConfig({ TWILIO_AUTH_TOKEN: 't' }).twilio.validateSignature, true);
        assert.equal(loadConfig({ TWILIO_AUTH_TOKEN: 't', TWILIO_VALIDATE_SIGNATURE: 'false' }).twilio.validateSignature, false);
    });

    it('trims a trailing slash from PUBLIC_BASE_URL', () => {
        assert.equal(loadConfig({ PUBLIC_BASE_URL: 'https://a.b/' }).publicBaseUrl, 'https://a.b');
    });
});
