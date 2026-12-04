import 'dotenv/config';
import twilio from 'twilio';

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import Database from './Database.js';
import OpenAIUtility from './OpenAIUtility.js';
import PersonalityCache from './PersonalityCache.js';

const config = loadConfig();

const missing = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'OPENAI_API_KEY', 'MONGO_URI']
    .filter(name => !process.env[name]);
if (missing.length) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
}

const database = new Database();
await database.initialize(config.mongo.databaseName, config.mongo.uri);

const personalityCache = new PersonalityCache();
await personalityCache.load(database);

const app = createApp({
    config,
    database,
    personalityCache,
    openAIUtility: new OpenAIUtility(config.openai),
    twilioClient: twilio(config.twilio.accountSid, config.twilio.authToken),
});

const server = app.listen(config.port, () => {
    console.log(`Server is running on port ${config.port} (model: ${config.openai.model})`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        console.log(`${signal} received, shutting down`);
        server.close(async () => {
            await database.close();
            process.exit(0);
        });
    });
}
