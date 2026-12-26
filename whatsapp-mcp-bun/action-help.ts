import { fold } from './contacts';

export type Param = { type: string; default?: unknown };
export type Action = { description: string; params: Record<string, Param> };
type Catalog = Record<string, Record<string, Action>>;

const aliases: Record<string, string> = {
  send_message_ex: 'enviar mensaje texto escribir mencionar arroba todos send text mention',
  send_file: 'enviar archivo foto documento audio nota voz voice gif adjuntar upload attachment',
  send_sticker: 'enviar sticker pegatina calcomania audio sticker webp',
  download_media: 'descargar archivo foto documento pdf sticker ultimo descargas downloads guardar download attachment save',
  reply_with_quote: 'responder citar cita reply quote',
  send_reaction: 'reaccionar reaccion emoji',
  get_event_responses: 'evento respuestas asistencia rsvp confirmados',
  send_comment: 'comentar comentario comunidad anuncio reply comment',
  mark_messages_read: 'marcar leido leer',
  mark_as_unread: 'marcar no leido pendiente',
  mute_chat: 'silenciar chat grupo mute',
  archive_chat: 'archivar chat',
  pin_chat: 'fijar anclar chat',
  set_disappearing_timer: 'temporizador mensajes temporales',
  get_group_info: 'informacion grupo miembros administradores settings',
  get_joined_groups: 'buscar listar grupos unidos recientes search groups',
  get_group_requests: 'solicitudes ingreso grupo',
  get_sub_groups: 'subgrupos comunidad',
  link_group: 'vincular enlazar grupo comunidad',
  get_newsletter_messages: 'leer publicaciones canal posts',
  send_newsletter_message: 'publicar enviar mensaje canal',
  get_newsletter_message_updates: 'metricas alcance vistas reacciones canal',
  get_poll_results: 'resultado resultados encuesta votos',
  send_poll: 'crear publicar encuesta',
  vote_in_poll: 'votar encuesta opcion',
  is_on_whatsapp: 'verificar comprobar numero registrado',
  get_blocklist: 'lista contactos bloqueados',
  update_blocklist: 'bloquear desbloquear contacto numero',
  get_status_privacy: 'privacidad estado estados',
  get_privacy_settings: 'privacidad perfil cuenta',
  set_privacy_setting: 'cambiar privacidad perfil cuenta',
  get_recent_events: 'eventos actividad reciente',
  place_call: 'llamar llamada telefonear iniciar call',
  list_calls: 'llamadas activas en curso',
  answer_call: 'contestar atender llamada',
  wait_call: 'seguir esperar llamada preguntas ia transcripcion',
  answer_question: 'responder pregunta duda durante llamada ia',
  tell_call: 'decir avisar indicar ia durante llamada en curso mensaje',
  set_call_message: 'si me llama dile recado mensaje reunion contestar llamada persona',
  set_auto_answer: 'contestar automaticamente llamadas entrantes contestador ia',
  hangup_call: 'colgar terminar llamada',
  play_call_audio: 'reproducir inyectar audio voz llamada',
};

const stopWords = new Set(['a', 'al', 'de', 'el', 'en', 'la', 'las', 'los', 'para', 'un', 'una', 'quiero', 'the', 'to']);

export function findActions(catalog: Catalog, group: string, query: string) {
  const terms = fold(query).split(/[^a-z0-9]+/).filter(word => word && !stopWords.has(word));
  if (!terms.length) return [];
  const best = Object.entries(catalog).flatMap(([tool, actions]) =>
    Object.entries(actions).map(([action, definition]) => {
      const label = action.replaceAll('_', ' ');
      const synonyms = aliases[action] ?? '';
      const description = fold(definition.description);
      const score = terms.reduce((n, term) => {
        if (label.split(' ').includes(term) || synonyms.split(' ').includes(term)) return n + 4;
        return n + (description.includes(term) ? 1 : 0);
      }, 0);
      return { tool, action, definition, score };
    }),
  ).filter(entry => entry.score > 0).sort((a, b) =>
    b.score - a.score || Number(b.tool === group) - Number(a.tool === group),
  );
  return best.slice(0, 4).map(({ tool, action, definition }) => ({
    tool,
    action,
    required: Object.entries(definition.params).filter(([, param]) => !Object.hasOwn(param, 'default')).map(([name]) => name),
  }));
}
