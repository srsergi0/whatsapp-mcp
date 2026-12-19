// Administration from the server's own terminal (in Docker: docker compose exec whatsapp wa …).
import { randomBytes } from 'node:crypto';
import { accountOfStore } from './remote-access';
import { bridge, isBridgeAlive } from './bridge';
import { createOAuthStore } from './oauth-store';
import { cleanUsername, hashPassword } from './remote-admin';
import { canonicalSessionName, resolveSessionStoreDir } from './sessions';

const HELP = `Uso:
  wa status                       sesiones y si están conectadas
  wa link <sesión> <teléfono>     enlaza un WhatsApp con un código (teléfono con código de país)
  wa link <sesión> --qr           enlaza un WhatsApp con un QR
  wa remove <sesión>              quita una sesión (conserva sus datos en disco)
  wa admin <usuario>              crea el administrador del panel, o le da una contraseña nueva
  wa access                       accesos remotos autorizados
  wa revoke <id> | --all          revoca accesos remotos`;

const [command, rawName, value] = process.argv.slice(2);

async function main(): Promise<number> {
  if (command === 'health') return await isBridgeAlive() ? 0 : 1;
  if (command === 'status') {
    const { data } = await bridge('action', { action: 'list_sessions' });
    for (const s of data.sessions) console.log(`${s.session}  ${s.logged_in ? `conectada (+${s.own_number})` : s.own_number ? `enlazada, sin conexión (+${s.own_number})` : 'sin enlazar'}`);
    return 0;
  }
  if (command === 'link' && rawName && value) {
    const session = canonicalSessionName(rawName);
    const qr = value === '--qr';
    const { data } = await bridge('action', { session, action: 'start_pairing', params: qr ? { method: 'qr' } : { phone: value } });
    if (data.logged_in) { console.log(`La sesión ${session} ya está enlazada.`); return 0; }
    if (qr) console.log(data.qr_ascii);
    else console.log(`Código: ${data.pairing_code}\nEn el teléfono: WhatsApp → Dispositivos vinculados → Vincular un dispositivo → Vincular con el número de teléfono.`);
    console.log('Esperando hasta 2 minutos…');
    for (let i = 0; i < 60; i++) {
      await Bun.sleep(2_000);
      const status = (await bridge('action', { session, action: 'get_session_status' })).data;
      if (status.logged_in && accountOfStore(resolveSessionStoreDir(session).dir)) { console.log(`Listo: ${session} enlazada a +${status.own_number}.`); return 0; }
    }
    console.error('No se enlazó a tiempo. Vuelve a intentarlo.');
    return 1;
  }
  if (command === 'remove' && rawName) {
    await bridge('action', { action: 'remove_session', params: { name: canonicalSessionName(rawName) } });
    console.log('Sesión quitada. Ciérrala también en el teléfono: WhatsApp → Dispositivos vinculados.');
    return 0;
  }
  if (command === 'admin' && rawName) {
    const username = cleanUsername(rawName);
    const password = randomBytes(12).toString('base64url');
    const store = createOAuthStore();
    store.replaceAdmin(username, await hashPassword(password));
    store.close();
    console.log(`Usuario: ${username}\nContraseña: ${password}\nCámbiala en el panel.`);
    return 0;
  }
  console.error(HELP);
  return command === undefined || command === 'help' ? 0 : 1;
}

process.exit(await main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
}));
