// Thin wrapper over MongoDB. Anything with the same methods (see
// test/helpers.js for an in-memory one) can stand in for it.

import { MongoClient } from 'mongodb';

class Database {
    async initialize(dbName = process.env.MONGO_DATABASE_NAME, uri = process.env.MONGO_URI) {
        if (!uri) throw new Error('MONGO_URI is not set');
        this.client = new MongoClient(uri);
        await this.client.connect();
        this.database = this.client.db(dbName);
        console.log('Database connected');
    }

    async close() {
        await this.client?.close();
    }

    async resetCollection(collectionName) {
        const collections = await this.database.listCollections({ name: collectionName }).toArray();
        if (collections.length) await this.database.collection(collectionName).drop();
    }

    getDocument(collectionName, query) {
        return this.database.collection(collectionName).findOne(query);
    }

    // Atomic, so two webhooks arriving together for a new call cannot create
    // two documents.
    getOrCreateDocument(collectionName, query, data) {
        return this.database.collection(collectionName).findOneAndUpdate(
            query,
            { $setOnInsert: data },
            { upsert: true, returnDocument: 'after' },
        );
    }

    createDocument(collectionName, data) {
        return this.database.collection(collectionName).insertOne(data);
    }

    pushToDocumentArray(collectionName, keyDocument, valueDocument, keyUpdate, valueUpdate) {
        return this.database.collection(collectionName).updateOne(
            { [keyDocument]: valueDocument },
            { $push: { [keyUpdate]: valueUpdate } },
        );
    }

    // Removes the last element of an array field.
    popFromDocumentArray(collectionName, keyDocument, valueDocument, keyUpdate) {
        return this.database.collection(collectionName).updateOne(
            { [keyDocument]: valueDocument },
            { $pop: { [keyUpdate]: 1 } },
        );
    }

    async getCollectionAsDictionary(collectionName, keyDocument) {
        const documents = await this.database.collection(collectionName).find().toArray();
        return Object.fromEntries(documents.map(document => [document[keyDocument], document]));
    }
}

export default Database;
