// Runs Call and PersonalityCache against a real MongoDB. Skipped unless
// MONGO_TEST_URI is set; use a throwaway database, as its collections are dropped.
//   MONGO_TEST_URI="mongodb+srv://..." npm test

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Call from '../Call.js';
import Database from '../Database.js';
import PersonalityCache from '../PersonalityCache.js';

const uri = process.env.MONGO_TEST_URI;

describe('MongoDB integration', { skip: !uri && 'set MONGO_TEST_URI to run' }, () => {
    const database = new Database();
    const collections = ['test_calls', 'personality', 'phone_personality'];

    before(async () => {
        await database.initialize(process.env.MONGO_TEST_DATABASE_NAME || 'voice_chatgpt_test', uri);
        for (const name of collections) await database.resetCollection(name);
    });
    after(async () => {
        for (const name of collections) await database.resetCollection(name);
        await database.close();
    });

    it('stores a conversation and reads it back', async () => {
        const call = new Call(database, 'CA-int', 'test_calls');
        await call.getOrCreate();
        await call.addUserMessage('hello');
        await call.addAssistantMessage('hi there');
        const again = new Call(database, 'CA-int', 'test_calls');
        await again.getOrCreate();
        assert.deepEqual(again.userMessages, [
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'hi there' },
        ]);
    });

    it('creates one document when two requests race', async () => {
        await Promise.all([1, 2, 3].map(() => new Call(database, 'CA-race', 'test_calls').getOrCreate()));
        const count = await database.database.collection('test_calls').countDocuments({ callSid: 'CA-race' });
        assert.equal(count, 1);
    });

    it('loads personalities by phone number', async () => {
        await database.createDocument('personality', { name: 'pirate', response_initial: 'Ahoy', response_default: 'Arr?', messages: [] });
        await database.createDocument('phone_personality', { phone: '+1555', name: 'pirate' });
        const cache = new PersonalityCache();
        await cache.load(database);
        assert.equal(cache.getPersonality('+1555').response_initial, 'Ahoy');
    });
});
