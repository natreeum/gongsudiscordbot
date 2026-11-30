import { errorMessage, scheduleMinute, UserError } from './domain.js';
import { hasDiscordCode } from './discord.js';
import { Store } from './store.js';

export interface ClearMessage {
  id: string;
  createdTimestamp: number;
}

export interface ClearableChannel {
  fetch(before: string): Promise<ClearMessage[]>;
  deleteOne(id: string): Promise<boolean>;
  deleteMany(ids: string[]): Promise<number>;
  complete(count: number): Promise<void>;
}

export interface ChannelClearGateway {
  open(channelId: string): Promise<ClearableChannel>;
}

interface ClearOptions {
  assertActive(): void;
  onDeleted(count: number): void;
  clock?: () => number;
}

// The smallest snowflake at the cutoff excludes every message sent at/after it.
export function messageCutoff(time: Date): string {
  return ((BigInt(time.getTime()) - 1420070400000n) << 22n).toString();
}

export async function clearChannelMessages(channel: ClearableChannel, cutoff: Date, options: ClearOptions): Promise<void> {
  const clock = options.clock ?? Date.now;
  let before = messageCutoff(cutoff);
  const deleteOne = async (id: string): Promise<void> => {
    options.assertActive();
    if (await channel.deleteOne(id)) options.onDeleted(1);
  };
  for (;;) {
    options.assertActive();
    const page = await channel.fetch(before);
    if (!page.length) return;
    const messages = page.filter(message => BigInt(message.id) < BigInt(before));
    if (!messages.length) throw new Error('메시지 조회 커서가 이전으로 진행되지 않았습니다.');
    // Leave a margin for requests queued by Discord's rate limiter.
    const bulkAfter = clock() - 14 * 24 * 60 * 60 * 1000 + 5 * 60 * 1000;
    const recent = messages.filter(message => message.createdTimestamp > bulkAfter);
    const old = messages.filter(message => message.createdTimestamp <= bulkAfter);
    if (recent.length >= 2) {
      options.assertActive();
      try { options.onDeleted(await channel.deleteMany(recent.map(message => message.id))); }
      catch (error) {
        // A long rate-limit wait may push a batch past the two-week boundary.
        if (!hasDiscordCode(error, 50034)) throw error;
        for (const message of recent) await deleteOne(message.id);
      }
    } else if (recent[0]) await deleteOne(recent[0].id);
    for (const message of old) await deleteOne(message.id);
    before = messages.reduce((minimum, message) => BigInt(message.id) < BigInt(minimum) ? message.id : minimum, before);
  }
}

export class ChannelCleaner {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private readonly abort = new AbortController();

  constructor(
    private readonly store: Store,
    private readonly guildId: string,
    private readonly gateway: ChannelClearGateway,
    private readonly log: (message: string) => void = console.log,
    private readonly environment: 'PROD' | 'DEV' = 'PROD',
    private readonly protectedChannels: ReadonlySet<string> = new Set(),
  ) {}

  get scheduleLabel(): string {
    return this.environment === 'DEV' ? '1분마다 (DEV, Asia/Seoul)' : '매일 05:00 (Asia/Seoul)';
  }

  get firstRunLabel(): string {
    return this.environment === 'DEV' ? '다음 분부터' : '다음 05:00(한국 시간)부터';
  }

  isProtected(channelId: string): boolean { return this.protectedChannels.has(channelId); }

  async register(channelId: string): Promise<boolean> {
    this.abort.signal.throwIfAborted();
    if (this.protectedChannels.has(channelId)) throw new UserError('비밀 편지 채널과 관리자 수신 채널은 자동으로 비울 수 없습니다.');
    await this.gateway.open(channelId);
    this.abort.signal.throwIfAborted();
    return this.store.addClearChannel(this.guildId, channelId);
  }

  unregister(channelId: string): boolean {
    return this.store.removeClearChannel(this.guildId, channelId);
  }

  start(): void {
    if (this.timer || this.abort.signal.aborted) return;
    const tick = (): void => { void this.tick().catch(error => this.log(`[채널 비우기] 스케줄러 오류: ${errorMessage(error)}`)); };
    this.timer = setInterval(tick, 15_000);
    tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.abort.abort(new Error('봇 종료로 채널 비우기를 중단했습니다.'));
    await this.running;
  }

  async tick(now = new Date()): Promise<void> {
    if (this.abort.signal.aborted) return;
    if (this.running) return this.running;
    this.running = this.deliver(now);
    try { await this.running; } finally { this.running = undefined; }
  }

  private async deliver(now: Date): Promise<void> {
    const slot = scheduleMinute(now);
    if (this.environment === 'PROD' && (slot.hour !== 5 || slot.minute !== 0)) return;
    const occurrence = slot.occurrence;
    const cutoff = new Date(`${occurrence}:00+09:00`);
    for (const target of this.store.clearChannels(this.guildId)) {
      if (this.abort.signal.aborted) return;
      if (this.protectedChannels.has(target.channelId)) continue;
      // Newly registered channels start at the next scheduled cutoff.
      if (target.createdAt >= cutoff.getTime() || !this.store.isClearChannelActive(target)) continue;
      if (!this.store.claimChannelClear(this.guildId, target.channelId, occurrence)) continue;
      let deletedCount = 0;
      const assertActive = (): void => {
        this.abort.signal.throwIfAborted();
        if (!this.store.isClearChannelActive(target)) throw new UserError('등록 해제로 채널 비우기를 중단했습니다.');
      };
      this.log(`[채널 비우기] 시작 | 채널: ${target.channelId} | 기준: ${occurrence} (Asia/Seoul)`);
      try {
        assertActive();
        const channel = await this.gateway.open(target.channelId);
        await clearChannelMessages(channel, cutoff, {
          assertActive, onDeleted: count => { deletedCount += count; },
        });
        assertActive();
        await channel.complete(deletedCount);
        this.store.finishChannelClear(this.guildId, target.channelId, occurrence, deletedCount);
        this.log(`[채널 비우기] 완료 | 채널: ${target.channelId} | 삭제: ${deletedCount}개`);
      } catch (error) {
        const detail = errorMessage(error);
        this.store.finishChannelClear(this.guildId, target.channelId, occurrence, deletedCount, detail);
        this.log(`[채널 비우기] 실패 | 채널: ${target.channelId} | 삭제: ${deletedCount}개 | ${detail}`);
      }
    }
  }
}
