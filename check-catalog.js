'use strict';
// Vérifie que les prix de index.html et de server/catalog.json sont identiques.
// Usage : node check-catalog.js ../index.html
const fs = require('fs');
const path = require('path');
const file = process.argv[2] || path.join(__dirname, '..', 'index.html');
const src = fs.readFileSync(file, 'utf8');
const m = src.match(/const P=(\[[\s\S]*?\]);\s*\n/);
if (!m) { console.error('Liste P introuvable dans', file); process.exit(2); }
const site = new Function('return ' + m[1])();
const srv = JSON.parse(fs.readFileSync(path.join(__dirname, 'catalog.json'), 'utf8')).products;
let bad = 0;
for (const p of site) {
  const s = srv.find((x) => x.id === p.id);
  if (!s) { console.error(`✗ #${p.id} ${p.n} : absent de catalog.json`); bad++; }
  else if (s.price !== p.p || s.name !== p.n) { console.error(`✗ #${p.id} : site "${p.n}" ${p.p} DH ≠ serveur "${s.name}" ${s.price} DH`); bad++; }
}
for (const s of srv) if (!site.find((p) => p.id === s.id)) { console.error(`✗ #${s.id} ${s.name} : dans catalog.json mais plus sur le site`); bad++; }
if (bad) { console.error(`\n${bad} écart(s) : mettez à jour server/catalog.json.`); process.exit(1); }
console.log(`✓ ${site.length} produits identiques entre le site et le serveur.`);
