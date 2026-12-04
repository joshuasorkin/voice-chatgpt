// Personalities are loaded from the database once, at startup: changes in the
// database take effect when the server restarts.
//
// Collections:
//   personality        { name, response_initial, response_default, messages: [{role, content}] }
//   phone_personality  { phone, name }   maps a Twilio number to a personality

import { personality as standardPersonality } from './personality_standard.js';

class PersonalityCache {
    constructor(fallback = standardPersonality) {
        this.fallback = fallback;
        this.personalities = {};
        this.phone_personality = {};
    }

    async load(database) {
        this.personalities = await database.getCollectionAsDictionary('personality', 'name');
        this.phone_personality = await database.getCollectionAsDictionary('phone_personality', 'phone');
    }

    // The personality for the Twilio number that was called. A number with no
    // mapping, or a mapping to a missing personality, gets the built-in one
    // instead of failing the call.
    getPersonality(phone) {
        const name = this.phone_personality[phone]?.name;
        const personality = name && this.personalities[name];
        if (!personality) {
            console.warn(`No personality configured for ${phone}; using '${this.fallback.name}'`);
            return this.fallback;
        }
        return personality;
    }
}

export default PersonalityCache;
