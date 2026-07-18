import mongoose from 'mongoose';
import dotenv from 'dotenv';

// Load environment variables from .env file
dotenv.config();

const dbConfig = {
    // Default MongoDB connection string (update with your MongoDB URI)
    uri: process.env.MONGODB_URI,
    options: {
        maxPoolSize: 10,          // Maximum number of connections in pool
        minPoolSize: 2,           // Minimum number of connections in pool
        serverSelectionTimeoutMS: 5000,  // Timeout for server selection
        socketTimeoutMS: 45000,   // Socket timeout
        family: 4                 // Use IPv4, skip trying IPv6
    }
};

/**
 * Connect to MongoDB
 */
export async function connectDB() {
    try {
        // Disable command buffering to prevent hangs
        mongoose.set('bufferCommands', false);
        mongoose.set('strictQuery', false);
        
        await mongoose.connect(dbConfig.uri, dbConfig.options);
        console.log('✓ Connected to MongoDB successfully');
        console.log(`  Database: ${mongoose.connection.name}`);
        console.log(`  Host: ${mongoose.connection.host}`);
        return mongoose.connection;
    } catch (error) {
        console.error('✗ MongoDB connection error:', error.message);
        throw error;
    }
}

/**
 * Disconnect from MongoDB
 */
export async function disconnectDB() {
    try {
        await mongoose.disconnect();
        console.log('✓ Disconnected from MongoDB');
    } catch (error) {
        console.error('✗ Error disconnecting from MongoDB:', error.message);
    }
}

/**
 * Get connection status
 */
export function getConnectionStatus() {
    const states = {
        0: 'disconnected',
        1: 'connected',
        2: 'connecting',
        3: 'disconnecting'
    };
    return states[mongoose.connection.readyState];
}
