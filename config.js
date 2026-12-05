// Central place for every setting the app reads from the environment,
// so the rest of the code (and the tests) can take a plain object instead.

function int(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value, fallback) {
    if (value === undefined || value === '') return fallback;
    return !['false', '0', 'no', 'off'].includes(String(value).toLowerCase());
}

export function loadConfig(env = process.env) {
    return {
        port: int(env.PORT, 3000),
        // Public base URL Twilio uses to reach us, e.g. https://voice-chatgpt.fly.dev.
        // If unset it is derived from each request (trust proxy is on, so Fly's
        // X-Forwarded-Proto is honoured).
        publicBaseUrl: env.PUBLIC_BASE_URL ? env.PUBLIC_BASE_URL.replace(/\/+$/, '') : null,

        twilio: {
            accountSid: env.TWILIO_ACCOUNT_SID,
            authToken: env.TWILIO_AUTH_TOKEN,
            // Reject requests that are not signed by Twilio. On by default whenever
            // an auth token is configured.
            validateSignature: bool(env.TWILIO_VALIDATE_SIGNATURE, Boolean(env.TWILIO_AUTH_TOKEN)),
            sayVoice: env.TWILIO_SAY_VOICE || 'Polly.Joanna',
            sayVoiceReading: env.TWILIO_SAY_VOICE_READING || env.TWILIO_SAY_VOICE || 'Polly.Joanna',
            prosodyRate: env.TWILIO_SAY_PROSODY_RATE || '100%',
            speechTimeout: env.TWILIO_SPEECH_TIMEOUT_SECONDS || 'auto',
            gatherTimeout: int(env.TWILIO_TIMEOUT_SECONDS, 10),
            maxSayLength: int(env.TWILIO_MAX_RESPONSE_LENGTH, 2000),
            waitUrl: env.WAIT_URL || null,
        },

        openai: {
            apiKey: env.OPENAI_API_KEY,
            model: env.OPENAI_MODEL || 'gpt-5-mini',
            // Only sent when set; reasoning models answer much faster on a phone call
            // with a low effort.
            reasoningEffort: env.OPENAI_REASONING_EFFORT || null,
            maxCompletionTokens: int(env.OPENAI_MAX_TOKENS, null),
            timeoutMs: int(env.OPENAI_TIMEOUT_MS, 30000),
            maxRetries: int(env.OPENAI_MAX_RETRIES, 1),
        },

        // ConversationRelay (the /relay-webhook flow). Unset values use Twilio's
        // defaults: ElevenLabs voice, Deepgram transcription.
        relay: {
            ttsProvider: env.RELAY_TTS_PROVIDER || 'ElevenLabs',
            voice: env.RELAY_VOICE || null,
            language: env.RELAY_LANGUAGE || 'en-US',
            transcriptionProvider: env.RELAY_TRANSCRIPTION_PROVIDER || null,
            // How sure the caller must be speaking before the voice stops.
            interruptSensitivity: env.RELAY_INTERRUPT_SENSITIVITY || null,
        },

        // POST /usage-alert phones this number when a Twilio usage trigger
        // fires (e.g. a daily spending limit). Keep both in secrets, not here.
        alert: {
            phoneNumber: env.ALERT_PHONE_NUMBER || null,
            callerId: env.ALERT_CALLER_ID || null,
        },

        mongo: {
            uri: env.MONGO_URI,
            databaseName: env.MONGO_DATABASE_NAME,
        },
    };
}
