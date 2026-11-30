import { SerialQueue, UserError } from './domain.js';
import { Store, type SecretLetter, type SecretLetterPanel } from './store.js';

export const SECRET_LETTER_BUTTON = 'secret-letter:open:v1';
export const SECRET_LETTER_MODAL = 'secret-letter:submit:v1';
export const SECRET_LETTER_INPUT = 'letter';
export const SECRET_LETTER_MAX_LENGTH = 4000;
export const SECRET_LETTER_NOTICE = '작성자 정보는 관리자 채널에 공개되지 않습니다. 다만 법적 문제가 발생할 경우, 봇 관리자가 저장된 기록을 통해 작성자 계정을 확인할 수 있습니다.';

export type AnonymousLetter = Pick<SecretLetter, 'id' | 'content' | 'createdAt' | 'interactionId'>;

export interface SecretLetterGateway {
  validate(): Promise<void>;
  syncPanel(previous: SecretLetterPanel | null): Promise<string>;
  send(letter: AnonymousLetter): Promise<string>;
}

// Discord errors can contain request bodies. Never log the raw error/interaction.
export function secretLetterError(error: unknown): string {
  if (error instanceof UserError) return error.message;
  if (typeof error === 'object' && error !== null) {
    const code = 'code' in error && typeof error.code === 'number' ? error.code : undefined;
    const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
    if (code !== undefined || status !== undefined) return `Discord 오류 (HTTP ${status ?? '-'}, 코드 ${code ?? '-'})`;
  }
  return '내부 오류 또는 네트워크 오류 (편지 내용 보호를 위해 상세 오류 생략)';
}

function rejectedRequest(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false;
  return typeof error.status === 'number' && error.status >= 400 && error.status < 500 && error.status !== 408;
}

export class SecretLetterService {
  private readonly panelQueue = new SerialQueue();
  private available = false;

  constructor(
    private readonly store: Store,
    readonly guildId: string,
    readonly channelId: string,
    private readonly adminsChannelId: string,
    private readonly gateway: SecretLetterGateway,
    private readonly log: (message: string) => void = console.log,
  ) {}

  get ready(): boolean { return this.available; }

  recoverInterrupted(): void {
    const count = this.store.interruptSecretLetters(this.guildId);
    if (count) this.log(`[비밀 편지] 이전 전송 결과 미확인: ${count}건 (DB 보존, 자동 재전송 없음)`);
  }

  isPanel(guildId: string | null, channelId: string | null, messageId: string | undefined): boolean {
    if (guildId !== this.guildId || channelId !== this.channelId || !messageId) return false;
    const panel = this.store.secretLetterPanel(this.guildId);
    return panel?.channelId === channelId && panel.messageId === messageId;
  }

  async ensurePanel(): Promise<void> {
    return this.panelQueue.run(async () => {
      try {
        await this.gateway.validate();
        const previous = this.store.secretLetterPanel(this.guildId);
        const messageId = await this.gateway.syncPanel(previous);
        this.store.saveSecretLetterPanel({ guildId: this.guildId, channelId: this.channelId, messageId });
        this.available = true;
        if (previous?.messageId !== messageId || previous.channelId !== this.channelId) {
          this.log(`[비밀 편지] 안내 메시지 동기화 | 채널: ${this.channelId} | 메시지: ${messageId}`);
        }
      } catch (error) {
        this.available = false;
        throw error;
      }
    });
  }

  async idle(): Promise<void> { await this.panelQueue.idle(); }

  async submit(interactionId: string, authorId: string, value: string, now = Date.now()): Promise<SecretLetter> {
    const content = value.trim();
    if (!content || content.length > SECRET_LETTER_MAX_LENGTH) {
      throw new UserError(`편지 내용은 공백만 있는 내용을 제외한 1~${SECRET_LETTER_MAX_LENGTH}자여야 합니다.`);
    }
    const { letter, created } = this.store.reserveSecretLetter({
      guildId: this.guildId, adminsChannelId: this.adminsChannelId,
      interactionId, authorId, content, createdAt: now,
    });
    if (!created) return letter;
    let sending = false;
    try {
      // Recheck channel permissions for each delivery, including changes since startup.
      await this.gateway.validate();
      sending = true;
      const messageId = await this.gateway.send({
        id: letter.id, content: letter.content, createdAt: letter.createdAt, interactionId: letter.interactionId,
      });
      this.store.finishSecretLetter(letter.id, 'sent', messageId);
      this.log(`[비밀 편지] 전송 완료 | 편지: #${letter.id}`);
    } catch (error) {
      const status = !sending || rejectedRequest(error) ? 'failed' : 'unknown';
      this.store.finishSecretLetter(letter.id, status);
      this.log(`[비밀 편지] ${status === 'failed' ? '전송 실패' : '전송 결과 미확인'} | 편지: #${letter.id} | ${secretLetterError(error)}`);
    }
    return this.store.secretLetter(this.guildId, interactionId)!;
  }
}

export function secretLetterReceipt(letter: Pick<SecretLetter, 'id' | 'status'>): string {
  switch (letter.status) {
    case 'sent': return `💌 편지가 관리자에게 전달됐어요! (편지 #${letter.id})`;
    case 'pending': return `💌 편지 #${letter.id}를 처리하고 있어요. 잠시 기다려주세요.`;
    case 'failed': return `편지 #${letter.id}를 전달하지 못했어요. 내용은 안전하게 접수됐으니 봇 운영자에게 편지 번호를 알려주세요.`;
    case 'unknown': return `편지 #${letter.id}의 전송 결과를 확인하지 못했어요. 중복 제출하지 말고 봇 운영자에게 편지 번호를 알려주세요.`;
  }
}
