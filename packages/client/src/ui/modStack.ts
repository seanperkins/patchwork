import { CAPS, type ClientMessage, type LayerBundlePayload, type MonsterSnapshot, type RoomPhase, type RoomSettings } from '@patchwork/shared';
import { button, element } from './lobbyView';

export class ModStack {
  private readonly details = element('details', 'mod-stack');
  private readonly list = element('ol', 'mutation-list');
  private readonly headingCount = element('span', 'stack-count', '0');
  private readonly empty = element('p', 'stack-empty', 'Mutations appear here when they drop.');
  private readonly hostTools = element('div', 'stack-tools');
  private readonly revealWave: HTMLButtonElement;
  private muted = false;

  constructor(
    root: HTMLElement,
    private readonly send: (message: ClientMessage) => void,
    private readonly mute: (muted: boolean) => void,
    private readonly onError: (message: string) => void,
  ) {
    const summary = element('summary', 'stack-heading');
    summary.append(element('span', undefined, 'Mod Stack'), this.headingCount);
    const file = element('input');
    file.type = 'file';
    file.accept = '.patchwork.json,application/json';
    file.hidden = true;
    file.addEventListener('change', async () => {
      const selected = file.files?.[0];
      file.value = '';
      if (!selected) return;
      if (selected.size > CAPS.MAX_WS_PAYLOAD_BYTES) {
        this.onError('Choose a .patchwork.json file smaller than 1 MB.');
        return;
      }
      try {
        const snapshot: MonsterSnapshot = JSON.parse(await selected.text());
        this.send({ type: 'room:import_monster', snapshot });
      } catch {
        this.onError('That file could not be read as Patchwork JSON.');
      }
    });
    this.revealWave = button('Reveal Wave', () => this.send({ type: 'layer:reveal_wave' }), 'reveal-action');
    this.revealWave.hidden = true;
    this.hostTools.append(
      button('Undo', () => this.send({ type: 'room:undo' })),
      button('Reset Round', () => this.send({ type: 'room:reset_round' })),
      button('Export', () => this.send({ type: 'room:export_monster' })),
      button('Import', () => file.click()), file,
    );
    this.hostTools.hidden = true;
    const muteButton = button('Mute SFX', () => {
      this.muted = !this.muted;
      this.mute(this.muted);
      muteButton.textContent = this.muted ? 'Unmute SFX' : 'Mute SFX';
      muteButton.setAttribute('aria-pressed', String(this.muted));
    }, 'mute-button');
    muteButton.setAttribute('aria-pressed', 'false');
    const content = element('div', 'stack-content');
    content.append(this.revealWave, this.empty, this.list, this.hostTools, muteButton);
    this.details.append(summary, content);
    this.details.open = window.innerWidth >= 1000;
    root.append(this.details);
  }

  update(layers: Omit<LayerBundlePayload, 'clientCode'>[], playerId: string, hostId: string, phase: RoomPhase, mode: RoomSettings['mode']): void {
    const host = Boolean(playerId) && playerId === hostId;
    this.hostTools.hidden = !host;
    this.empty.hidden = layers.length > 0;
    this.headingCount.textContent = String(layers.length);
    this.revealWave.hidden = !host || phase !== 'wave_dropped' || !layers.some(layer => !layer.revealed);
    const focused = document.activeElement instanceof HTMLButtonElement && this.list.contains(document.activeElement)
      ? document.activeElement.dataset.control
      : undefined;
    this.list.replaceChildren(...[...layers].sort((a, b) => a.order - b.order).map(layer => {
      const row = element('li', 'mutation');
      row.dataset.layerId = layer.layerId;
      const header = element('div', 'mutation-header');
      header.append(
        element('span', 'layer-number', '#' + (layer.order + 1)),
        element('strong', layer.revealed ? 'layer-title' : 'spoiler-pill', layer.revealed ? layer.title : 'Secret Mutation'),
      );
      row.append(header, element('span', 'layer-author', layer.authorName));
      if (layer.revealed) {
        if (layer.summary) row.append(element('p', 'layer-summary', layer.summary));
        if (layer.prompt) row.append(element('p', 'layer-prompt', layer.prompt));
      }
      if (layer.status === 'quarantined') row.append(element('p', 'layer-warning', 'Quarantined'));
      const actions = element('div', 'layer-actions');
      const own = playerId === layer.authorId;
      const add = (key: string, label: string, send: ClientMessage, className?: string) => {
        const control = button(label, () => this.send(send), className);
        control.dataset.control = layer.layerId + ':' + key;
        actions.append(control);
      };
      if (mode === 'exquisite_corpse' && !layer.revealed && (own || host)) {
        add('reveal', 'Reveal', { type: 'layer:reveal', layerId: layer.layerId }, 'reveal-action');
      }
      if (host && layer.status !== 'quarantined') {
        add('toggle', layer.enabled ? 'Turn Off' : 'Turn On', {
          type: 'layer:toggle', layerId: layer.layerId, enabled: !layer.enabled,
        });
      }
      if (host || own) add('retry', 'Retry', { type: 'layer:retry', layerId: layer.layerId });
      if (host) add('remove', 'Remove', { type: 'layer:remove', layerId: layer.layerId });
      if (actions.hasChildNodes()) row.append(actions);
      return row;
    }));
    if (focused) {
      Array.from(this.list.querySelectorAll('button')).find(control => control.dataset.control === focused)?.focus();
    }
  }
}
