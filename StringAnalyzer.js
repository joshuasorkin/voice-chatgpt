class StringAnalyzer {
    // Split text into pieces of at most maxLength characters, breaking after a
    // sentence where possible, else at a space, so no word is cut in half.
    splitStringIntoFragments(inputString, maxLength) {
        const limit = Number.parseInt(maxLength, 10);
        const text = String(inputString ?? '').trim();
        if (!text) return [];
        if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return [text];

        const fragments = [];
        let rest = text;
        while (rest.length > limit) {
            const window = rest.slice(0, limit + 1);
            let cut = Math.max(
                window.lastIndexOf('. '),
                window.lastIndexOf('! '),
                window.lastIndexOf('? '),
            ) + 1;
            if (cut <= 0) cut = window.lastIndexOf(' ');
            if (cut <= 0) cut = limit;
            fragments.push(rest.slice(0, cut).trim());
            rest = rest.slice(cut).trim();
        }
        if (rest) fragments.push(rest);
        return fragments;
    }

    // The last sentence of the text if it is a question, else null. The caller
    // repeats it if the caller stays silent. Text before a colon is dropped
    // ("Here's my question: what do you think?" -> "what do you think?").
    getFinalQuestion(str) {
        if (typeof str !== 'string') return null;
        const match = str.match(/[^.!?]+[?]+\s*$/);
        if (!match) return null;
        const sentence = match[0].trim();
        const afterColon = sentence.split(':').pop().trim();
        return afterColon || sentence;
    }

    // Remove the markdown a model sometimes emits despite instructions, which a
    // text-to-speech voice would otherwise read aloud ("asterisk asterisk").
    toSpeech(text) {
        return String(text ?? '')
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/`([^`]*)`/g, '$1')
            .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
            .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
            .replace(/^\s{0,3}#{1,6}\s+/gm, '')
            .replace(/^\s*[-*+•]\s+/gm, '')
            .replace(/(\*\*|__)(.*?)\1/g, '$2')
            .replace(/(\*|_)(\S(?:.*?\S)?)\1/g, '$2')
            .replace(/\s*\n+\s*/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .trim();
    }
}

export default StringAnalyzer;
