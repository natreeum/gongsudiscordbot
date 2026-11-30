import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  ChannelType, Collection, ComponentType, MessageFlags, OverwriteType, PermissionFlagsBits, PermissionsBitField,
  type Guild, type Message, type ModalSubmitInteraction,
} from 'discord.js';
import { readConfig } from '../src/config.js';
import { Store, type SecretLetterPanel } from '../src/store.js';
import {
  SECRET_LETTER_BUTTON, SECRET_LETTER_MODAL, SecretLetterService, secretLetterError,
  type AnonymousLetter, type SecretLetterGateway,
} from '../src/secret-letters.js';
import {
  anonymousLetterPayload, DiscordSecretLetterGateway, handleSecretLetter, secretLetterModal, secretLetterPanelPayload,
} from '../src/secret-letter-discord.js';
import { ChannelCleaner } from '../src/channel-cleaner.js';

const guildId = '111111111111111111';
const inboxId = '222222222222222222';
const adminsId = '333333333333333333';
const authorId = '444444444444444444';
const botId = '555555555555555555';
const panelId = '666666666666666666';
const now = Date.parse('2026-11-30T06:30:00Z');

class Gateway implements SecretLetterGateway {
  panels: (SecretLetterPanel | null)[] = [];
  letters: AnonymousLetter[] = [];
  panelId = panelId;
  validationError: unknown;
  sendError: unknown;
  sendWait: Promise<void> | undefined;
  async validate() { if (this.validationError) throw this.validationError; }
  async syncPanel(previous: SecretLetterPanel | null) { this.panels.push(previous); return this.panelId; }
  async send(letter: AnonymousLetter) {
    this.letters.push(letter);
    await this.sendWait;
    if (this.sendError) throw this.sendError;
    return '777777777777777777';
  }
}

function setup(t: TestContext) {
  const store = new Store(':memory:');
  const gateway = new Gateway();
  const logs: string[] = [];
  const service = new SecretLetterService(store, guildId, inboxId, adminsId, gateway, line => logs.push(line));
  t.after(async () => { await service.idle(); store.close(); });
  return { store, gateway, logs, service };
}

test('비밀 편지 설정은 두 값을 함께 요구하며 다른 기능의 채널과 분리한다', () => {
  const base = { DISCORD_BOT_TOKEN: 'test', SCHEDULE_ALERT_CHANNEL_ID: '888888888888888888', ROLE_EMOJI_CHANNEL_ID: '999999999999999999' };
  assert.equal(readConfig(base).secretLetters, undefined);
  assert.throws(() => readConfig({ ...base, SECRET_LETTER_CHANNEL_ID: inboxId }), /ADMINS_CHANNEL_ID/);
  assert.throws(() => readConfig({ ...base, ADMINS_CHANNEL_ID: adminsId }), /SECRET_LETTER_CHANNEL_ID/);
  const input = { ...base, SECRET_LETTER_CHANNEL_ID: inboxId, ADMINS_CHANNEL_ID: adminsId };
  assert.deepEqual(readConfig(input).secretLetters, { channelId: inboxId, adminsChannelId: adminsId });
  assert.throws(() => readConfig({ ...input, ADMINS_CHANNEL_ID: inboxId }), /분리/);
  assert.throws(() => readConfig({ ...input, SECRET_LETTER_CHANNEL_ID: base.ROLE_EMOJI_CHANNEL_ID }), /분리/);
});

test('작성자 매핑은 DB에만 남기고 전송 객체·로그에는 포함하지 않는다', async t => {
  const { service, store, gateway, logs } = setup(t);
  const letter = await service.submit('interaction-1', authorId, '  비밀 내용 @everyone  ', now);
  assert.equal(letter.status, 'sent');
  assert.equal(letter.authorId, authorId);
  assert.equal(store.secretLetter(guildId, 'interaction-1')?.content, '비밀 내용 @everyone');
  assert.deepEqual(Object.keys(gateway.letters[0]!).sort(), ['content', 'createdAt', 'id', 'interactionId']);
  const payload = anonymousLetterPayload(gateway.letters[0]!);
  assert.equal(JSON.stringify(payload).includes(authorId), false);
  assert.deepEqual(payload.allowedMentions, { parse: [], users: [], roles: [], repliedUser: false });
  assert.equal(payload.enforceNonce, true);
  assert.equal(logs.join().includes('비밀 내용'), false);
  assert.equal(logs.join().includes(authorId), false);
});

test('동일 제출과 동시 제출은 한 번만 전송하고 사용자별 쿨다운을 DB에서 검사한다', async t => {
  const { service, gateway } = setup(t);
  let release!: () => void;
  gateway.sendWait = new Promise(resolve => { release = resolve; });
  const first = service.submit('same', authorId, '첫 편지', now);
  const duplicate = await service.submit('same', authorId, '첫 편지', now);
  assert.equal(duplicate.status, 'pending');
  await assert.rejects(service.submit('another', authorId, '두 번째', now + 59_999), /60초/);
  release();
  await first;
  assert.equal((await service.submit('same', authorId, '첫 편지', now + 1)).status, 'sent');
  assert.equal(gateway.letters.length, 1);
  await service.submit('another', authorId, '두 번째', now + 60_000);
  assert.equal(gateway.letters.length, 2);
});

test('공백과 길이 초과는 저장하지 않고 서로 다른 작성자는 독립적으로 접수한다', async t => {
  const { store, service } = setup(t);
  for (const value of [' \n ', 'x'.repeat(4001)]) {
    await assert.rejects(service.submit('invalid', authorId, value, now), /1~4000/);
    assert.equal(store.secretLetter(guildId, 'invalid'), null);
  }
  await service.submit('valid', authorId, 'x'.repeat(4000), now);
  await service.submit('other-user', 'other', '편지', now);
  await assert.rejects(service.submit('valid', 'other', '편지', now), /유효하지 않은/);
});

test('확정 거절과 불명확한 전송 오류를 구분하며 비밀 오류 본문을 로그에서 제거한다', async t => {
  const { service, gateway, logs } = setup(t);
  gateway.sendError = Object.assign(new Error(`SECRET_BODY ${authorId}`), { status: 403, code: 50013 });
  assert.equal((await service.submit('rejected', authorId, 'SECRET_BODY', now)).status, 'failed');
  gateway.sendError = new Error(`SECRET_BODY ${authorId}`);
  assert.equal((await service.submit('unknown', authorId, 'SECRET_BODY', now + 60_000)).status, 'unknown');
  await service.submit('unknown', authorId, 'SECRET_BODY', now + 60_001);
  assert.equal(gateway.letters.length, 2);
  assert.equal(logs.join().includes('SECRET_BODY'), false);
  assert.equal(logs.join().includes(authorId), false);
  assert.equal(secretLetterError(gateway.sendError).includes('SECRET_BODY'), false);
});

test('권한 점검 실패 시 내용은 보존하되 관리자 채널로 보내지 않는다', async t => {
  const { service, gateway, store } = setup(t);
  gateway.validationError = new Error('private error');
  assert.equal((await service.submit('permissions', authorId, '보존할 내용', now)).status, 'failed');
  assert.equal(gateway.letters.length, 0);
  assert.equal(store.secretLetter(guildId, 'permissions')?.content, '보존할 내용');
});

test('재시작 후 편지·쿨다운·패널을 보존하고 전송 중이던 기록은 자동 재전송하지 않는다', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gongsu-secret-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'bot.sqlite');
  let store = new Store(file);
  store.reserveSecretLetter({ guildId, interactionId: 'pending', authorId, content: '재시작', createdAt: now, adminsChannelId: adminsId });
  store.saveSecretLetterPanel({ guildId, channelId: inboxId, messageId: panelId });
  store.close();
  store = new Store(file);
  t.after(() => store.close());
  const gateway = new Gateway();
  const service = new SecretLetterService(store, guildId, inboxId, adminsId, gateway, () => {});
  service.recoverInterrupted();
  assert.equal((await service.submit('pending', authorId, '재시작', now)).status, 'unknown');
  await assert.rejects(service.submit('new', authorId, '새 편지', now + 1), /60초/);
  await service.ensurePanel();
  assert.equal(gateway.panels[0]?.messageId, panelId);
  assert.equal(gateway.letters.length, 0);
});

test('패널 복구와 채널 이동 후에는 현재 서버·채널·메시지만 인정한다', async t => {
  const { service, gateway, store } = setup(t);
  store.saveSecretLetterPanel({ guildId, channelId: 'old-channel', messageId: 'old-message' });
  await service.ensurePanel();
  assert.equal(gateway.panels[0]?.channelId, 'old-channel');
  assert.equal(service.isPanel(guildId, inboxId, panelId), true);
  assert.equal(service.isPanel('wrong', inboxId, panelId), false);
  assert.equal(service.isPanel(guildId, 'wrong', panelId), false);
  gateway.panelId = 'new-panel';
  await service.ensurePanel();
  assert.equal(service.isPanel(guildId, inboxId, panelId), false);
  assert.equal(service.isPanel(guildId, inboxId, 'new-panel'), true);
  gateway.validationError = new Error('permissions');
  await assert.rejects(service.ensurePanel());
  assert.equal(service.ready, false);
});

test('모달은 SDK 검증을 통과하고 익명성 안내와 길이 제한을 포함한다', () => {
  const modal = secretLetterModal().toJSON();
  assert.equal(modal.custom_id, SECRET_LETTER_MODAL);
  assert.ok(JSON.stringify(modal).includes('4000'));
  assert.ok(JSON.stringify(modal).includes('법적 문제'));
  const panel = secretLetterPanelPayload();
  assert.equal(panel.components[0]!.toJSON().components.length, 1);
  assert.equal(panel.content, '');
  assert.ok(panel.embeds[0]!.toJSON().description?.includes('작성자 계정을 확인'));
});

test('모달 응답은 먼저 비공개로 예약하고 전달 완료에만 성공을 표시한다', async t => {
  const { service, gateway } = setup(t);
  await service.ensurePanel();
  const responses: unknown[] = [];
  const interaction = {
    guildId, channelId: inboxId, message: { id: panelId }, user: { id: authorId, bot: false }, id: 'submit',
    deferred: false, replied: false, isButton: () => false,
    fields: { getTextInputValue: () => '비밀 본문' },
    async deferReply(options: unknown) { responses.push(options); this.deferred = true; assert.equal(gateway.letters.length, 0); },
    async editReply(options: unknown) { responses.push(options); },
  };
  await handleSecretLetter(interaction as unknown as ModalSubmitInteraction, service, () => {});
  assert.deepEqual(responses[0], { flags: MessageFlags.Ephemeral });
  assert.ok(JSON.stringify(responses[1]).includes('전달됐어요'));
  assert.equal(JSON.stringify(responses).includes('비밀 본문'), false);
});

test('보호 채널의 신규 청소 등록과 과거 등록의 실행을 모두 차단한다', async t => {
  const store = new Store(':memory:');
  const cleaner = new ChannelCleaner(store, guildId, { async open() { throw new Error('보호 채널에 접근하면 안 됨'); } },
    () => {}, 'DEV', new Set([inboxId, adminsId]));
  t.after(async () => { await cleaner.stop(); store.close(); });
  for (const id of [inboxId, adminsId]) {
    await assert.rejects(cleaner.register(id), /자동으로 비울 수 없습니다/);
    store.addClearChannel(guildId, id, now - 60_000);
    assert.equal(cleaner.isProtected(id), true);
  }
  await cleaner.tick(new Date(now));
  assert.equal(store.clearChannels(guildId).length, 2);
});

function discordFixture() {
  const flags = PermissionFlagsBits;
  const everyone = { id: guildId, permissions: new PermissionsBitField() };
  const normal = { id: 'normal', permissions: new PermissionsBitField() };
  const admin = { id: 'admin', permissions: new PermissionsBitField(flags.Administrator) };
  const botRole = { id: 'bot-role', tags: { botId }, permissions: new PermissionsBitField() };
  const roles = new Collection([everyone, normal, admin, botRole].map(role => [role.id, role]));
  const inboxPermissions = new Map<string, bigint>();
  const adminPermissions = new Map<string, bigint>();
  const messages = new Collection<string, Message>();
  const deleted: string[] = [];
  let edits = 0;
  let sends = 0;
  function message(id: string, own = true, panel = true): Message {
    const payload = secretLetterPanelPayload();
    const value = {
      id, author: { id: own ? botId : authorId }, content: payload.content,
      embeds: payload.embeds.map(embed => ({ ...embed.toJSON(), fields: embed.toJSON().fields ?? [] })),
      components: panel ? [{ type: ComponentType.ActionRow, components: [{
        type: ComponentType.Button, customId: SECRET_LETTER_BUTTON, label: '편지 보내기',
        style: 1, disabled: false, emoji: { name: '💌' },
      }] }] : [],
      async edit(updated: ReturnType<typeof secretLetterPanelPayload>) {
        edits++;
        value.content = updated.content;
        value.embeds = updated.embeds.map(embed => ({ ...embed.toJSON(), fields: embed.toJSON().fields ?? [] }));
        return value;
      },
      async delete() { deleted.push(id); messages.delete(id); },
    };
    return value as unknown as Message;
  }
  function channel(id: string, permissions: Map<string, bigint>) {
    return {
      id, guildId, type: ChannelType.GuildText,
      permissionsFor(target: { id: string }) {
        return new PermissionsBitField(target.id === botId ? flags.Administrator : permissions.get(target.id) ?? 0n);
      },
      permissionOverwrites: { cache: new Collection<string, { id: string; type: OverwriteType; allow: PermissionsBitField }>() },
      messages: { async fetch(options: { message?: string }) {
        if (options.message) {
          const found = messages.get(options.message);
          if (!found) throw { code: 10008 };
          return found;
        }
        return new Collection(messages);
      } },
      async send() { sends++; const created = message(panelId); messages.set(created.id, created); return created; },
    };
  }
  const inbox = channel(inboxId, inboxPermissions);
  const admins = channel(adminsId, adminPermissions);
  const guild = {
    id: guildId, ownerId: 'owner', client: { user: { id: botId } },
    channels: { async fetch(id: string) { return id === inboxId ? inbox : id === adminsId ? admins : null; } },
    roles: { async fetch() { return roles; } },
    members: { async fetchMe() { return { id: botId }; }, async fetch() { return { id: authorId, permissions: new PermissionsBitField() }; } },
    async fetch() { return guild; },
  };
  const gateway = new DiscordSecretLetterGateway(guild as unknown as Guild, inboxId, adminsId);
  return { gateway, inboxPermissions, adminPermissions, inbox, admins, messages, message, deleted,
    counts: () => ({ sends, edits }) };
}

test('일반 역할·사용자의 쓰기 예외와 관리자 채널 보기 예외를 차단한다', async () => {
  const fixture = discordFixture();
  await fixture.gateway.validate();
  fixture.inboxPermissions.set('normal', PermissionFlagsBits.CreatePublicThreads);
  await assert.rejects(fixture.gateway.validate(), /스레드/);
  fixture.inboxPermissions.clear();
  fixture.adminPermissions.set(guildId, PermissionFlagsBits.ViewChannel);
  await assert.rejects(fixture.gateway.validate(), /Administrator/);
  fixture.adminPermissions.clear();
  fixture.adminPermissions.set('normal', PermissionFlagsBits.ViewChannel);
  await assert.rejects(fixture.gateway.validate(), /Administrator/);
  fixture.adminPermissions.clear();
  fixture.admins.permissionOverwrites.cache.set(authorId, {
    id: authorId, type: OverwriteType.Member, allow: new PermissionsBitField(PermissionFlagsBits.ViewChannel),
  });
  await assert.rejects(fixture.gateway.validate(), /사용자별 권한/);
});

test('기존 안내를 Embed로 수정하고 자체 중복만 삭제하며 재점검 때 다시 수정하지 않는다', async () => {
  const fixture = discordFixture();
  fixture.messages.set(panelId, Object.assign(fixture.message(panelId), { content: '기존 일반 텍스트 안내', embeds: [] }));
  fixture.messages.set('777777777777777777', fixture.message('777777777777777777'));
  fixture.messages.set('888888888888888888', fixture.message('888888888888888888', false, false));
  const id = await fixture.gateway.syncPanel(null);
  assert.equal(id, panelId);
  assert.deepEqual(fixture.deleted, ['777777777777777777']);
  assert.equal(fixture.messages.size, 2);
  assert.equal(fixture.messages.get(panelId)?.content, '');
  assert.equal(fixture.messages.get(panelId)?.embeds[0]?.title, '💌 비밀 편지함');
  await fixture.gateway.syncPanel({ guildId, channelId: inboxId, messageId: id });
  assert.deepEqual(fixture.counts(), { sends: 0, edits: 1 });
  fixture.messages.delete(panelId);
  await fixture.gateway.syncPanel({ guildId, channelId: inboxId, messageId: id });
  assert.equal(fixture.counts().sends, 1);
});

test('이전 채널이 삭제되어도 새 채널에서 안내를 복구한다', async () => {
  const fixture = discordFixture();
  assert.equal(await fixture.gateway.syncPanel({ guildId, channelId: 'deleted-channel', messageId: 'old' }), panelId);
});
