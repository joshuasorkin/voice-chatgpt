// One phone call's conversation, stored as a document in the calls collection:
//   { callSid, userMessages: [{role: 'user'|'assistant', content}] }

class Call {
    constructor(database, callSid, collectionName = 'calls') {
        this.database = database;
        this.callSid = callSid;
        this.collectionName = collectionName;
        this.userMessages = [];
    }

    // Loads the call's document, creating it on the first request of the call.
    async getOrCreate() {
        const document = await this.database.getOrCreateDocument(
            this.collectionName,
            { callSid: this.callSid },
            { callSid: this.callSid, userMessages: [] },
        );
        this.userMessages = [...(document.userMessages ?? [])];
        return document;
    }

    async get() {
        return this.database.getDocument(this.collectionName, { callSid: this.callSid });
    }

    async addMessage(role, content) {
        const message = { role, content };
        this.userMessages.push(message);
        return this.database.pushToDocumentArray(
            this.collectionName, 'callSid', this.callSid, 'userMessages', message,
        );
    }

    async removeLastMessage() {
        this.userMessages.pop();
        return this.database.popFromDocumentArray(
            this.collectionName, 'callSid', this.callSid, 'userMessages',
        );
    }

    addUserMessage(message) {
        return this.addMessage('user', message);
    }

    addAssistantMessage(message) {
        return this.addMessage('assistant', message);
    }
}

export default Call;
