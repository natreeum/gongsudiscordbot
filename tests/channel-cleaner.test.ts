import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { MessageFlags, PermissionFlagsBits, ChannelType, type Guild } from 'discord.js';
import { canRunCommand, commandDefinitions } from '../src/commands.js';
import { ChannelCleaner, clearChannelMessages, messageCutoff, type ClearableChannel, type ClearMessage } from '../src/channel-cleaner.js';
import { DiscordChannelClearGateway } from '../src/channel-clear-discord.js';
import { Store } from '../src/store.js';

const guildId = '111111111111111111';
const channelId = '222222222222222222';
const nextChannel = '333333333333333333';
const cutoff = new Date('2026-11-23T20:00:00Z'); // 11/24 05:00 KST
const recentTime = new Date('2026-11-23T19:59:00Z');
const oldTime = new Date('2026-10-01T00:00:00Z');

function message(time: Date, offset = 0): ClearMessage {
  return { id: (BigInt(messageCutoff(time)) + BigInt(offset)).toString(), createdTimestamp: time.getTime() };
}

class FakeChannel implements ClearableChannel {
  messages: ClearMessage[] = [];
  singles: string[] = [];
  batches: string[][] = [];
  completions: number[] = [];
  beforeDelete: (() => void) | undefined;
  bulkError: unknown;
  deleteError: unknown;
  fetchError: unknown;
  completeError: unknown;
  async fetch(before: string): Promise<ClearMessage[]> {
    if (this.fetchError) throw this.fetchError;
    return this.messages.filter(item => BigInt(item.id) < BigInt(before))
      .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1).slice(0, 100);
  }
  async deleteOne(id: string): Promise<boolean> {
    if (this.deleteError) throw this.deleteError;
    this.singles.push(id);
    const exists = this.messages.some(item => item.id === id);
    this.messages = this.messages.filter(item => item.id !== id);
    this.beforeDelete?.();
    return exists;
  }
  async deleteMany(ids: string[]): Promise<number> {
    if (this.bulkError) throw this.bulkError;
    this.batches.push(ids);
    this.messages = this.messages.filter(item => !ids.includes(item.id));
    this.beforeDelete?.();
    return ids.length;
  }
  async complete(count: number): Promise<void> {
    if (this.completeError) throw this.completeError;
    this.completions.push(count);
  }
}

function setup(t: TestContext, environment: 'PROD' | 'DEV' = 'PROD') {
  const store = new Store(':memory:');
  const channel = new FakeChannel();
  const logs: string[] = [];
  const cleaner = new ChannelCleaner(store, guildId, { open: async () => channel }, value => logs.push(value), environment);
  t.after(async () => { await cleaner.stop(); store.close(); });
  return { store, channel, cleaner, logs };
}

test('채널 비우기 명령은 서버 소유자·관리자만 허용하고 서버 관리 권한은 거부한다', () => {
  for (const name of ['채널비우기등록', '채널비우기해제', '채널비우기목록']) {
    assert.equal(canRunCommand(name, false, false), false);
    assert.equal(canRunCommand(name, false, true), false);
    assert.equal(canRunCommand(name, false, false, true), true);
    assert.equal(canRunCommand(name, true, false), true);
    assert.equal(commandDefinitions.find(command => command.name === name)?.toJSON().default_member_permissions,
      PermissionFlagsBits.Administrator.toString());
  }
});

test('100개씩 순회하며 오래된 메시지도 삭제하고 05:00 이후 새 메시지는 보존한다', async () => {
  const channel = new FakeChannel();
  const newMessage = message(cutoff);
  channel.messages = [newMessage, ...Array.from({ length: 205 }, (_, index) => message(recentTime, index)), message(oldTime)];
  let count = 0;
  await clearChannelMessages(channel, cutoff, {
    assertActive() {}, onDeleted(value) { count += value; }, clock: () => cutoff.getTime(),
  });
  assert.equal(count, 206);
  assert.deepEqual(channel.batches.map(batch => batch.length), [100, 100, 5]);
  assert.deepEqual(channel.singles, [message(oldTime).id]);
  assert.deepEqual(channel.messages, [newMessage]);
});

test('일괄 삭제 대기 중 14일 경계에 걸린 메시지는 개별 삭제로 전환한다', async () => {
  const channel = new FakeChannel();
  channel.messages = [message(recentTime), message(recentTime, 1)];
  channel.bulkError = { code: 50034 };
  let count = 0;
  await clearChannelMessages(channel, cutoff, {
    assertActive() {}, onDeleted(value) { count += value; }, clock: () => cutoff.getTime(),
  });
  assert.equal(count, 2);
  assert.equal(channel.singles.length, 2);
});

test('삭제 중 새로 올라오는 메시지는 커서 범위 밖에 남는다', async () => {
  const channel = new FakeChannel();
  channel.messages = [message(oldTime), message(oldTime, 1)];
  const incoming = message(new Date(cutoff.getTime() + 1000));
  channel.beforeDelete = () => {
    channel.beforeDelete = undefined;
    channel.messages.push(incoming);
  };
  await clearChannelMessages(channel, cutoff, { assertActive() {}, onDeleted() {} });
  assert.deepEqual(channel.messages, [incoming]);
});

test('한국 시간 05:00에만 실행하고 당일 중복 및 해제 후 재등록 중복을 막는다', async t => {
  const { store, channel, cleaner } = setup(t);
  store.addClearChannel(guildId, channelId, cutoff.getTime() - 1000);
  channel.messages = [message(recentTime)];
  await cleaner.tick(new Date(cutoff.getTime() - 1000));
  assert.deepEqual(channel.completions, []);
  await Promise.all([cleaner.tick(cutoff), cleaner.tick(cutoff)]);
  assert.deepEqual(channel.completions, [1]);
  await cleaner.tick(new Date(cutoff.getTime() + 30_000));
  cleaner.unregister(channelId);
  store.addClearChannel(guildId, channelId, cutoff.getTime() - 1000);
  await cleaner.tick(cutoff);
  assert.deepEqual(channel.completions, [1]);
  await cleaner.tick(new Date(cutoff.getTime() + 24 * 60 * 60 * 1000));
  assert.deepEqual(channel.completions, [1, 0]);
});

test('05:00 이후 등록한 채널은 다음 날 실행하고 지난 작업은 소급하지 않는다', async t => {
  const { store, channel, cleaner } = setup(t);
  store.addClearChannel(guildId, channelId, cutoff.getTime() + 1);
  await cleaner.tick(new Date(cutoff.getTime() + 20_000));
  await cleaner.tick(new Date(cutoff.getTime() + 60_000));
  assert.deepEqual(channel.completions, []);
  await cleaner.tick(new Date(cutoff.getTime() + 24 * 60 * 60 * 1000));
  assert.deepEqual(channel.completions, [0]);
});

test('DEV는 다음 분부터 매분 실행하고 같은 분의 중복 실행을 막는다', async t => {
  const { store, channel, cleaner } = setup(t, 'DEV');
  const now = new Date('2026-11-24T03:17:30Z'); // 12:17:30 KST
  store.addClearChannel(guildId, channelId, now.getTime());
  channel.messages = [message(now)];
  await cleaner.tick(now);
  assert.deepEqual(channel.completions, []);
  await cleaner.tick(new Date('2026-11-24T03:18:00Z'));
  await cleaner.tick(new Date('2026-11-24T03:18:15Z'));
  await cleaner.tick(new Date('2026-11-24T03:18:59Z'));
  assert.deepEqual(channel.completions, [1]);
  const incoming = message(new Date('2026-11-24T03:18:45Z'));
  channel.messages.push(incoming);
  await cleaner.tick(new Date('2026-11-24T03:19:00Z'));
  assert.deepEqual(channel.completions, [1, 1]);
  assert.match(cleaner.scheduleLabel, /1분마다/);
  assert.equal(cleaner.firstRunLabel, '다음 분부터');
});

test('PROD는 DEV 실행 시각에 정리하지 않는다', async t => {
  const { store, channel, cleaner } = setup(t, 'PROD');
  store.addClearChannel(guildId, channelId, 0);
  channel.messages = [message(oldTime)];
  for (const time of ['2026-11-24T03:17:00Z', '2026-11-24T03:18:00Z', '2026-11-24T03:19:00Z']) {
    await cleaner.tick(new Date(time));
  }
  assert.deepEqual(channel.completions, []);
  assert.equal(channel.messages.length, 1);
  assert.match(cleaner.scheduleLabel, /매일 05:00/);
});

test('등록 해제로 진행 중인 작업을 중단하고 완료 안내를 보내지 않는다', async t => {
  const { store, channel, cleaner, logs } = setup(t);
  store.addClearChannel(guildId, channelId, 0);
  channel.messages = [message(oldTime), message(oldTime, 1)];
  channel.beforeDelete = () => { cleaner.unregister(channelId); };
  await cleaner.tick(cutoff);
  assert.equal(channel.singles.length, 1);
  assert.equal(channel.messages.length, 1);
  assert.deepEqual(channel.completions, []);
  assert.ok(logs.some(line => line.includes('등록 해제')));
});

test('한 채널이 실패해도 다음 채널을 정리하고 실패한 작업은 당일 재시도하지 않는다', async t => {
  const store = new Store(':memory:');
  const bad = new FakeChannel();
  bad.fetchError = new Error('권한 없음');
  const good = new FakeChannel();
  const logs: string[] = [];
  const cleaner = new ChannelCleaner(store, guildId, { open: async id => id === channelId ? bad : good }, line => logs.push(line));
  t.after(async () => { await cleaner.stop(); store.close(); });
  store.addClearChannel(guildId, channelId, 0);
  store.addClearChannel(guildId, nextChannel, 0);
  await cleaner.tick(cutoff);
  assert.deepEqual(bad.completions, []);
  assert.deepEqual(good.completions, [0]);
  bad.fetchError = undefined;
  await cleaner.tick(cutoff);
  assert.deepEqual(bad.completions, []);
  assert.ok(logs.some(line => line.includes('실패') && line.includes('권한 없음')));
});

test('완료 안내 전송 실패도 실패 이력으로 남고 성공 로그를 출력하지 않는다', async t => {
  const { store, channel, cleaner, logs } = setup(t);
  store.addClearChannel(guildId, channelId, 0);
  channel.completeError = new Error('메시지 전송 실패');
  await cleaner.tick(cutoff);
  assert.ok(logs.some(line => line.includes('실패')));
  assert.equal(logs.some(line => line.includes('[채널 비우기] 완료')), false);
  assert.equal(store.claimChannelClear(guildId, channelId, '2026-11-24T05:00'), false);
});

test('등록 전 권한 확인이 실패하면 대상 채널을 저장하지 않는다', async t => {
  const store = new Store(':memory:');
  const cleaner = new ChannelCleaner(store, guildId, { open: async () => { throw new Error('권한 없음'); } });
  t.after(async () => { await cleaner.stop(); store.close(); });
  await assert.rejects(cleaner.register(channelId), /권한 없음/);
  assert.deepEqual(store.clearChannels(guildId), []);
});

test('정상 종료하면 다음 삭제 요청을 중단한다', async t => {
  const { store, channel, cleaner } = setup(t);
  store.addClearChannel(guildId, channelId, 0);
  channel.messages = [message(oldTime), message(oldTime, 1)];
  let stopped: Promise<void> | undefined;
  channel.beforeDelete = () => { stopped = cleaner.stop(); };
  await cleaner.tick(cutoff);
  await stopped;
  assert.equal(channel.singles.length, 1);
  assert.deepEqual(channel.completions, []);
});

test('DB 재시작 후 대상과 실행 이력을 보존하고 이전 기능 테이블은 제거한다', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gongsu-clear-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'bot.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE music_tracks (id INTEGER PRIMARY KEY);
    CREATE TABLE music_settings (guild_id TEXT, channel_id TEXT, message_id TEXT);
    INSERT INTO music_settings VALUES ('${guildId}', '${channelId}', '444444444444444444');`);
  legacy.close();
  let store = new Store(path);
  assert.equal(store.retiredMessages(guildId).length, 1);
  store.addClearChannel(guildId, channelId, 0);
  store.claimChannelClear(guildId, channelId, '2026-11-24T05:00');
  store.finishChannelClear(guildId, channelId, '2026-11-24T05:00', 5);
  store.close();
  store = new Store(path);
  const channel = new FakeChannel();
  const cleaner = new ChannelCleaner(store, guildId, { open: async () => channel });
  t.after(async () => { await cleaner.stop(); store.close(); });
  assert.equal(store.clearChannels(guildId).length, 1);
  assert.equal(store.clearChannels('other-guild').length, 0);
  assert.equal(store.removeClearChannel('other-guild', channelId), false);
  await cleaner.tick(cutoff);
  assert.deepEqual(channel.completions, []);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('music_tracks', 'music_settings')").all(), []);
    assert.equal(db.prepare('SELECT deleted_count FROM clear_channel_runs').get()?.deleted_count, 5);
  } finally { db.close(); }
});

test('Discord 어댑터는 현재 봇 권한을 확인하고 완료 안내의 알림·멘션을 차단한다', async () => {
  let allowed = false;
  let sent: unknown;
  let requested: bigint[] | undefined;
  let fetchedFresh = false;
  const guild = {
    id: guildId,
    members: { fetchMe: async (options: { force: boolean }) => { fetchedFresh = options.force; return {}; } },
    channels: { fetch: async () => ({
      guildId, type: ChannelType.GuildText,
      permissionsFor: () => ({ has: (flags: bigint[]) => { requested = flags; return allowed; } }),
      messages: { delete: async () => { throw { code: 10008 }; } },
      send: async (payload: unknown) => { sent = payload; },
    }) },
  } as unknown as Guild;
  const gateway = new DiscordChannelClearGateway(guild);
  await assert.rejects(gateway.open(channelId), /권한/);
  allowed = true;
  const channel = await gateway.open(channelId);
  assert.equal(fetchedFresh, true);
  assert.ok(requested?.includes(PermissionFlagsBits.ManageMessages));
  assert.equal(await channel.deleteOne('444444444444444444'), false);
  await channel.complete(12);
  assert.deepEqual(sent, {
    content: '🧹✨ 채널 청소 끝! 반짝반짝 깨끗해졌어요 🫧 (12개 삭제)',
    allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications,
  });
});
