import { copyFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = process.cwd();
const output = resolve(root, 'public');
await mkdir(output, { recursive: true });
await Promise.all([
  copyFile(resolve(root, 'index.php'), resolve(output, 'index.html')),
  copyFile(resolve(root, 'app.js'), resolve(output, 'app.js')),
  copyFile(resolve(root, 'style.css'), resolve(output, 'style.css'))
]);
console.log('Static Netlify files written to public/.');
