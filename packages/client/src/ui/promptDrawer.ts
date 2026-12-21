import { CAPS, type RoomPhase, type TurnState } from '@patchwork/shared';
import { button, element } from './lobbyView';

interface SpeechResult extends Event {
  results: ArrayLike<ArrayLike<{ transcript: string }>>;
}
interface SpeechRecognizer {
  onresult: ((event: SpeechResult) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  abort(): void;
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognizer;
  webkitSpeechRecognition?: new () => SpeechRecognizer;
};

export class SecretPromptDrawer {
  private readonly form = element('form', 'prompt-drawer');
  private readonly input = element('textarea', 'prompt-input');
  private readonly status = element('p', 'prompt-notice');
  private readonly count = element('span', 'prompt-count');
  private readonly timer = element('span', 'prompt-timer');
  private readonly submitButton = element('button', 'primary', 'Send Prompt');
  private recognition?: SpeechRecognizer;
  private mic?: HTMLButtonElement;
  private active = false;
  private sent = false;
  private autoSubmitted = false;
  private deadline?: number;
  private turnId?: number;
  private wave = false;
  private noticeUntil = 0;

  constructor(root: HTMLElement, private readonly callbacks: {
    submit: (prompt: string) => boolean | void;
    neutral: (focused: boolean) => void;
  }) {
    this.form.hidden = true;
    const label = element('label', 'field-label', 'Your mutation');
    const promptId = 'mutation-prompt';
    label.htmlFor = promptId;
    this.input.id = promptId;
    this.input.placeholder = 'Give the next turn a twist…';
    this.input.maxLength = CAPS.MAX_PROMPT_CHARS;
    this.input.rows = 1;
    this.input.addEventListener('input', () => this.syncCount());

    const heading = element('div', 'prompt-heading');
    heading.append(label, this.timer, this.count);
    const controls = element('div', 'prompt-controls');
    controls.append(this.input);
    const voice = window as SpeechWindow;
    const Recognition = voice.SpeechRecognition ?? voice.webkitSpeechRecognition;
    if (Recognition) {
      this.mic = button('Mic', () => this.listen(Recognition));
      this.mic.setAttribute('aria-label', 'Dictate mutation prompt');
      this.mic.setAttribute('aria-pressed', 'false');
      controls.append(this.mic);
    }
    controls.append(this.submitButton);
    this.form.append(heading, controls);
    this.form.addEventListener('submit', event => {
      event.preventDefault();
      this.submit();
    });
    this.form.addEventListener('focusin', () => this.callbacks.neutral(true));
    this.form.addEventListener('focusout', event => {
      if (!(event.relatedTarget instanceof Node) || !this.form.contains(event.relatedTarget)) {
        this.callbacks.neutral(false);
      }
    });
    this.status.setAttribute('role', 'status');
    this.status.hidden = true;
    root.append(this.form, this.status);
    this.syncCount();
  }

  update(phase: RoomPhase, turn: TurnState, playerId: string): void {
    if (this.turnId !== turn.turnId) {
      this.turnId = turn.turnId;
      this.input.value = '';
      this.sent = false;
      this.autoSubmitted = false;
    }
    this.wave = phase === 'wave_plotting';
    if (this.wave && this.deadline !== turn.deadlineMs) {
      this.autoSubmitted = false;
      this.sent = turn.submittedPlayerIds?.includes(playerId) ?? false;
    }
    this.deadline = turn.deadlineMs;
    this.active = Boolean(playerId) &&
      ((this.wave && !turn.submittedPlayerIds?.includes(playerId)) ||
       (phase === 'plotting' && turn.spotlightPlayerId === playerId));
    this.form.hidden = !this.active;
    if (!this.active) {
      this.releaseFocus();
      this.stopListening();
    }
    this.syncCount();
  }

  tick(now: number): void {
    if (!this.status.hidden && now >= this.noticeUntil) this.status.hidden = true;
    if (!this.active) return;
    const remaining = this.deadline === undefined ? undefined : Math.max(0, Math.ceil((this.deadline - now) / 1000));
    this.timer.hidden = remaining === undefined;
    if (remaining !== undefined) this.timer.textContent = remaining + 's';
    if (this.wave && remaining === 0 && !this.autoSubmitted && this.input.value.trim()) {
      this.autoSubmitted = this.submit();
    }
  }

  notice(reason: string, fizzled: boolean): void {
    this.sent = false;
    this.noticeUntil = Date.now() + 9000;
    this.status.textContent = (fizzled ? 'That mutation fizzled. ' : 'The arcade bounced that prompt. ') + reason;
    this.status.hidden = false;
    this.syncCount();
  }

  reset(): void {
    this.turnId = undefined;
    this.active = this.sent = this.autoSubmitted = false;
    this.form.hidden = this.status.hidden = true;
    this.input.value = '';
    this.releaseFocus();
    this.stopListening();
    this.syncCount();
  }

  private syncCount(): void {
    this.count.textContent = this.input.value.length + ' / ' + CAPS.MAX_PROMPT_CHARS;
    this.submitButton.disabled = this.sent || !this.input.value.trim();
    this.submitButton.textContent = this.sent ? 'Prompt Sent' : 'Send Prompt';
    this.input.readOnly = this.sent;
    if (this.mic) this.mic.disabled = this.sent;
  }

  private submit(): boolean {
    const prompt = this.input.value.trim().slice(0, CAPS.MAX_PROMPT_CHARS);
    if (!prompt || this.sent || !this.active || this.callbacks.submit(prompt) === false) return false;
    this.sent = true;
    this.stopListening();
    this.releaseFocus();
    this.syncCount();
    return true;
  }

  private releaseFocus(): void {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && this.form.contains(focused)) {
      focused.blur();
      this.callbacks.neutral(false);
    }
  }

  private stopListening(): void {
    const recognizer = this.recognition;
    if (!recognizer) return;
    this.recognition = undefined;
    recognizer.onend = recognizer.onerror = recognizer.onresult = null;
    this.mic?.setAttribute('aria-pressed', 'false');
    recognizer.abort();
  }

  private listen(Recognition: new () => SpeechRecognizer): void {
    if (this.recognition) {
      this.stopListening();
      return;
    }
    try {
      const recognizer = new Recognition();
      this.recognition = recognizer;
      recognizer.onresult = event => {
        const text = Array.from(event.results, result => result[0]?.transcript ?? '').join(' ');
        this.input.value = [this.input.value.trim(), text.trim()].filter(Boolean).join(' ').slice(0, CAPS.MAX_PROMPT_CHARS);
        this.syncCount();
      };
      recognizer.onend = recognizer.onerror = () => {
        this.recognition = undefined;
        this.mic?.setAttribute('aria-pressed', 'false');
      };
      recognizer.start();
      this.mic?.setAttribute('aria-pressed', 'true');
    } catch {
      this.recognition = undefined;
    }
  }
}
