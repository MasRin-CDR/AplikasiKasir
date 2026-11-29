import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

// Core 3-file vanilla frontend
for (const file of ['index.html', 'style.css', 'script.js']) {
  const src = path.join(rootDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(distDir, file));
  }
}

// Public assets (manifest, sw.js, icons, vendor/)
const publicDir = path.join(rootDir, 'public');
if (fs.existsSync(publicDir)) {
  fs.cpSync(publicDir, distDir, { recursive: true });
}

// Uploaded/product assets referenced as /src/assets/...
const srcAssetsDir = path.join(rootDir, 'src', 'assets');
if (fs.existsSync(srcAssetsDir)) {
  const targetAssetsDir = path.join(distDir, 'src', 'assets');
  fs.mkdirSync(path.dirname(targetAssetsDir), { recursive: true });
  fs.cpSync(srcAssetsDir, targetAssetsDir, { recursive: true });
}

console.log('Static dist bundle built at:', distDir);
