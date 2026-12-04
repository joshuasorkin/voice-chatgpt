// Sends one real question to OpenAI with the app's prompt setup, to check the
// key and model work before deploying. Reads OPENAI_API_KEY (and optionally
// OPENAI_MODEL, OPENAI_REASONING_EFFORT) from the environment or .env.
//   npm run smoke:openai
//   OPENAI_MODEL=gpt-5-nano npm run smoke:openai -- "What's a good name for a dog?"

import 'dotenv/config';
import { loadConfig } from '../config.js';
import OpenAIUtility from '../OpenAIUtility.js';
import { personality } from '../personality_standard.js';
import StringAnalyzer from '../StringAnalyzer.js';

const config = loadConfig();
if (!config.openai.apiKey) {
    console.error('OPENAI_API_KEY is not set');
    process.exit(1);
}

const question = process.argv[2] ?? 'Give me one fun fact about octopuses.';
const util = new OpenAIUtility(config.openai);
const started = Date.now();
try {
    const reply = await util.chatGPTGenerate([{ role: 'user', content: question }], personality);
    console.log(`model:   ${config.openai.model} (reasoning effort: ${config.openai.reasoningEffort ?? 'default'})`);
    console.log(`latency: ${Date.now() - started} ms`);
    console.log(`reply:   ${new StringAnalyzer().toSpeech(reply)}`);
} catch (error) {
    console.error(`FAILED with model ${config.openai.model}: ${error.message}`);
    process.exit(1);
}
