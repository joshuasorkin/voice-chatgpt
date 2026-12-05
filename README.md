# Voice-ChatGPT

Call a phone number and have a spoken conversation with an OpenAI model. Voice-ChatGPT is a Node.js app on Twilio Programmable Voice: it answers calls, sends what the caller says to OpenAI with the rest of the conversation, and speaks the reply.

Each phone number can have its own personality: its own greeting and instructions for the model. One deployment can host several characters on different numbers.

## Two ways to handle a call

Each number uses one of two call flows, depending on which URL its voice webhook points at.

### ConversationRelay (recommended)

Webhook: `<PUBLIC_BASE_URL>/relay-webhook` (GET or POST)

Twilio [ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay) handles the audio: it transcribes the caller and speaks the replies with a natural voice (ElevenLabs by default). The app talks to it over a WebSocket at `/relay` ([relay.js](relay.js)):

1. The caller hears the personality's greeting.
2. When they stop talking, Twilio sends their words to the app.
3. The app streams the model's reply to Twilio as it's generated, so the voice starts about 1.5 seconds after the caller stops.
4. The caller can interrupt at any point. The voice stops, and the conversation history keeps only the part of the reply the caller heard.

Before ConversationRelay works, accept the *Predictive and Generative AI/ML Features Addendum* in the Twilio console (Voice > Settings > General). ConversationRelay costs extra per minute; see [Twilio's pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing).

### Gather and hold (original)

Webhook: `<PUBLIC_BASE_URL>/twilio-webhook` (GET)

Uses only basic Twilio features (`<Gather>` speech recognition and `<Say>`), with no extra per-minute cost, but each turn is slower:

1. The caller hears the greeting and speaks. A pause of `TWILIO_SPEECH_TIMEOUT_SECONDS` ends their turn.
2. Hold music (`WAIT_URL`) plays while the model writes its reply.
3. The reply is read aloud by an Amazon Polly voice. Pressing any key skips to the end.
4. If the caller says nothing, the app repeats the question the reply ended with.

## Personalities

Personalities are stored in MongoDB and loaded when the server starts. Restart the app after you change one.

- `personality`: `{ name, response_initial, response_default, messages: [{ role: "system", content }] }`
  - `response_initial`: the greeting at the start of a call.
  - `response_default`: what the original flow asks when the caller says nothing.
  - `messages`: instructions for the model.
- `phone_personality`: `{ phone: "+15551234567", name }` assigns a personality to a Twilio number.

A number without one gets the built-in personality in [personality_standard.js](personality_standard.js).

Whatever the personality says, the app adds two rules of its own ([OpenAIUtility.js](OpenAIUtility.js)):
- **Before the personality's instructions:** write plain speech, with no markdown, lists or links.
- **After them, so it takes priority:** keep each reply to one short paragraph (about 60 words), unless the caller asks for something longer.

Each call's conversation is stored in the `calls` collection.

## Configuration

Settings come from environment variables, all read in [config.js](config.js). For local runs, put them in a `.env` file (see [.env.example](.env.example)).

**Required**

| Variable | Purpose |
| --- | --- |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Twilio credentials |
| `OPENAI_API_KEY` | OpenAI key |
| `MONGO_URI`, `MONGO_DATABASE_NAME` | Where conversations and personalities are stored |

**Model and server**

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENAI_MODEL` | `gpt-5-mini` | Model to talk to |
| `OPENAI_REASONING_EFFORT` | model default | Use `minimal` for calls: with `low`, `gpt-5-mini` takes about 5 s to start replying, against about 1 s |
| `OPENAI_MAX_TOKENS` | none | Hard cap on reply length |
| `PUBLIC_BASE_URL` | from the request | Public URL Twilio uses, e.g. `https://voice-chatgpt.fly.dev` |
| `TWILIO_VALIDATE_SIGNATURE` | `true` when an auth token is set | Reject requests that aren't signed by Twilio |
| `PORT` | `3000` | Port to listen on |

**ConversationRelay flow**

| Variable | Default | Purpose |
| --- | --- | --- |
| `RELAY_TTS_PROVIDER` | `ElevenLabs` | Voice provider: `ElevenLabs`, `Google` or `Amazon` |
| `RELAY_VOICE` | Twilio's default | Voice ID: an ElevenLabs ID such as `tyepWYJJwJM9TTFIg5U7`, or a Google voice such as `en-AU-Chirp3-HD-Aoede` |
| `RELAY_LANGUAGE` | `en-US` | Language for both listening and speaking |
| `RELAY_TRANSCRIPTION_PROVIDER` | Twilio's default | `Deepgram` or `Google` |
| `RELAY_INTERRUPT_SENSITIVITY` | `high` | How readily the caller's speech interrupts the voice: `high`, `medium` or `low` |

**Gather and hold flow**

| Variable | Default | Purpose |
| --- | --- | --- |
| `TWILIO_SAY_VOICE` | `Polly.Joanna` | Voice for replies |
| `TWILIO_SAY_VOICE_READING` | same as `TWILIO_SAY_VOICE` | Voice for greetings and repeated questions |
| `TWILIO_SAY_PROSODY_RATE` | `100%` | Speaking rate |
| `TWILIO_SPEECH_TIMEOUT_SECONDS` | `auto` | Pause that ends the caller's turn |
| `TWILIO_TIMEOUT_SECONDS` | `10` | Silence before the question is repeated |
| `TWILIO_MAX_RESPONSE_LENGTH` | `2000` | Longest single `<Say>`; longer replies are split at sentence ends |
| `WAIT_URL` | silence | Hold music URL |

**Spending alerts**

| Variable | Default | Purpose |
| --- | --- | --- |
| `ALERT_PHONE_NUMBER` | none | Number to phone when a Twilio usage trigger fires, in E.164 form (`+1...`) |
| `ALERT_CALLER_ID` | none | One of your Twilio numbers, to place that call from |

Keep both as secrets rather than in `fly.toml`. Then create a usage trigger (Twilio Console > Monitor > Usage triggers, or the API) with its callback set to `POST https://voice-chatgpt.fly.dev/usage-alert`. For example, a daily trigger on `totalprice` at `20` phones you when a day's spending reaches $20. Twilio records usage hours after the fact, so expect the call some hours after the spending.

## Run locally

Requires Node.js 22 or later.

```sh
npm install
cp .env.example .env   # then fill it in
npm run smoke:openai   # one real request, to check the key, the model and the response time
npm start
```

To take real calls, make port 3000 public (for example with `ngrok http 3000`), set `PUBLIC_BASE_URL` to that address, and point a Twilio number's voice webhook at `/relay-webhook` or `/twilio-webhook` on it.

## Tests

```sh
npm test
```

The tests run complete calls through both flows against in-memory stand-ins for Twilio, OpenAI and MongoDB, so they need no credentials and cost nothing. They also check that unsigned requests and WebSocket connections are refused.

To also test against a real MongoDB, point `MONGO_TEST_URI` at a throwaway database. The tests drop their collections when they finish.

```sh
MONGO_TEST_URI="mongodb+srv://..." npm test
```

## Deploy to Fly.io

The app runs on Fly.io as `voice-chatgpt`. [fly.toml](fly.toml) holds the non-secret settings, including the model and the ConversationRelay voice, and the [Dockerfile](Dockerfile) builds the image. Secrets are stored in Fly, never in the image: [.dockerignore](.dockerignore) keeps `.env` out.

```sh
fly secrets set TWILIO_ACCOUNT_SID=... TWILIO_AUTH_TOKEN=... OPENAI_API_KEY=... \
  MONGO_URI=... MONGO_DATABASE_NAME=... WAIT_URL=... --stage
fly deploy
fly logs
```

Then point each Twilio number's voice webhook at `https://voice-chatgpt.fly.dev/relay-webhook` or `https://voice-chatgpt.fly.dev/twilio-webhook`.

## Files

| File | What it does |
| --- | --- |
| [index.js](index.js) | Starts the server: loads settings, connects to MongoDB, loads personalities |
| [app.js](app.js) | Web endpoints for both flows, the spending-alert callback, and the Twilio signature check |
| [relay.js](relay.js) | ConversationRelay WebSocket: streams replies, handles interruptions |
| [OpenAIUtility.js](OpenAIUtility.js) | Builds the model request (voice rules, personality, conversation) and calls OpenAI |
| [Call.js](Call.js), [Database.js](Database.js) | Conversation storage in MongoDB |
| [PersonalityCache.js](PersonalityCache.js) | Finds the personality for the number that was called |
| [StringAnalyzer.js](StringAnalyzer.js), [twimlBuilder.js](twimlBuilder.js) | Helpers for the original flow: splitting replies, finding the closing question, removing markdown, building `<Say>` |
| [scripts/](scripts/) | `smoke-openai.js` checks the OpenAI setup; `migrate-secrets.sh` was a one-time move of old settings into Fly secrets |
| [Report.js](Report.js), [mongo-output.js](mongo-output.js) | Utilities: list callers, export stored calls to JSON |
