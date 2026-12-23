// electron-builder has no option for a custom portable script, so the project's
// launcher replaces the template of the pinned version before packaging.
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const builder = createRequire(require.resolve('electron-builder'));
const template = join(dirname(builder.resolve('app-builder-lib/package.json')), 'templates/nsis/portable.nsi');
const launcher = join(root, 'build/portable-launcher.nsi');
const normalized = file => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const reviewed = '80fa75cf8cb68f4999eb92afc9f37f8e5b605cb1c3a077821bbc350a9b907a48';
const hash = createHash('sha256').update(normalized(template)).digest('hex');
if (normalized(template) !== normalized(launcher)) {
  if (hash !== reviewed && !normalized(template).startsWith('# PentaMark portable launcher.'))
    throw new Error(`electron-builder mudou portable.nsi (${hash}). Revise build/portable-launcher.nsi antes de empacotar.`);
  copyFileSync(launcher, template);
}
console.log('Inicializador portátil do PentaMark preparado.');
