// Encrypts small secrets (Plaid access tokens) before they're saved in data.json, so a
// copy of the data file or a disk snapshot alone can't be used to read bank data.
// AES-256-GCM with a key derived from the BANK_TOKEN_KEY environment variable.
//
// BANK_TOKEN_KEY must stay the same for the life of the app: if it changes, stored
// tokens can't be decrypted and each bank has to be reconnected (nothing else breaks).
const crypto = require('crypto');

let cachedKey = null;
let cachedFrom = null;

function hasKey() {
  return !!(process.env.BANK_TOKEN_KEY && process.env.BANK_TOKEN_KEY.length >= 16);
}

function key() {
  const secret = process.env.BANK_TOKEN_KEY;
  if (!hasKey()) {
    const err = new Error('BANK_TOKEN_KEY is not set (needs at least 16 characters). Add it on Render before connecting a bank.');
    err.code = 'NO_BANK_TOKEN_KEY';
    throw err;
  }
  if (cachedKey && cachedFrom === secret) return cachedKey;
  cachedKey = crypto.scryptSync(secret, 'spa-service-bank-tokens-v1', 32);
  cachedFrom = secret;
  return cachedKey;
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decrypt(boxed) {
  const [v, iv, tag, enc] = String(boxed || '').split(':');
  if (v !== 'v1' || !iv || !tag || !enc) throw new Error('Stored bank token is unreadable.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(enc, 'base64')), decipher.final()]).toString('utf8');
}

module.exports = { hasKey, encrypt, decrypt };
