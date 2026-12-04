import OpenAI from 'openai';

// Added to every conversation, whatever the personality says: the answer is
// read aloud by a text-to-speech voice, so formatting would be spoken literally.
export const VOICE_SYSTEM_PROMPT =
    'You are talking with someone over a phone call. Your reply will be read aloud by a ' +
    'text-to-speech voice, so write plain spoken sentences: no markdown, no bullet points, ' +
    'no headings, no emoji, no URLs, and no code blocks.';

// Added after the personality's instructions, so it has the last word on
// length: long replies are tiring to listen to and can't be skimmed.
export const VOICE_LENGTH_PROMPT =
    'Keep every reply to one short paragraph: no more than about 60 words, using short, ' +
    'simple sentences, so it takes under 25 seconds to say aloud. Only give a longer ' +
    'answer when the caller explicitly asks for one, or asks for something that cannot ' +
    'be done briefly, like a story, step-by-step instructions, or a detailed explanation.';

class OpenAIUtility {
    // `client` can be injected for tests; otherwise a real OpenAI client is built.
    constructor(config, client) {
        this.config = config;
        this.openai = client ?? new OpenAI({
            apiKey: config.apiKey,
            timeout: config.timeoutMs,
            maxRetries: config.maxRetries,
        });
    }

    buildMessages(userMessages, personality) {
        return [
            { role: 'system', content: VOICE_SYSTEM_PROMPT },
            ...(personality?.messages ?? []),
            { role: 'system', content: VOICE_LENGTH_PROMPT },
            ...userMessages.map(({ role, content }) => ({ role, content })),
        ];
    }

    #request(userMessages, personality, extra = {}) {
        const request = {
            model: this.config.model,
            messages: this.buildMessages(userMessages, personality),
            ...extra,
        };
        if (this.config.reasoningEffort) request.reasoning_effort = this.config.reasoningEffort;
        if (this.config.maxCompletionTokens) request.max_completion_tokens = this.config.maxCompletionTokens;
        return request;
    }

    // Yields the reply's text as it is generated. Stops when `signal` aborts.
    async *streamReply(userMessages, personality, { signal } = {}) {
        const stream = await this.openai.chat.completions.create(
            this.#request(userMessages, personality, { stream: true }),
            { signal },
        );
        for await (const chunk of stream) {
            const token = chunk.choices?.[0]?.delta?.content;
            if (token) yield token;
        }
    }

    // Returns the assistant's reply text. Throws on any failure, so callers
    // never mistake an error object for a reply.
    async chatGPTGenerate(userMessages, personality) {
        const completion = await this.openai.chat.completions.create(this.#request(userMessages, personality));
        const content = completion.choices?.[0]?.message?.content?.trim();
        if (!content) {
            throw new Error(`OpenAI returned no text (finish_reason: ${completion.choices?.[0]?.finish_reason})`);
        }
        return content;
    }
}

export default OpenAIUtility;
