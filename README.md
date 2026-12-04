# Voice-ChatGPT

Call a phone number and talk with an OpenAI model. Voice-ChatGPT is an IVR (interactive voice response) app built on Node.js and Twilio Programmable Voice: Twilio turns your speech into text, the app sends it to OpenAI, and Twilio reads the reply back to you.

## How a call works

1. You call the Twilio number and hear a greeting.
2. You speak. When you pause for `TWILIO_SPEECH_TIMEOUT_SECONDS`, your words are sent to the model along with the rest of the conversation.
3. You hear hold music (`WAIT_URL`) while the model answers.
4. The model's reply is read aloud. Press any key to skip to the end of it.
5. If you stay silent, the app repeats the question the reply ended on.
6. Repeat from step 2 until you hang up. Each call is one conversation.

### Fast, natural voice: ConversationRelay

Point a number's voice webhook at `<PUBLIC_BASE_URL>/relay-webhook` (GET or POST) instead of `/twilio-webhook` to use [ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay). Twilio then transcribes the caller and speaks with an ElevenLabs voice. The app streams the model's reply to Twilio over a WebSocket (`/relay`, see [relay.js](relay.js)) as the reply is written, so it starts talking about a second after you stop. There's no hold music, and you can interrupt it mid-sentence; the conversation history keeps only the part of the reply you actually heard.

ConversationRelay costs extra per minute (see Twilio's pricing). Before it works, accept the *Predictive and Generative AI/ML Features Addendum* in the Twilio console (Voice > Settings > Privacy & Security).

Each Twilio number can have its own personality (greeting and system prompt), stored in MongoDB:

- `personality`: `{ name, response_initial, response_default, messages: [{ role: "system", content }] }`
- `phone_personality`: `{ phone: "+15551234567", name }`

A number with no personality gets the built-in one in [personality_standard.js](personality_standard.js).

## Configuration

Settings come from environment variables, all read in [config.js](config.js).

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | yes | | Twilio credentials |
| `OPENAI_API_KEY` | yes | | OpenAI key |
| `MONGO_URI`, `MONGO_DATABASE_NAME` | yes | | Conversation and personality storage |
| `OPENAI_MODEL` | | `gpt-5-mini` | Model to talk to |
| `OPENAI_REASONING_EFFORT` | | model default | For reasoning models. Use `minimal` for calls: with `low`, `gpt-5-mini` takes about 5 s to start replying, against about 1 s |
| `PUBLIC_BASE_URL` | | from request | Public URL Twilio calls, e.g. `https://voice-chatgpt.fly.dev` |
| `TWILIO_VALIDATE_SIGNATURE` | | `true` with an auth token | Reject requests not signed by Twilio |
| `TWILIO_SAY_VOICE`, `TWILIO_SAY_VOICE_READING` | | `Polly.Joanna` | Voices for replies and for greetings |
| `TWILIO_SAY_PROSODY_RATE` | | `100%` | Speaking rate |
| `TWILIO_SPEECH_TIMEOUT_SECONDS` | | `auto` | Silence that ends your turn |
| `TWILIO_TIMEOUT_SECONDS` | | `10` | Silence before the question is repeated |
| `TWILIO_MAX_RESPONSE_LENGTH` | | `2000` | Longest single `<Say>`; longer replies are split |
| `WAIT_URL` | | silence | Hold music URL |
| `RELAY_TTS_PROVIDER` | | `ElevenLabs` | ConversationRelay voice provider: `ElevenLabs`, `Google` or `Amazon` |
| `RELAY_VOICE` | | Twilio's default | Voice ID, e.g. `en-US-Chirp3-HD-Aoede` (Google) or an ElevenLabs ID |
| `RELAY_LANGUAGE` | | `en-US` | Language for speech in both directions |
| `RELAY_TRANSCRIPTION_PROVIDER` | | Twilio's default | `Deepgram` or `Google` |
| `RELAY_INTERRUPT_SENSITIVITY` | | `high` | How readily speech interrupts the voice: `high`, `medium`, `low` |

## Run locally

Requires Node.js 22 or later.

```sh
npm install
cp .env.example .env   # then fill it in
npm run smoke:openai   # checks the key and model with one real request
npm start
```

To take calls locally, expose port 3000 (for example with `ngrok http 3000`), set `PUBLIC_BASE_URL` to that URL, and point your Twilio number's voice webhook at `<PUBLIC_BASE_URL>/twilio-webhook` with method **GET**.

## Tests

```sh
npm test
```

The tests run the whole call flow against in-memory fakes of Twilio, OpenAI and MongoDB, so they need no credentials. To also test against a real MongoDB, point `MONGO_TEST_URI` at a throwaway database (its test collections are dropped):

```sh
MONGO_TEST_URI="mongodb+srv://..." npm test
```

## Deploy to Fly.io

The app runs on Fly.io as `voice-chatgpt`; [fly.toml](fly.toml) and the [Dockerfile](Dockerfile) are all it needs. Secrets live in Fly, never in the image (`.env` is excluded by [.dockerignore](.dockerignore)):

```sh
fly secrets set TWILIO_ACCOUNT_SID=... TWILIO_AUTH_TOKEN=... OPENAI_API_KEY=... \
  MONGO_URI=... MONGO_DATABASE_NAME=... WAIT_URL=... --stage
fly deploy
fly logs
```

Then set the Twilio number's voice webhook to `https://voice-chatgpt.fly.dev/twilio-webhook` (GET).
