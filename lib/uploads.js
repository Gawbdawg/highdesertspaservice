// Saves a base64 data-URL (already resized client-side before upload) to disk
// and returns a URL path the browser can load it from. Files live under
// data/uploads so they follow the same persistence rules as data.json — see
// README for the note about Render's free tier resetting local disk on restart.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UPLOADS_DIR = path.join(__dirname, '..', 'data', 'uploads', 'photos');

function ensureDir() {
  if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Only real raster images are accepted. The type in the data URL comes from the
// browser and can't be trusted on its own (data:image/html;... used to be saved as
// .html and served from our own origin), so the file's first bytes must match too,
// and the extension always comes from this allowlist, never from the request.
const ALLOWED = {
  jpeg: { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  jpg: { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  png: { ext: 'png', magic: (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  webp: { ext: 'webp', magic: (b) => b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP' },
  gif: { ext: 'gif', magic: (b) => b.slice(0, 4).toString('latin1') === 'GIF8' },
};
const MAX_BYTES = 8 * 1024 * 1024;

function savePhoto(dataUrl) {
  ensureDir();
  const match = /^data:image\/([a-z]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl || '');
  const kind = match && ALLOWED[match[1].toLowerCase()];
  if (!kind) throw new Error('Only JPEG, PNG, WebP or GIF photos can be uploaded');
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > MAX_BYTES) throw new Error('Image is too large (max 8MB)');
  if (buffer.length < 12 || !kind.magic(buffer)) throw new Error('That file is not a valid image');
  const filename = `${Date.now()}-${crypto.randomBytes(12).toString('hex')}.${kind.ext}`;
  fs.writeFileSync(path.join(UPLOADS_DIR, filename), buffer);
  return `/uploads/photos/${filename}`;
}

function deletePhoto(urlPath) {
  const filename = path.basename(urlPath || '');
  const filePath = path.join(UPLOADS_DIR, filename);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

module.exports = { savePhoto, deletePhoto };
