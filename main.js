import { createClient } from '@supabase/supabase-js';
import Peer from 'peerjs';
import { APP_CONFIG } from '../config.js';
import './styles.css';

const $ = (id) => document.getElementById(id);
const MAX_IMAGE_SIZE = 8 * 1024 * 1024;
const IMAGE_BUCKET = 'chat-images';

const state = {
  supabase: null,
  user: null,
  name: 'Convidado',
  sessionId: crypto.randomUUID(),
  servers: [],
  myServerIds: new Set(),
  currentServer: null,
  currentChannel: null,
  channels: [],
  globalPresence: null,
  serverPresence: null,
  roomChannel: null,
  peer: null,
  inCall: false,
  localStream: null,
  cameraTrack: null,
  screenTrack: null,
  outgoingStream: null,
  micEnabled: true,
  cameraEnabled: true,
  calls: new Map(),
  participants: new Map(),
  pendingImage: null,
  pendingImageUrl: null,
  deviceIds: { audio: '', video: '' },
  outputDeviceId: '',
  closing: false,
};

const AVATAR_COLORS = ['#6258a8', '#376c75', '#89614f', '#65507e', '#3e705f', '#76536a'];

function showToast(message, type = '') {
  const toast = document.createElement('div');
  toast.className = `toast ${type}`.trim();
  toast.textContent = message;
  $('toast-region').append(toast);
  window.setTimeout(() => toast.remove(), 3900);
}

function setConnection(label, status = '') {
  $('connection-label').textContent = label;
  $('connection-dot').className = `connection-dot ${status}`.trim();
}

function openModal(id) { $(id).hidden = false; }
function closeModal(id) { $(id).hidden = true; }

function escapeText(value = '') {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function initials(name = '?') {
  const cleaned = String(name).trim();
  return cleaned ? cleaned.slice(0, 1).toLocaleUpperCase('pt-BR') : '?';
}

function colorFor(value = '') {
  let hash = 0;
  for (const char of String(value)) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function formatBytes(bytes) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(value) {
  const date = new Date(value);
  return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function friendlyError(error) {
  const message = error?.message || String(error || 'Erro desconhecido.');
  if (/Invalid login credentials|anonymous/i.test(message)) return 'Não foi possível entrar como convidado. Verifique se o acesso anônimo está ativado no Supabase.';
  if (/row-level security|permission denied|not allowed/i.test(message)) return 'O Supabase bloqueou esta ação. Confira as políticas de acesso do arquivo supabase/schema.sql.';
  if (/Failed to fetch|NetworkError/i.test(message)) return 'Não foi possível conectar ao serviço. Verifique sua internet e as configurações do Supabase.';
  return message;
}

function requireConfiguredSupabase() {
  return Boolean(APP_CONFIG.supabaseUrl && APP_CONFIG.supabaseAnonKey);
}

async function init() {
  if (!requireConfiguredSupabase()) {
    setConnection('Configuração pendente', 'error');
    openModal('setup-modal');
    return;
  }

  state.supabase = createClient(APP_CONFIG.supabaseUrl, APP_CONFIG.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    realtime: { params: { eventsPerSecond: 8 } }
  });

  setConnection('Conectando ao Supabase');
  const { data, error } = await state.supabase.auth.getSession();
  if (error) {
    showToast(friendlyError(error), 'error');
    setConnection('Falha na autenticação', 'error');
    openModal('entry-modal');
    return;
  }

  if (data.session?.user) {
    state.user = data.session.user;
    state.name = state.user.user_metadata?.display_name || 'Convidado';
    if (state.name === 'Convidado') openModal('entry-modal');
    else await enterApplication();
  } else {
    openModal('entry-modal');
    setConnection('Aguardando entrada');
  }

  state.supabase.auth.onAuthStateChange((_event, session) => {
    if (!session?.user && state.user && !state.closing) {
      state.user = null;
      setConnection('Sessão encerrada', 'error');
      openModal('entry-modal');
    }
  });
}

async function enterAsGuest(event) {
  event.preventDefault();
  const name = $('entry-name').value.trim().slice(0, 24);
  if (!name) return showToast('Digite o nome que aparecerá para seus amigos.', 'error');
  const submit = $('entry-form').querySelector('button[type="submit"]');
  submit.disabled = true;
  submit.textContent = 'Entrando...';

  try {
    const { data: sessionData } = await state.supabase.auth.getSession();
    let user;
    if (sessionData.session?.user) {
      const { data, error } = await state.supabase.auth.updateUser({ data: { display_name: name } });
      if (error) throw error;
      user = data.user;
    } else {
      const { data, error } = await state.supabase.auth.signInAnonymously({ options: { data: { display_name: name } } });
      if (error) throw error;
      user = data.user;
    }
    state.user = user;
    state.name = name;
    closeModal('entry-modal');
    await enterApplication();
  } catch (error) {
    showToast(friendlyError(error), 'error');
  } finally {
    submit.disabled = false;
    submit.innerHTML = 'Entrar como convidado <span>→</span>';
  }
}

async function enterApplication() {
  $('profile-name').textContent = state.name;
  $('profile-avatar').textContent = initials(state.name);
  $('profile-avatar').style.background = `linear-gradient(145deg, ${colorFor(state.user.id)}, #34374f)`;
  setConnection('Conectado', 'connected');
  await Promise.all([loadDirectory(), setupGlobalPresence()]);

  const inviteServer = new URLSearchParams(location.search).get('server');
  if (inviteServer && isUuid(inviteServer)) {
    const result = await joinServer(inviteServer, false);
    if (result) history.replaceState({}, '', location.pathname);
  }
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function loadDirectory() {
  try {
    const [serversResult, membershipsResult, totalResult] = await Promise.all([
      state.supabase.from('servers').select('id,name,owner_id,created_at').order('created_at', { ascending: false }),
      state.supabase.from('server_members').select('server_id').eq('user_id', state.user.id),
      state.supabase.from('servers').select('id', { count: 'exact', head: true })
    ]);
    if (serversResult.error) throw serversResult.error;
    if (membershipsResult.error) throw membershipsResult.error;
    if (totalResult.error) throw totalResult.error;

    state.servers = serversResult.data || [];
    state.myServerIds = new Set((membershipsResult.data || []).map((row) => row.server_id));
    const myCount = state.myServerIds.size;
    const total = totalResult.count ?? state.servers.length;
    $('stat-total-servers').textContent = total;
    $('dashboard-total-servers').textContent = total;
    $('dashboard-my-servers').textContent = myCount;
    $('directory-count').textContent = `${state.servers.length} ${state.servers.length === 1 ? 'servidor' : 'servidores'}`;

    renderServerNavigation();
    renderDirectory();
  } catch (error) {
    showToast(`Não foi possível carregar os servidores: ${friendlyError(error)}`, 'error');
  }
}

function renderServerNavigation() {
  const serverIds = [...state.myServerIds];
  const servers = serverIds.map((id) => state.servers.find((server) => server.id === id)).filter(Boolean);
  const rail = $('server-icons');
  const list = $('sidebar-server-list');
  rail.replaceChildren();
  list.replaceChildren();

  if (!servers.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Você ainda não participa de nenhum servidor.';
    list.append(empty);
  }

  for (const server of servers) {
    const symbol = initials(server.name);
    const railButton = document.createElement('button');
    railButton.className = `server-icon ${state.currentServer?.id === server.id ? 'active' : ''}`;
    railButton.textContent = symbol;
    railButton.title = server.name;
    railButton.addEventListener('click', () => openServer(server.id));
    rail.append(railButton);

    const item = document.createElement('button');
    item.className = `sidebar-server-item ${state.currentServer?.id === server.id ? 'active' : ''}`;
    const mark = document.createElement('span');
    mark.className = 'server-item-mark';
    mark.textContent = symbol;
    mark.style.background = colorFor(server.id);
    const copy = document.createElement('span');
    copy.className = 'server-item-copy';
    const name = document.createElement('strong');
    name.textContent = server.name;
    const sub = document.createElement('small');
    sub.textContent = server.owner_id === state.user.id ? 'Criado por você' : 'Comunidade';
    copy.append(name, sub);
    item.append(mark, copy);
    item.addEventListener('click', () => openServer(server.id));
    list.append(item);
  }
}

async function renderDirectory() {
  const grid = $('directory-grid');
  grid.replaceChildren();
  if (!state.servers.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Ainda não há servidores cadastrados. Crie o primeiro e convide seus amigos.';
    grid.append(empty);
    return;
  }

  const cards = await Promise.all(state.servers.map(async (server) => {
    const { data, error } = await state.supabase.rpc('get_server_member_count', { p_server_id: server.id });
    return { server, memberCount: error ? null : Number(data ?? 0) };
  }));

  for (const { server, memberCount } of cards) {
    const card = document.createElement('article');
    card.className = 'directory-card';
    const top = document.createElement('div');
    top.className = 'directory-card-top';
    const mark = document.createElement('div');
    mark.className = 'directory-card-mark';
    mark.textContent = initials(server.name);
    mark.style.background = `linear-gradient(145deg, ${colorFor(server.id)}, #33344f)`;
    const title = document.createElement('h4');
    title.textContent = server.name;
    top.append(mark, title);
    const desc = document.createElement('p');
    desc.textContent = server.owner_id === state.user.id ? 'Seu servidor. Convide seus amigos e organize as conversas.' : 'Uma comunidade aberta para conversar com outras pessoas.';
    const foot = document.createElement('div');
    foot.className = 'directory-card-foot';
    const count = document.createElement('span');
    count.textContent = memberCount === null ? 'Membros indisponíveis' : `${memberCount} ${memberCount === 1 ? 'membro' : 'membros'}`;
    const action = document.createElement('button');
    const joined = state.myServerIds.has(server.id);
    action.textContent = joined ? 'Abrir servidor' : 'Entrar no servidor';
    action.addEventListener('click', () => joined ? openServer(server.id) : joinServer(server.id));
    foot.append(count, action);
    card.append(top, desc, foot);
    grid.append(card);
  }
}

async function createServer(event) {
  event.preventDefault();
  const name = $('new-server-name').value.trim().slice(0, 40);
  if (!name) return;
  const button = $('create-server-form').querySelector('button');
  button.disabled = true;
  button.textContent = 'Criando...';
  try {
    const { data, error } = await state.supabase.rpc('create_server', { p_name: name });
    if (error) throw error;
    closeModal('create-server-modal');
    $('create-server-form').reset();
    await loadDirectory();
    showToast('Servidor criado.', 'success');
    await openServer(data);
  } catch (error) {
    showToast(`Não foi possível criar o servidor: ${friendlyError(error)}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Criar servidor';
  }
}

async function joinServer(serverId, showSuccess = true) {
  try {
    const { error } = await state.supabase.rpc('join_server', { p_server_id: serverId });
    if (error) throw error;
    await loadDirectory();
    await openServer(serverId);
    if (showSuccess) showToast('Você entrou no servidor.', 'success');
    return true;
  } catch (error) {
    showToast(`Não foi possível entrar no servidor: ${friendlyError(error)}`, 'error');
    return false;
  }
}

async function leaveServer() {
  if (!state.currentServer) return;
  if (!window.confirm(`Sair do servidor "${state.currentServer.name}"?`)) return;
  const serverId = state.currentServer.id;
  await leaveActiveChannel();
  await leaveServerPresence();
  const { error } = await state.supabase.from('server_members').delete().eq('server_id', serverId).eq('user_id', state.user.id);
  if (error) return showToast(friendlyError(error), 'error');
  state.currentServer = null;
  state.currentChannel = null;
  $('server-view').hidden = true;
  $('dashboard-view').hidden = false;
  renderServerNavigation();
  await loadDirectory();
}

async function openServer(serverId) {
  const server = state.servers.find((item) => item.id === serverId);
  if (!server) return showToast('Este servidor não está disponível.', 'error');
  if (!state.myServerIds.has(serverId)) {
    const joined = await joinServer(serverId, false);
    if (!joined) return;
    return;
  }
  await leaveActiveChannel();
  await leaveServerPresence();
  state.currentServer = server;
  $('dashboard-view').hidden = true;
  $('call-view').hidden = true;
  $('server-view').hidden = false;
  $('current-server-symbol').textContent = initials(server.name);
  $('current-server-symbol').style.background = `linear-gradient(145deg,${colorFor(server.id)},#39374f)`;
  $('current-server-name').textContent = server.name;
  $('current-server-description').textContent = 'Comunidade para conversar com seus amigos.';
  $('server-invite').onclick = copyServerInvite;
  $('copy-channel-link').onclick = copyChannelLink;
  renderServerNavigation();
  await Promise.all([loadChannels(), setupServerPresence(server.id), refreshServerMemberCount()]);
}

async function refreshServerMemberCount() {
  if (!state.currentServer) return;
  const { data, error } = await state.supabase.rpc('get_server_member_count', { p_server_id: state.currentServer.id });
  if (!error) $('current-server-members').textContent = Number(data ?? 0);
}

async function loadChannels() {
  if (!state.currentServer) return;
  const { data, error } = await state.supabase.from('channels').select('id,name,created_at').eq('server_id', state.currentServer.id).order('created_at');
  if (error) return showToast(`Não foi possível carregar os canais: ${friendlyError(error)}`, 'error');
  state.channels = data || [];
  renderChannels();
  if (state.channels.length) {
    const linkedChannel = new URLSearchParams(location.search).get('channel');
    const selected = state.channels.find((item) => item.id === linkedChannel) || state.channels[0];
    await openChannel(selected.id);
  } else $('channel-list').textContent = 'Nenhum canal criado.';
}

function renderChannels() {
  const list = $('channel-list');
  list.replaceChildren();
  for (const channel of state.channels) {
    const button = document.createElement('button');
    button.className = `channel-item ${state.currentChannel?.id === channel.id ? 'active' : ''}`;
    const hash = document.createElement('span');
    hash.className = 'hash';
    hash.textContent = '#';
    const name = document.createElement('span');
    name.textContent = channel.name;
    button.append(hash, name);
    button.addEventListener('click', () => openChannel(channel.id));
    list.append(button);
  }
}

async function createChannel(event) {
  event.preventDefault();
  if (!state.currentServer) return;
  const name = $('new-channel-name').value.trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replace(/\s+/g, '-').slice(0, 32);
  if (!name) return showToast('Escolha um nome válido para o canal.', 'error');
  const { data, error } = await state.supabase.from('channels').insert({ server_id: state.currentServer.id, name }).select('id,name,created_at').single();
  if (error) return showToast(`Não foi possível criar o canal: ${friendlyError(error)}`, 'error');
  state.channels.push(data);
  closeModal('create-channel-modal');
  $('create-channel-form').reset();
  renderChannels();
  await openChannel(data.id);
  showToast(`Canal #${name} criado.`, 'success');
}

async function leaveServerPresence() {
  if (state.serverPresence) {
    try { await state.serverPresence.untrack(); await state.supabase.removeChannel(state.serverPresence); } catch (_) { /* desconexão */ }
    state.serverPresence = null;
  }
  $('current-server-online').textContent = '—';
}

async function setupGlobalPresence() {
  const channel = state.supabase.channel('encontro:global-presence', { config: { presence: { key: state.sessionId } } });
  channel.on('presence', { event: 'sync' }, () => {
    const records = flattenPresence(channel.presenceState());
    $('stat-global-online').textContent = uniqueUsers(records).length;
    $('dashboard-online').textContent = uniqueUsers(records).length;
  });
  channel.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      state.globalPresence = channel;
      await channel.track({ userId: state.user.id, name: state.name, sessionId: state.sessionId, active: true });
    }
  });
}

async function setupServerPresence(serverId) {
  const channel = state.supabase.channel(`encontro:server:${serverId}`, { config: { presence: { key: state.sessionId } } });
  channel.on('presence', { event: 'sync' }, () => {
    const records = flattenPresence(channel.presenceState());
    $('current-server-online').textContent = uniqueUsers(records).length;
    renderMembers(records);
  });
  channel.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      state.serverPresence = channel;
      await channel.track({ userId: state.user.id, name: state.name, sessionId: state.sessionId, active: true });
    }
  });
}

function flattenPresence(presenceState) {
  return Object.values(presenceState || {}).flat().filter(Boolean);
}

function uniqueUsers(records) {
  const map = new Map();
  for (const item of records) if (item.userId) map.set(item.userId, item);
  return [...map.values()];
}

function renderMembers(records) {
  const list = $('members-list');
  list.replaceChildren();
  const users = uniqueUsers(records);
  $('channel-member-count').textContent = users.length;
  for (const user of users) {
    const item = document.createElement('div');
    item.className = 'member-item';
    const avatar = document.createElement('span');
    avatar.className = 'member-avatar';
    avatar.textContent = initials(user.name);
    avatar.style.background = colorFor(user.userId);
    const dot = document.createElement('i');
    dot.className = 'online-mark';
    avatar.append(dot);
    const copy = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = user.name || 'Convidado';
    const small = document.createElement('small');
    small.textContent = user.userId === state.user.id ? 'Você' : 'Online';
    copy.append(strong, small);
    item.append(avatar, copy);
    list.append(item);
  }
  if (!users.length) {
    const text = document.createElement('div');
    text.className = 'empty-state';
    text.textContent = 'Ninguém online ainda.';
    list.append(text);
  }
}

async function openChannel(channelId) {
  const channel = state.channels.find((item) => item.id === channelId);
  if (!channel || !state.currentServer) return;
  await leaveActiveChannel();
  state.currentChannel = channel;
  $('server-view').hidden = false;
  $('call-view').hidden = true;
  $('current-channel-name').textContent = channel.name;
  $('welcome-channel-name').textContent = `#${channel.name}`;
  $('chat-input').placeholder = `Escreva uma mensagem em #${channel.name}...`;
  $('chat-messages').replaceChildren();
  $('call-chat-messages').replaceChildren();
  $('channel-welcome').hidden = false;
  renderChannels();
  renderServerNavigation();

  const room = state.supabase.channel(`encontro:channel:${channel.id}`, {
    config: { presence: { key: state.sessionId }, broadcast: { self: false } }
  });
  room.on('presence', { event: 'sync' }, () => handleRoomPresence(room.presenceState()));
  room.on('broadcast', { event: 'chat-message' }, ({ payload }) => {
    if (payload?.message) renderMessage(payload.message);
  });
  room.on('broadcast', { event: 'redial' }, ({ payload }) => handleRedialRequest(payload));
  room.on('broadcast', { event: 'call-state' }, ({ payload }) => {
    if (payload?.sessionId && payload.sessionId !== state.sessionId) {
      const participant = state.participants.get(payload.sessionId);
      if (participant) {
        const updated = { ...participant, ...payload };
        state.participants.set(payload.sessionId, updated);
        updateVideoTile(payload.sessionId, updated);
      }
      renderCallParticipants();
    }
  });
  room.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      state.roomChannel = room;
      await trackRoomPresence();
      await loadMessages(channel.id);
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      setConnection('Falha no canal', 'error');
      showToast('A conexão em tempo real caiu. Recarregue a página ou volte ao canal.', 'error');
    }
  });
}

async function leaveActiveChannel() {
  await endCall(false);
  if (state.roomChannel) {
    try { await state.roomChannel.untrack(); await state.supabase.removeChannel(state.roomChannel); } catch (_) { /* canal já fechado */ }
    state.roomChannel = null;
  }
  state.participants.clear();
  $('video-grid').replaceChildren();
  $('call-participants').replaceChildren();
  $('call-participant-count').textContent = '0';
  $('channel-online-count').textContent = '0 pessoas online neste canal';
  $('members-list').replaceChildren();
}

async function trackRoomPresence() {
  if (!state.roomChannel) return;
  await state.roomChannel.track({
    userId: state.user.id,
    name: state.name,
    sessionId: state.sessionId,
    inCall: state.inCall,
    peerId: state.peer?.id || null,
    mic: state.micEnabled,
    cam: state.cameraEnabled,
    screen: Boolean(state.screenTrack)
  });
}

function handleRoomPresence(presenceState) {
  const all = flattenPresence(presenceState);
  const otherParticipants = all.filter((item) => item.sessionId !== state.sessionId);
  const uniqueRoomUsers = uniqueUsers(all);
  $('channel-online-count').textContent = `${uniqueRoomUsers.length} ${uniqueRoomUsers.length === 1 ? 'pessoa online' : 'pessoas online'} neste canal`;
  $('channel-member-count').textContent = uniqueRoomUsers.length;
  renderMembers(all);

  const presentSessions = new Set();
  for (const participant of otherParticipants) {
    if (!participant.sessionId) continue;
    presentSessions.add(participant.sessionId);
    state.participants.set(participant.sessionId, participant);
    if (state.inCall && participant.inCall && participant.peerId) {
      updateVideoTile(participant.sessionId, participant);
      if (state.sessionId.localeCompare(participant.sessionId) < 0) connectToParticipant(participant);
    }
  }

  for (const [sessionId, call] of state.calls) {
    if (!presentSessions.has(sessionId)) {
      call.close();
      removeRemoteParticipant(sessionId);
    }
  }
  for (const sessionId of [...state.participants.keys()]) {
    if (!presentSessions.has(sessionId)) {
      state.participants.delete(sessionId);
      removeVideoTile(sessionId);
    }
  }
  renderCallParticipants();
}

async function loadMessages(channelId) {
  const { data, error } = await state.supabase.from('messages').select('id,server_id,channel_id,user_id,author_name,content,image_path,created_at').eq('channel_id', channelId).order('created_at', { ascending: true }).limit(80);
  if (error) {
    showToast(`Não foi possível carregar o histórico: ${friendlyError(error)}`, 'error');
    return;
  }
  $('chat-messages').replaceChildren();
  $('call-chat-messages').replaceChildren();
  for (const message of (data || [])) await renderMessage(message);
  $('channel-welcome').hidden = Boolean(data?.length);
  scrollChatToBottom();
}

async function renderMessage(message) {
  if (!message) return;
  const targets = [
    { element: $('chat-messages'), prefix: 'main' },
    { element: $('call-chat-messages'), prefix: 'call' }
  ];
  let imageUrl = null;
  if (message.image_path) {
    try {
      const { data, error } = await state.supabase.storage.from(IMAGE_BUCKET).createSignedUrl(message.image_path, 60 * 60);
      if (error) throw error;
      imageUrl = data.signedUrl;
    } catch (_) {
      imageUrl = '';
    }
  }

  for (const target of targets) {
    if (!target.element) continue;
    const nodeId = message.id ? `${target.prefix}-message-${message.id}` : '';
    if (nodeId && document.getElementById(nodeId)) continue;
    const article = document.createElement('article');
    article.className = 'chat-message';
    if (nodeId) article.id = nodeId;
    const avatar = document.createElement('div');
    avatar.className = 'message-avatar';
    avatar.textContent = initials(message.author_name || 'A');
    avatar.style.background = `linear-gradient(145deg,${colorFor(message.user_id || message.author_name)},#35344d)`;
    const main = document.createElement('div');
    main.className = 'message-main';
    const meta = document.createElement('div');
    meta.className = 'message-meta';
    const author = document.createElement('strong');
    author.textContent = message.author_name || 'Convidado';
    const time = document.createElement('time');
    time.textContent = message.created_at ? formatTime(message.created_at) : formatTime(Date.now());
    meta.append(author, time);
    main.append(meta);
    if (message.content) {
      const content = document.createElement('p');
      content.className = 'message-content';
      content.textContent = message.content;
      main.append(content);
    }
    if (message.image_path) {
      const img = document.createElement('img');
      img.className = 'message-image';
      img.alt = imageUrl ? 'Imagem enviada no chat' : 'Imagem indisponível ou link expirado';
      img.loading = 'lazy';
      if (imageUrl) {
        img.src = imageUrl;
        img.addEventListener('click', () => window.open(img.src, '_blank', 'noopener,noreferrer'));
      } else {
        img.classList.add('image-unavailable');
      }
      main.append(img);
    }
    article.append(avatar, main);
    target.element.append(article);
  }
  $('channel-welcome').hidden = true;
  scrollChatToBottom();
}

function scrollChatToBottom() {
  for (const id of ['chat-messages', 'call-chat-messages']) {
    const container = $(id);
    if (container) container.scrollTop = container.scrollHeight;
  }
}

async function uploadImage(file) {
  const { data: sessionData, error } = await state.supabase.auth.getSession();
  if (error || !sessionData.session) throw error || new Error('Sessão expirada. Entre novamente.');
  const safeName = file.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(-80) || 'imagem';
  const path = `${state.currentServer.id}/${state.currentChannel.id}/${state.user.id}/${crypto.randomUUID()}-${safeName}`;
  const url = `${APP_CONFIG.supabaseUrl.replace(/\/$/, '')}/storage/v1/object/${IMAGE_BUCKET}/${path.split('/').map(encodeURIComponent).join('/')}`;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    $('upload-progress').hidden = false;
    $('call-upload-progress').hidden = false;
    $('upload-status').textContent = 'Enviando imagem: 0%';
    $('upload-progress-bar').style.width = '0%';
    $('call-upload-progress').textContent = 'Enviando imagem: 0%';
    xhr.open('POST', url);
    xhr.setRequestHeader('Authorization', `Bearer ${sessionData.session.access_token}`);
    xhr.setRequestHeader('apikey', APP_CONFIG.supabaseAnonKey);
    xhr.setRequestHeader('Content-Type', file.type);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) return;
      const percent = Math.round((event.loaded / event.total) * 100);
      $('upload-status').textContent = `Enviando imagem: ${percent}%`;
      $('upload-progress-bar').style.width = `${percent}%`;
      $('call-upload-progress').textContent = `Enviando imagem: ${percent}%`;
    });
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        $('upload-status').textContent = 'Imagem enviada';
        $('upload-progress-bar').style.width = '100%';
        $('call-upload-progress').textContent = 'Imagem enviada';
        resolve(path);
      } else {
        let detail = `Upload recusado (${xhr.status}).`;
        try { detail = JSON.parse(xhr.responseText).message || detail; } catch (_) { /* sem JSON */ }
        reject(new Error(detail));
      }
    });
    xhr.addEventListener('error', () => reject(new Error('Falha de rede durante o envio da imagem.')));
    xhr.addEventListener('abort', () => reject(new Error('Envio cancelado.')));
    xhr.send(file);
  }).finally(() => window.setTimeout(() => {
    $('upload-progress').hidden = true;
    $('call-upload-progress').hidden = true;
  }, 1300));
}

async function sendMessage(event) {
  event.preventDefault();
  if (!state.currentChannel || !state.currentServer) return;
  const input = event.currentTarget.id === 'call-chat-form' ? $('call-chat-input') : $('chat-input');
  const content = input.value.trim();
  const file = state.pendingImage;
  if (!content && !file) return;
  if (file && (file.size > MAX_IMAGE_SIZE || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type))) {
    return showToast('Imagem inválida. Use PNG, JPG ou WebP de até 8 MB.', 'error');
  }

  const submit = $('chat-form').querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    let imagePath = null;
    if (file) imagePath = await uploadImage(file);
    const row = {
      server_id: state.currentServer.id,
      channel_id: state.currentChannel.id,
      user_id: state.user.id,
      author_name: state.name,
      content: content || null,
      image_path: imagePath
    };
    const { data, error } = await state.supabase.from('messages').insert(row).select('id,server_id,channel_id,user_id,author_name,content,image_path,created_at').single();
    if (error) throw error;
    await renderMessage(data);
    if (state.roomChannel) {
      const result = await state.roomChannel.send({ type: 'broadcast', event: 'chat-message', payload: { message: data } });
      if (result !== 'ok') console.warn('Broadcast de mensagem retornou:', result);
    }
    input.value = '';
    $('chat-input').value = '';
    $('call-chat-input').value = '';
    clearPendingImage();
  } catch (error) {
    showToast(`Não foi possível enviar: ${friendlyError(error)}`, 'error');
  } finally {
    submit.disabled = false;
  }
}

function selectImage(event) {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return showToast('Formato inválido. Escolha PNG, JPG ou WebP.', 'error');
  if (file.size > MAX_IMAGE_SIZE) return showToast('A imagem deve ter no máximo 8 MB.', 'error');
  clearPendingImage();
  state.pendingImage = file;
  state.pendingImageUrl = URL.createObjectURL(file);
  $('image-preview-img').src = state.pendingImageUrl;
  $('image-preview-name').textContent = file.name;
  $('image-preview-size').textContent = formatBytes(file.size);
  $('image-preview').hidden = false;
  $('call-image-preview-img').src = state.pendingImageUrl;
  $('call-image-preview-name').textContent = file.name;
  $('call-image-preview').hidden = false;
  (event.target.id === 'call-image-input' ? $('call-chat-input') : $('chat-input')).focus();
}

function clearPendingImage() {
  if (state.pendingImageUrl) URL.revokeObjectURL(state.pendingImageUrl);
  state.pendingImageUrl = null;
  state.pendingImage = null;
  $('image-preview').hidden = true;
  $('image-preview-img').removeAttribute('src');
  $('call-image-preview').hidden = true;
  $('call-image-preview-img').removeAttribute('src');
}

function copyServerInvite() {
  if (!state.currentServer) return;
  const url = new URL(location.href);
  url.search = `?server=${state.currentServer.id}`;
  url.hash = '';
  copyText(url.toString(), 'Convite do servidor copiado.');
}

function copyChannelLink() {
  if (!state.currentServer || !state.currentChannel) return;
  const url = new URL(location.href);
  url.search = `?server=${state.currentServer.id}&channel=${state.currentChannel.id}`;
  url.hash = '';
  copyText(url.toString(), 'Link do canal copiado.');
}

async function copyText(value, success) {
  try {
    await navigator.clipboard.writeText(value);
    showToast(success, 'success');
  } catch (_) {
    showToast('O navegador bloqueou a cópia automática. Copie o link da barra de endereço.', 'error');
  }
}

function showCallView() {
  $('dashboard-view').hidden = true;
  $('server-view').hidden = true;
  $('call-view').hidden = false;
  $('call-channel-title').textContent = `# ${state.currentChannel?.name || 'geral'}`;
  $('call-server-title').textContent = state.currentServer?.name || 'Servidor';
}

async function requestLocalMedia() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Seu navegador não oferece acesso à câmera e ao microfone. Use um navegador atualizado em HTTPS.');
  const constraints = {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...(state.deviceIds.audio ? { deviceId: { exact: state.deviceIds.audio } } : {}) },
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 }, ...(state.deviceIds.video ? { deviceId: { exact: state.deviceIds.video } } : {}) }
  };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (firstError) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: constraints.audio, video: false });
      showToast('Câmera indisponível ou sem permissão. Você entrou apenas com áudio.');
    } catch (_) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints.video });
        showToast('Microfone indisponível ou sem permissão. Você entrou apenas com vídeo.');
      } catch (lastError) {
        throw new Error(`Não foi possível acessar câmera nem microfone: ${lastError.message || firstError.message}`);
      }
    }
  }
  return stream;
}

function makePeer() {
  const options = {
    debug: 1,
    config: { iceServers: APP_CONFIG.iceServers, sdpSemantics: 'unified-plan' }
  };
  if (APP_CONFIG.peerHost) {
    options.host = APP_CONFIG.peerHost;
    options.port = APP_CONFIG.peerPort;
    options.path = APP_CONFIG.peerPath;
    options.secure = APP_CONFIG.peerSecure;
  }
  return new Peer(undefined, options);
}

function waitForPeerOpen(peer) {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error('O serviço de sinalização de chamadas não respondeu.')), 18000);
    peer.once('open', (id) => { window.clearTimeout(timeout); resolve(id); });
    peer.once('error', (error) => { window.clearTimeout(timeout); reject(error); });
  });
}

async function joinCall() {
  if (state.inCall) return showCallView();
  if (!state.currentChannel || !state.roomChannel) return showToast('Entre em um canal antes de iniciar a chamada.', 'error');
  const button = $('call-join');
  button.disabled = true;
  button.querySelector('small').textContent = 'Conectando...';
  try {
    state.localStream = await requestLocalMedia();
    state.cameraTrack = state.localStream.getVideoTracks()[0] || null;
    state.micEnabled = state.localStream.getAudioTracks().length > 0;
    state.cameraEnabled = Boolean(state.cameraTrack);
    state.outgoingStream = buildOutgoingStream();
    state.peer = makePeer();
    state.peer.on('call', handleIncomingCall);
    state.peer.on('disconnected', () => {
      setCallStatus('Reconectando sinalização...', '');
      if (state.peer && !state.peer.destroyed) state.peer.reconnect();
    });
    state.peer.on('close', () => setCallStatus('Conexão de chamada encerrada', 'error'));
    state.peer.on('error', (error) => {
      console.error('PeerJS:', error);
      setCallStatus('Problema na conexão', 'error');
      showToast(`Problema na chamada: ${friendlyError(error)}`, 'error');
    });
    await waitForPeerOpen(state.peer);
    state.inCall = true;
    showLocalTile();
    showCallView();
    setCallStatus('Você está na chamada', 'connected');
    $('call-control-hint').textContent = 'Sua conexão está ativa. Convide os amigos para este canal.';
    setCallButtons(true);
    await trackRoomPresence();
    await refreshDeviceLists();
  } catch (error) {
    await stopLocalMedia();
    state.inCall = false;
    if (state.peer) { state.peer.destroy(); state.peer = null; }
    showToast(`Não foi possível entrar na chamada: ${friendlyError(error)}`, 'error');
  } finally {
    button.disabled = false;
    button.querySelector('small').textContent = 'Entrar na chamada';
  }
}

function buildOutgoingStream() {
  const tracks = [];
  const audioTrack = state.localStream?.getAudioTracks()[0];
  const videoTrack = state.screenTrack || state.cameraTrack;
  if (audioTrack) tracks.push(audioTrack);
  if (videoTrack) tracks.push(videoTrack);
  return new MediaStream(tracks);
}

function showLocalTile() {
  const stream = buildOutgoingStream();
  const tile = ensureVideoTile(state.sessionId, state.name, true);
  const video = tile.querySelector('video');
  video.muted = true;
  video.srcObject = stream;
  state.outgoingStream = stream;
  updateVideoTile(state.sessionId, { name: state.name, mic: state.micEnabled, cam: state.cameraEnabled, screen: Boolean(state.screenTrack) });
}

function setCallButtons(active) {
  $('call-mic').disabled = !active || !state.localStream?.getAudioTracks().length;
  $('call-camera').disabled = !active || !state.cameraTrack;
  $('call-share').disabled = !active || !navigator.mediaDevices?.getDisplayMedia;
  $('call-join').disabled = active;
  $('call-leave').disabled = !active;
  $('call-mic').classList.toggle('off', active && !state.micEnabled);
  $('call-camera').classList.toggle('off', active && !state.cameraEnabled);
  $('call-share').classList.toggle('active', active && Boolean(state.screenTrack));
}

function setCallStatus(message, status = '') {
  $('call-status').innerHTML = `<span class="tiny-dot ${status === 'error' ? '' : 'green'}"></span> ${escapeText(message)}`;
}

function ensureVideoTile(sessionId, name, local = false) {
  const id = `video-${sessionId}`;
  let tile = document.getElementById(id);
  if (tile) return tile;
  tile = document.createElement('div');
  tile.id = id;
  tile.className = 'video-tile no-camera';
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = local;
  const avatar = document.createElement('div');
  avatar.className = 'video-avatar';
  avatar.textContent = initials(name);
  const label = document.createElement('span');
  label.className = 'video-name';
  label.textContent = local ? `${name} (você)` : name;
  const status = document.createElement('span');
  status.className = 'video-state';
  status.textContent = '● conectado';
  if (state.outputDeviceId && 'setSinkId' in video) video.setSinkId(state.outputDeviceId).catch(() => {});
  tile.append(video, avatar, label, status);
  $('video-grid').querySelector('.call-empty')?.remove();
  $('video-grid').append(tile);
  tile.addEventListener('dblclick', () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else tile.requestFullscreen?.();
  });
  return tile;
}

function updateVideoTile(sessionId, info = {}) {
  const tile = document.getElementById(`video-${sessionId}`);
  if (!tile) return;
  const name = info.name || (sessionId === state.sessionId ? state.name : 'Convidado');
  tile.querySelector('.video-name').textContent = sessionId === state.sessionId ? `${name} (você)` : name;
  tile.querySelector('.video-avatar').textContent = initials(name);
  const noCamera = info.cam === false && !info.screen;
  tile.classList.toggle('no-camera', noCamera);
  tile.classList.toggle('sharing', Boolean(info.screen));
  tile.querySelector('.video-state').textContent = info.screen ? '▧ compartilhando tela' : (info.mic === false ? 'microfone desligado' : '● conectado');
}

function removeVideoTile(sessionId) {
  document.getElementById(`video-${sessionId}`)?.remove();
  if (!$('video-grid').querySelector('.video-tile')) {
    $('video-grid').innerHTML = '<div class="call-empty"><div class="call-empty-icon">◉</div><h3>Ninguém na chamada ainda</h3><p>Entre para ativar sua câmera e seu microfone.</p></div>';
  }
}

function connectToParticipant(participant) {
  if (!state.peer || !state.inCall || !participant.peerId || state.calls.has(participant.sessionId)) return;
  const call = state.peer.call(participant.peerId, state.outgoingStream, {
    metadata: { sessionId: state.sessionId, userId: state.user.id, name: state.name }
  });
  if (call) registerMediaCall(call, participant.sessionId, participant);
}

function handleIncomingCall(call) {
  if (!state.inCall) { call.close(); return; }
  const metadata = call.metadata || {};
  const sessionId = metadata.sessionId || `peer-${call.peer}`;
  const old = state.calls.get(sessionId);
  if (old) { old.close(); state.calls.delete(sessionId); }
  const participant = state.participants.get(sessionId) || {
    sessionId,
    peerId: call.peer,
    name: metadata.name || 'Convidado',
    cam: true,
    mic: true,
    screen: false,
    inCall: true
  };
  call.answer(state.outgoingStream);
  registerMediaCall(call, sessionId, participant);
}

function registerMediaCall(call, sessionId, participant) {
  state.calls.set(sessionId, call);
  state.participants.set(sessionId, participant);
  call.on('stream', (remoteStream) => {
    const tile = ensureVideoTile(sessionId, participant.name || 'Convidado');
    tile.querySelector('video').srcObject = remoteStream;
    tile.querySelector('video').play().catch(() => {});
    updateVideoTile(sessionId, participant);
    renderCallParticipants();
    setCallStatus('Chamada conectada', 'connected');
  });
  call.on('close', () => removeRemoteParticipant(sessionId));
  call.on('error', (error) => {
    console.warn('MediaConnection:', error);
    removeRemoteParticipant(sessionId);
  });
  renderCallParticipants();
}

function removeRemoteParticipant(sessionId) {
  const call = state.calls.get(sessionId);
  if (call) state.calls.delete(sessionId);
  removeVideoTile(sessionId);
  renderCallParticipants();
}

function renderCallParticipants() {
  const records = state.inCall ? [...state.participants.values()].filter((item) => item.inCall) : [];
  const all = state.inCall ? [{ sessionId: state.sessionId, userId: state.user?.id, name: state.name, inCall: true, mic: state.micEnabled, cam: state.cameraEnabled, screen: Boolean(state.screenTrack) }, ...records] : [];
  $('call-participant-count').textContent = all.length;
  const list = $('call-participants');
  list.replaceChildren();
  for (const participant of all) {
    const item = document.createElement('div');
    item.className = 'call-participant';
    const avatar = document.createElement('span');
    avatar.className = 'member-avatar';
    avatar.textContent = initials(participant.name);
    avatar.style.background = colorFor(participant.userId || participant.sessionId);
    const name = document.createElement('strong');
    name.textContent = participant.sessionId === state.sessionId ? `${participant.name} (você)` : participant.name || 'Convidado';
    const status = document.createElement('small');
    status.textContent = participant.mic === false ? 'Mudo' : '●';
    item.append(avatar, name, status);
    list.append(item);
  }
}

async function updateRoomBroadcast(event, payload) {
  if (state.roomChannel) await state.roomChannel.send({ type: 'broadcast', event, payload });
}

async function notifyPresenceChange() {
  await trackRoomPresence();
  await updateRoomBroadcast('call-state', {
    sessionId: state.sessionId,
    name: state.name,
    mic: state.micEnabled,
    cam: state.cameraEnabled,
    screen: Boolean(state.screenTrack),
    inCall: state.inCall
  });
  showLocalTileIfActive();
  renderCallParticipants();
}

function showLocalTileIfActive() {
  if (!state.inCall) return;
  showLocalTile();
}

async function toggleMicrophone() {
  const track = state.localStream?.getAudioTracks()[0];
  if (!track) return showToast('Nenhum microfone disponível.', 'error');
  track.enabled = !track.enabled;
  state.micEnabled = track.enabled;
  setCallButtons(true);
  await notifyPresenceChange();
}

async function toggleCamera() {
  if (!state.cameraTrack) return showToast('Nenhuma câmera disponível.', 'error');
  state.cameraEnabled = !state.cameraEnabled;
  state.cameraTrack.enabled = state.cameraEnabled;
  setCallButtons(true);
  await notifyPresenceChange();
}

async function syncVideoTrackToPeers(track) {
  const redialTargets = [];
  for (const [remoteSessionId, call] of state.calls) {
    const pc = call.peerConnection;
    const sender = pc?.getSenders().find((item) => item.track?.kind === 'video' || (!item.track && item.receiver?.track?.kind === 'video'));
    if (sender) {
      try { await sender.replaceTrack(track || null); }
      catch (error) { console.warn('replaceTrack falhou; será solicitada nova chamada.', error); redialTargets.push(remoteSessionId); }
    } else if (track) {
      redialTargets.push(remoteSessionId);
    }
  }

  for (const remoteSessionId of redialTargets) {
    const participant = state.participants.get(remoteSessionId);
    if (!participant) continue;
    if (state.sessionId.localeCompare(remoteSessionId) < 0) {
      await redialParticipant(participant);
    } else {
      await updateRoomBroadcast('redial', { toSessionId: remoteSessionId, fromSessionId: state.sessionId });
    }
  }
}

async function redialParticipant(participant) {
  const old = state.calls.get(participant.sessionId);
  if (old) { old.close(); state.calls.delete(participant.sessionId); }
  await new Promise((resolve) => window.setTimeout(resolve, 180));
  if (state.inCall && state.peer && participant.peerId) connectToParticipant(participant);
}

async function handleRedialRequest(payload) {
  if (!payload || payload.toSessionId !== state.sessionId || !state.inCall) return;
  const participant = state.participants.get(payload.fromSessionId);
  if (!participant || state.sessionId.localeCompare(payload.fromSessionId) >= 0) return;
  await redialParticipant(participant);
}

async function startScreenShare() {
  if (!state.inCall || !navigator.mediaDevices?.getDisplayMedia) return;
  if (state.screenTrack) return stopScreenShare();
  try {
    const display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 60 } }, audio: false });
    const track = display.getVideoTracks()[0];
    if (!track) throw new Error('O navegador não forneceu uma faixa de vídeo para compartilhar.');
    state.screenTrack = track;
    track.onended = () => { if (state.screenTrack === track) stopScreenShare(); };
    state.outgoingStream = buildOutgoingStream();
    await syncVideoTrackToPeers(track);
    showLocalTile();
    setCallButtons(true);
    await notifyPresenceChange();
    setCallStatus('Sua tela está sendo compartilhada', 'connected');
  } catch (error) {
    state.screenTrack = null;
    if (error.name !== 'NotAllowedError') showToast(`Não foi possível compartilhar a tela: ${friendlyError(error)}`, 'error');
  }
}

async function stopScreenShare() {
  const track = state.screenTrack;
  if (!track) return;
  state.screenTrack = null;
  track.onended = null;
  try { track.stop(); } catch (_) { /* já encerrada */ }
  const replacement = state.cameraTrack;
  state.outgoingStream = buildOutgoingStream();
  await syncVideoTrackToPeers(replacement);
  showLocalTile();
  setCallButtons(true);
  await notifyPresenceChange();
  setCallStatus('Você está na chamada', 'connected');
}

async function stopLocalMedia() {
  if (state.screenTrack) {
    const screen = state.screenTrack;
    state.screenTrack = null;
    screen.onended = null;
    screen.stop();
  }
  for (const track of state.localStream?.getTracks() || []) track.stop();
  state.localStream = null;
  state.cameraTrack = null;
  state.outgoingStream = null;
}

async function endCall(updatePresence = true) {
  if (!state.inCall && !state.peer && !state.localStream) return;
  state.inCall = false;
  for (const call of state.calls.values()) { try { call.close(); } catch (_) { /* conexão já encerrada */ } }
  state.calls.clear();
  if (state.peer) { try { state.peer.destroy(); } catch (_) { /* peer encerrado */ } state.peer = null; }
  await stopLocalMedia();
  removeVideoTile(state.sessionId);
  for (const sessionId of [...state.participants.keys()]) removeVideoTile(sessionId);
  setCallButtons(false);
  $('call-control-hint').textContent = 'Você saiu da chamada. O chat continua disponível.';
  setCallStatus('Você não está na chamada');
  if (updatePresence && state.roomChannel) await trackRoomPresence();
  renderCallParticipants();
}

async function refreshDeviceLists() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    fillDeviceSelect('audio-device', devices.filter((item) => item.kind === 'audioinput'), state.deviceIds.audio);
    fillDeviceSelect('video-device', devices.filter((item) => item.kind === 'videoinput'), state.deviceIds.video);
    fillDeviceSelect('output-device', devices.filter((item) => item.kind === 'audiooutput'), '');
  } catch (error) {
    console.warn('Não foi possível listar dispositivos:', error);
  }
}

function fillDeviceSelect(id, devices, selected) {
  const select = $(id);
  select.replaceChildren();
  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = 'Padrão do sistema';
  select.append(defaultOption);
  for (const device of devices) {
    const option = document.createElement('option');
    option.value = device.deviceId;
    option.textContent = device.label || `Dispositivo ${select.options.length}`;
    select.append(option);
  }
  select.value = selected || '';
}

async function changeInputDevice(kind, deviceId) {
  if (!state.inCall || !state.localStream) {
    state.deviceIds[kind] = deviceId;
    return;
  }
  const constraints = kind === 'audio'
    ? { audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: true, noiseSuppression: true }, video: false }
    : { audio: false, video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } } };
  try {
    const replacementStream = await navigator.mediaDevices.getUserMedia(constraints);
    const replacementTrack = replacementStream.getTracks()[0];
    if (!replacementTrack) throw new Error('O dispositivo escolhido não forneceu uma faixa de mídia.');
    const oldTrack = kind === 'audio' ? state.localStream.getAudioTracks()[0] : state.cameraTrack;
    if (oldTrack) { state.localStream.removeTrack(oldTrack); oldTrack.stop(); }
    state.localStream.addTrack(replacementTrack);
    state.deviceIds[kind] = deviceId;

    if (kind === 'audio') {
      state.micEnabled = true;
      for (const call of state.calls.values()) {
        const sender = call.peerConnection?.getSenders().find((item) => item.track?.kind === 'audio' || (!item.track && item.receiver?.track?.kind === 'audio'));
        if (sender) await sender.replaceTrack(replacementTrack);
      }
    } else {
      state.cameraTrack = replacementTrack;
      state.cameraEnabled = true;
      replacementTrack.enabled = true;
      if (!state.screenTrack) await syncVideoTrackToPeers(replacementTrack);
    }
    state.outgoingStream = buildOutgoingStream();
    showLocalTile();
    await notifyPresenceChange();
    await refreshDeviceLists();
    showToast('Dispositivo atualizado.', 'success');
  } catch (error) {
    showToast(`Não foi possível trocar o dispositivo: ${friendlyError(error)}`, 'error');
  }
}

async function changeOutputDevice(deviceId) {
  state.outputDeviceId = deviceId;
  if (!('setSinkId' in HTMLMediaElement.prototype)) return showToast('Este navegador não permite selecionar a saída de áudio.', 'error');
  const videos = [...document.querySelectorAll('.video-tile video')];
  try {
    await Promise.all(videos.map((video) => video.setSinkId(deviceId)));
    showToast('Saída de áudio atualizada.', 'success');
  } catch (error) {
    showToast(`Não foi possível trocar a saída: ${friendlyError(error)}`, 'error');
  }
}

function bindEvents() {
  $('entry-form').addEventListener('submit', enterAsGuest);
  $('create-server-open').addEventListener('click', () => openModal('create-server-modal'));
  $('sidebar-create-server').addEventListener('click', () => openModal('create-server-modal'));
  $('hero-create-server').addEventListener('click', () => openModal('create-server-modal'));
  $('create-server-form').addEventListener('submit', createServer);
  $('create-channel-open').addEventListener('click', () => openModal('create-channel-modal'));
  $('create-channel-form').addEventListener('submit', createChannel);
  $('leave-server').addEventListener('click', leaveServer);
  $('refresh-directory').addEventListener('click', loadDirectory);
  $('home-button').addEventListener('click', async () => {
    await leaveActiveChannel();
    await leaveServerPresence();
    state.currentServer = null;
    state.currentChannel = null;
    $('server-view').hidden = true;
    $('call-view').hidden = true;
    $('dashboard-view').hidden = false;
    renderServerNavigation();
    await loadDirectory();
  });
  $('chat-form').addEventListener('submit', sendMessage);
  $('image-input').addEventListener('change', selectImage);
  $('call-image-input').addEventListener('change', selectImage);
  $('image-preview-remove').addEventListener('click', clearPendingImage);
  $('call-image-preview-remove').addEventListener('click', clearPendingImage);
  $('call-chat-form').addEventListener('submit', sendMessage);
  $('open-call-view').addEventListener('click', showCallView);
  $('call-join').addEventListener('click', joinCall);
  $('call-mic').addEventListener('click', toggleMicrophone);
  $('call-camera').addEventListener('click', toggleCamera);
  $('call-share').addEventListener('click', startScreenShare);
  $('call-leave').addEventListener('click', () => endCall(true));
  $('back-to-chat').addEventListener('click', () => {
    $('call-view').hidden = true;
    $('server-view').hidden = false;
  });
  $('settings-open').addEventListener('click', async () => { await refreshDeviceLists(); openModal('settings-modal'); });
  $('profile-button').addEventListener('click', async () => { await refreshDeviceLists(); openModal('settings-modal'); });
  $('settings-done').addEventListener('click', () => closeModal('settings-modal'));
  $('audio-device').addEventListener('change', (event) => changeInputDevice('audio', event.target.value));
  $('video-device').addEventListener('change', (event) => changeInputDevice('video', event.target.value));
  $('output-device').addEventListener('change', (event) => changeOutputDevice(event.target.value));
  document.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => closeModal(button.dataset.close)));
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop && backdrop.id !== 'entry-modal' && backdrop.id !== 'setup-modal') closeModal(backdrop.id);
  }));
  window.addEventListener('beforeunload', () => {
    state.closing = true;
    try { state.peer?.destroy(); } catch (_) { /* ignore */ }
    try { state.globalPresence?.untrack(); state.serverPresence?.untrack(); state.roomChannel?.untrack(); } catch (_) { /* ignore */ }
  });
}

bindEvents();
init().catch((error) => {
  console.error(error);
  setConnection('Erro ao iniciar', 'error');
  showToast(friendlyError(error), 'error');
});
