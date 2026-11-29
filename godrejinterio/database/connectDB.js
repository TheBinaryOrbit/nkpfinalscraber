import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

export async function connectDB() {
  const { MONGODB_URI, MONGODB_DB } = process.env;
  if (!MONGODB_URI) throw new Error('MONGODB_URI is empty. Set it in godrejinterio/.env');
  await mongoose.connect(MONGODB_URI, { dbName: MONGODB_DB || undefined, serverSelectionTimeoutMS: 10000 });
}

export const disconnectDB = () => mongoose.disconnect();
