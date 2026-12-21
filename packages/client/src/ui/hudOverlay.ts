import type { BannerCue, HudBadge, RoomPhase, TurnState } from '@patchwork/shared';
import { button, element } from './lobbyView';

const labels: Record<RoomPhase, string> = {
  lobby: 'Lobby', plotting: 'Plotting', cooking: 'Cooking', committing: 'Dropping soon',
  dropped: 'Mutation live', wave_plotting: 'Wave plotting', wave_cooking: 'Wave cooking',
  wave_dropped: 'Wave live', cap_reached: 'Mod stack full',
};

export class HudOverlay {
  private readonly phaseLabel = element('strong');
  private readonly timer = element('span', 'phase-timer');
  private readonly info = element('span', 'phase-info');
  private readonly tools = element('div', 'turn-tools');
  private readonly badgeRoot = element('div', 'hud-badges');
  private readonly bannerLabel = element('div', 'hud-banner');
  private currentBadges?: HudBadge[];
  private bannerUntil = 0;
  private deadline?: number;

  constructor(root: HTMLElement) {
    const line = element('div', 'phase-line');
    line.append(this.phaseLabel, this.timer, this.info, this.tools);
    this.bannerLabel.setAttribute('role', 'status');
    this.bannerLabel.hidden = true;
    root.append(line, this.badgeRoot, this.bannerLabel);
  }

  phase(phase: RoomPhase, turn: TurnState, spotlight: string, actions: { label: string; click: () => void }[]): void {
    this.phaseLabel.textContent = labels[phase];
    this.deadline = turn.deadlineMs;
    this.timer.hidden = this.deadline === undefined;
    if (phase === 'cap_reached') this.info.textContent = 'Remove or undo a mutation to free a slot.';
    else if (phase === 'wave_plotting') this.info.textContent = (turn.readyCount ?? 0) + ' / ' + (turn.totalCount ?? 0) + ' ready';
    else this.info.textContent = phase === 'plotting' && spotlight ? 'Spotlight · ' + spotlight : '';
    this.tools.replaceChildren(...actions.map(action => button(action.label, action.click)));
    this.tick(Date.now(), performance.now());
  }

  badges(badges: HudBadge[]): void {
    if (this.currentBadges === badges) return;
    this.currentBadges = badges;
    this.badgeRoot.replaceChildren(...badges.map(badge => {
      const pill = element('span', 'hud-badge align-' + badge.align, badge.text);
      pill.style.borderColor = badge.color;
      return pill;
    }));
  }

  banner(cue: BannerCue, now = performance.now()): void {
    this.bannerLabel.textContent = cue.text;
    this.bannerLabel.style.borderColor = cue.color ?? '';
    this.bannerLabel.hidden = false;
    this.bannerUntil = now + 2700;
  }

  tick(clock: number, now: number): void {
    if (this.deadline !== undefined) {
      const text = Math.max(0, Math.ceil((this.deadline - clock) / 1000)) + 's';
      if (this.timer.textContent !== text) this.timer.textContent = text;
    }
    if (!this.bannerLabel.hidden && now >= this.bannerUntil) this.bannerLabel.hidden = true;
  }
}
