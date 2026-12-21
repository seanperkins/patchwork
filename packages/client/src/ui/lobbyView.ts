import type { ClientMessage, PlayerSummary, RoomSettings } from '@patchwork/shared';

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K, className?: string, content?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

export function button(label: string, action: () => void, className?: string): HTMLButtonElement {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

export async function copyShareLink(url: string): Promise<boolean> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(url);
      return true;
    } catch {
      // Plain HTTP and denied permissions can still allow a manual copy.
    }
  }
  const previous = document.activeElement;
  const field = element('textarea', 'clipboard-fallback');
  field.value = url;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (previous instanceof HTMLElement) previous.focus();
  }
}

function optionField<T extends string>(label: string, options: [T, string][], change: (value: T) => void) {
  const field = element('label', 'field');
  const select = element('select');
  for (const [value, name] of options) {
    const option = element('option', undefined, name);
    option.value = value;
    select.append(option);
  }
  select.addEventListener('change', () => change(select.value as T));
  field.append(element('span', 'field-label', label), select);
  return { field, select };
}

export class LobbyView {
  private readonly admission = element('form', 'room-form');
  private readonly identity = element('div', 'room-identity');
  private readonly roster = element('ul', 'roster');
  private readonly name = element('input');
  private readonly code = element('input');
  private readonly invite = element('input');
  private readonly roomCode = element('strong', 'room-code');
  private readonly provider = element('span', 'provider-badge');
  private readonly notice = element('p', 'lobby-notice');
  private readonly start: HTMLButtonElement;
  private readonly seed = optionField<RoomSettings['seed']>('Arena', [
    ['arena', 'Top-Down Arena'], ['platformer', 'Side-View Platformer'], ['toybox', 'Physics Toybox'],
  ], seed => this.changeSettings({ seed }));
  private readonly mode = optionField<RoomSettings['mode']>('Mode', [
    ['exquisite_corpse', 'Exquisite Corpse'], ['chaos_code', 'Chaos Code'],
  ], mode => this.changeSettings({ mode }));
  private readonly reveal = optionField<RoomSettings['revealMode']>('Reveal', [
    ['secret', 'Secret Drop'], ['open', 'Open'],
  ], revealMode => this.changeSettings({ revealMode }));
  private inRoom = false;
  private host = false;
  private connectedCount = 0;

  constructor(
    root: HTMLElement,
    private readonly send: (message: ClientMessage) => void,
    private readonly enter: (message: Extract<ClientMessage, { type: 'room:create' | 'room:join' }>) => void,
  ) {
    this.name.placeholder = 'Your arcade alias';
    this.name.setAttribute('autocomplete', 'nickname');
    this.name.maxLength = 24;
    this.name.required = true;
    try { this.name.value = sessionStorage.getItem('patchwork:playerName') ?? ''; }
    catch { /* Storage access is optional. */ }
    const nameField = element('label', 'field');
    nameField.append(element('span', 'field-label', 'Display name'), this.name);
    this.code.placeholder = 'ABCD';
    this.code.autocomplete = 'off';
    this.code.setAttribute('autocapitalize', 'characters');
    this.code.maxLength = 4;
    this.code.value = new URL(location.href).searchParams.get('room')?.trim().toUpperCase().slice(0, 4) ?? '';
    const joinField = element('label', 'field');
    joinField.append(element('span', 'field-label', 'Room code'), this.code);
    const joinRow = element('div', 'join-row');
    joinRow.append(joinField, button('Join Room', () => this.join()));
    const create = button('Create Room', () => this.create(), 'primary create-room');
    this.admission.append(nameField, create, joinRow);
    this.admission.addEventListener('submit', event => {
      event.preventDefault();
      if (this.code.value.trim()) this.join();
      else this.create();
    });

    this.invite.readOnly = true;
    this.invite.setAttribute('aria-label', 'Share link');
    this.invite.hidden = true;
    const copy = button('Copy Link', async () => {
      const copied = await copyShareLink(this.invite.value);
      this.invite.hidden = copied;
      if (!copied) {
        this.invite.focus();
        this.invite.select();
      }
      this.setNotice(copied ? 'Invite copied.' : 'Select and copy the invite link.');
    });
    const identityBar = element('div', 'identity-bar');
    identityBar.append(this.roomCode, this.provider, copy);
    this.identity.append(identityBar, this.invite, this.roster);
    this.identity.hidden = true;

    const settings = element('div', 'room-settings');
    settings.append(this.seed.field, this.mode.field, this.reveal.field);
    this.start = button('Start Match', () => this.send({ type: 'room:start' }), 'primary start-match');
    this.start.hidden = true;
    this.start.disabled = true;
    this.notice.setAttribute('role', 'status');
    root.append(this.admission, this.identity, settings, this.start, this.notice);
  }

  joined(roomCode: string, provider: string, settings: RoomSettings, isHost: boolean): void {
    this.inRoom = true;
    this.admission.hidden = true;
    this.identity.hidden = false;
    this.roomCode.textContent = roomCode;
    this.code.value = roomCode;
    this.provider.textContent = provider;
    this.invite.value = new URL('/?room=' + encodeURIComponent(roomCode), location.href).href;
    this.invite.hidden = true;
    this.updateSettings(settings);
    this.setHost(isHost);
    this.setNotice('');
  }

  awaitingRoom(): void {
    this.inRoom = false;
    this.admission.hidden = false;
    this.identity.hidden = true;
    this.setHost(false);
  }

  updateSettings(settings: RoomSettings): void {
    this.seed.select.value = settings.seed;
    this.mode.select.value = settings.mode;
    this.reveal.select.value = settings.revealMode;
  }

  setHost(host: boolean): void {
    this.host = host;
    this.start.hidden = !this.inRoom || !host;
    this.start.disabled = this.connectedCount < 1;
    for (const { select } of [this.seed, this.mode, this.reveal]) select.disabled = this.inRoom && !host;
  }

  players(players: PlayerSummary[], hostId: string): void {
    this.connectedCount = players.filter(player => player.connected).length;
    this.start.disabled = this.connectedCount < 1;
    this.roster.replaceChildren(...players.map(player => {
      const row = element('li', player.connected ? '' : 'away');
      const marker = element('span', 'player-dot');
      marker.style.backgroundColor = player.color;
      row.append(marker, element('span', 'roster-name', player.name));
      if (player.id === hostId) row.append(element('span', 'roster-host', 'Host'));
      if (!player.connected) row.append(element('span', 'roster-host', 'Away'));
      return row;
    }));
  }

  setNotice(text: string): void {
    this.notice.textContent = text;
  }

  private changeSettings(update: Partial<RoomSettings>): void {
    if (this.inRoom && this.host) this.send({ type: 'room:update_settings', ...update });
  }

  private validName(): string {
    const name = this.name.value.trim();
    if (!name) this.name.reportValidity();
    return name;
  }

  private create(): void {
    const playerName = this.validName();
    if (!playerName) return;
    this.enter({
      type: 'room:create', playerName, seed: this.seed.select.value as RoomSettings['seed'],
      mode: this.mode.select.value as RoomSettings['mode'], revealMode: this.reveal.select.value as RoomSettings['revealMode'],
    });
  }

  private join(): void {
    const playerName = this.validName();
    if (!playerName) return;
    const roomCode = this.code.value.trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(roomCode)) {
      this.setNotice('Enter the four-letter room code.');
      this.code.focus();
      return;
    }
    this.enter({ type: 'room:join', playerName, roomCode });
  }
}
