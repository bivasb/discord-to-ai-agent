// The manifest is the single version source. Build/package stamps classic
// content scripts and the worker module; tests reject an inconsistent checkout.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const version=JSON.parse(fs.readFileSync(path.join(root,'extension/manifest.json'),'utf8')).version;
if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('Invalid manifest version');
const files={
  'extension/core.mjs': [/export const VERSION = "[\d.]+"/g, `export const VERSION = "${version}"`],
  'extension/source.js': [/const VERSION = '[\d.]+'/g,`const VERSION = '${version}'`],
  'extension/dom.js': [/(?<=version === '|version:')[\d.]+(?=')/g,version],
  'extension/target.js': [/(?<=__mdcTarget === '|__mdcTarget = '|message.version !== '|version:')[\d.]+(?=')/g,version],
  'extension/ui/popup.html': [/(?<=LOCAL BROWSER RELAY · )[\d.]+/g,version],
  'package.json': [/(?<="version": ")[\d.]+(?=")/g,version]
};
let wrong=[];
for(const [name,[regex,replacement]] of Object.entries(files)){
  const file=path.join(root,name),old=fs.readFileSync(file,'utf8');
  if(!old.match(regex))throw new Error('Missing version stamp in '+name);
  const next=old.replace(regex,replacement);
  if(next!==old){wrong.push(name);if(!process.argv.includes('--check'))fs.writeFileSync(file,next);}
}
if(process.argv.includes('--check')&&wrong.length)throw new Error('Version mismatch: '+wrong.join(', '));
console.log('Version '+version+' synchronized');
