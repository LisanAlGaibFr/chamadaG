// Configurações públicas da aplicação. Não coloque segredos aqui.
export const APP_CONFIG = {
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL || '',
  supabaseAnonKey: import.meta.env.VITE_SUPABASE_ANON_KEY || '',
  peerHost: import.meta.env.VITE_PEER_HOST || '',
  peerPort: Number(import.meta.env.VITE_PEER_PORT || 443),
  peerPath: import.meta.env.VITE_PEER_PATH || '/',
  peerSecure: (import.meta.env.VITE_PEER_SECURE || 'true') !== 'false',
  iceServers: buildIceServers()
};

function buildIceServers() {
  const servers = [{ urls: 'stun:stun.l.google.com:19302' }];
  const turnUrls = (import.meta.env.VITE_TURN_URLS || '')
    .split(',').map(value => value.trim()).filter(Boolean);
  const username = import.meta.env.VITE_TURN_USERNAME || '';
  const credential = import.meta.env.VITE_TURN_CREDENTIAL || '';
  if (turnUrls.length && username && credential) {
    servers.push({ urls: turnUrls, username, credential });
  }
  return servers;
}
