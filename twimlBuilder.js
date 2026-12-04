// Builds the TwiML blocks the app uses over and over, in the configured voices.

class TwimlBuilder {
    constructor(twilioConfig) {
        this.voice = twilioConfig.sayVoice;
        this.voiceReading = twilioConfig.sayVoiceReading;
        this.rate = twilioConfig.prosodyRate;
    }

    #sayIn(voice, response, message) {
        response.say({ voice }).prosody({ rate: this.rate }, message);
    }

    // The voice for the model's replies.
    say(response, message) {
        this.#sayIn(this.voice, response, message);
    }

    // The voice for greetings and repeated questions.
    sayReading(response, message) {
        this.#sayIn(this.voiceReading, response, message);
    }
}

export default TwimlBuilder;
