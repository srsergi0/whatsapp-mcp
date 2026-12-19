// Lists and revokes remote accesses:
//   bun remote-grants.ts [list]
//   bun remote-grants.ts revoke <id> | --all
import { createOAuthStore } from './oauth-store';

const [command = 'list', target] = process.argv.slice(2);
const store = createOAuthStore();
const grants = store.listGrants();
const date = (seconds: number) => new Date(seconds * 1000).toLocaleString('es');

if (command === 'list') {
  if (!grants.length) console.log('No hay accesos remotos.');
  for (const g of grants) console.log(`${g.id}  ${g.client_name}  sesiones: ${Object.keys(g.sessions).join(', ')}  creado: ${date(g.created_at)}  último uso: ${date(g.last_used_at)}`);
} else if (command === 'revoke' && target) {
  const chosen = target === '--all' ? grants : grants.filter(g => g.id === target);
  for (const g of chosen) store.revoke(g.id);
  console.log(`Accesos revocados: ${chosen.length}`);
  if (!chosen.length) process.exitCode = 1;
} else {
  console.error('Uso: bun remote-grants.ts [list] | revoke <id> | revoke --all');
  process.exitCode = 1;
}
store.close();
