import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ApplicationCommandType, Client, Events, GatewayIntentBits, MessageFlags, Partials,
  type MessageReaction, type PartialMessageReaction, type PartialUser, type User,
} from 'discord.js';
import { readConfig } from './config.js';
import { commandDefinitions, handleCommand, retiredCommandNames, type CommandContext } from './commands.js';
import { errorMessage, reactionKey } from './domain.js';
import { assertChannelPermissions, DiscordPanelGateway, hasDiscordCode, sendSchedule, textChannel } from './discord.js';
import { RoleService } from './roles.js';
import { Scheduler } from './scheduler.js';
import { Store } from './store.js';
import { loadEnvironment } from './environment.js';
import { ChannelCleaner } from './channel-cleaner.js';
import { DiscordChannelClearGateway } from './channel-clear-discord.js';
import { SECRET_LETTER_BUTTON, SECRET_LETTER_MODAL, SecretLetterService, secretLetterError } from './secret-letters.js';
import { DiscordSecretLetterGateway, handleSecretLetter } from './secret-letter-discord.js';

const info = (message: string): void => console.log(`[${new Date().toISOString()}] ${message}`);
const log = (message: string): void => console.error(`[${new Date().toISOString()}] ${message}`);

function beginInitializationStep(name: string): () => void {
  const startedAt = performance.now();
  info(`[초기화] ${name} 시작`);
  return () => info(`[초기화] ${name} 완료 (${Math.round(performance.now() - startedAt)}ms)`);
}

async function main(): Promise<void> {
  const startedAt = performance.now();
  info('[초기화] 봇 시작');
  const finishConfig = beginInitializationStep('환경 변수 로드');
  const environment = loadEnvironment();
  info(`[초기화] 실행 환경: ${environment.environment} | 환경 파일: ${environment.envFile}`);
  const config = readConfig();
  finishConfig();

  const finishDatabase = beginInitializationStep('SQLite DB 초기화');
  const dataDirectory = resolve('data');
  mkdirSync(dataDirectory, { recursive: true });
  const store = new Store(resolve(dataDirectory, environment.databaseFile));
  info(`[초기화] DB: ${resolve(dataDirectory, environment.databaseFile)}`);
  finishDatabase();

  const finishClient = beginInitializationStep('Discord 클라이언트 생성');
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMessageReactions],
    // Old messages and uncached users must still emit reaction removal events after restart.
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
    allowedMentions: { parse: [] },
  });
  finishClient();

  let context: CommandContext | undefined;
  let roles: RoleService | undefined;
  let scheduler: Scheduler | undefined;
  let cleaner: ChannelCleaner | undefined;
  let letters: SecretLetterService | undefined;
  let repairTimer: NodeJS.Timeout | undefined;
  let startup: Promise<void> | undefined;
  let closing = false;
  const commandsInFlight = new Set<Promise<void>>();

  async function shutdown(exitCode = 0): Promise<void> {
    if (closing) return;
    closing = true;
    process.exitCode = exitCode;
    if (repairTimer) clearInterval(repairTimer);
    const deadline = setTimeout(() => process.exit(exitCode), 15_000);
    deadline.unref();
    try {
      await startup?.catch(() => undefined);
      await Promise.all([scheduler?.stop(), cleaner?.stop()]);
      await Promise.allSettled(commandsInFlight);
      await roles?.idle();
      await letters?.idle();
      await client.destroy();
      store.close();
      info('봇을 종료했습니다.');
    } catch (error) {
      log(`종료 처리 실패: ${errorMessage(error)}`);
      process.exitCode = 1;
    } finally {
      clearTimeout(deadline);
    }
  }

  async function initialize(readyClient: Client<true>): Promise<void> {
    const finishChannels = beginInitializationStep('스케줄·역할 채널 조회');
    const [scheduleChannel, roleChannel] = await Promise.all([
      textChannel(readyClient, config.scheduleChannelId),
      textChannel(readyClient, config.roleChannelId),
    ]);
    if (scheduleChannel.guildId !== roleChannel.guildId) throw new Error('두 채널은 같은 서버에 있어야 합니다.');
    finishChannels();

    const finishPermissions = beginInitializationStep('봇 권한 확인');
    await Promise.all([
      assertChannelPermissions(scheduleChannel, false),
      assertChannelPermissions(roleChannel, true),
    ]);
    finishPermissions();
    if (closing) return;

    const guild = roleChannel.guild;
    const finishCommands = beginInitializationStep(`슬래시 명령어 ${commandDefinitions.length}개 등록`);
    // Upsert only this bot's commands; do not bulk-delete unrelated commands.
    await Promise.all(commandDefinitions.map(definition => guild.commands.create(definition.toJSON())));
    finishCommands();
    const finishLegacyCommands = beginInitializationStep('폐기된 명령어·안내 메시지 정리');
    const registered = await guild.commands.fetch();
    await Promise.all(registered.filter(command => command.type === ApplicationCommandType.ChatInput
      && retiredCommandNames.has(command.name)).map(command => command.delete()));
    for (const retired of store.retiredMessages(guild.id)) {
      try {
        const channel = await guild.channels.fetch(retired.channelId, { force: true });
        if (channel?.isTextBased() && channel.guildId === guild.id) {
          const message = await channel.messages.fetch(retired.messageId);
          if (message.author.id === readyClient.user.id) await message.delete();
        }
        store.forgetRetiredMessage(retired.messageId);
      } catch (error) {
        if (hasDiscordCode(error, 10003, 10008)) store.forgetRetiredMessage(retired.messageId);
        else log(`폐기된 안내 메시지 정리 실패 (다음 시작 시 재시도): ${errorMessage(error)}`);
      }
    }
    finishLegacyCommands();
    if (closing) return;

    const finishPanel = beginInitializationStep('역할 안내 메시지 동기화');
    roles = new RoleService(store, guild.id, roleChannel.id, new DiscordPanelGateway(readyClient, roleChannel), log);
    const protectedChannels = new Set(config.secretLetters
      ? [config.secretLetters.channelId, config.secretLetters.adminsChannelId] : []);
    cleaner = new ChannelCleaner(store, guild.id, new DiscordChannelClearGateway(guild), info, environment.environment, protectedChannels);
    context = { store, roles, guild, scheduleChannel, cleaner };
    let panelReady = false;
    try {
      await roles.ensurePanel();
      panelReady = true;
      finishPanel();
    }
    catch (error) { log(`역할 안내 메시지 초기화 실패 (자동 재시도 예정): ${errorMessage(error)}`); }
    if (closing) return;

    if (config.secretLetters) {
      const finishLetters = beginInitializationStep('비밀 편지 채널 권한 확인 및 안내 메시지 동기화');
      const { channelId, adminsChannelId } = config.secretLetters;
      letters = new SecretLetterService(store, guild.id, channelId, adminsChannelId,
        new DiscordSecretLetterGateway(guild, channelId, adminsChannelId), info);
      letters.recoverInterrupted();
      try {
        await letters.ensurePanel();
        finishLetters();
      } catch (error) { log(`비밀 편지 초기화 실패 (30초마다 재시도): ${secretLetterError(error)}`); }
      for (const target of store.clearChannels(guild.id)) {
        if (protectedChannels.has(target.channelId)) info(`[채널 비우기] 비밀 편지 보호로 실행 제외 | 채널: ${target.channelId}`);
      }
    } else info('[초기화] 비밀 편지: 비활성화 (환경 변수 미설정)');
    if (closing) return;

    const finishRepair = beginInitializationStep('역할·비밀 편지 안내 메시지 복구 타이머 설정 (30초 간격)');
    let repairing = false;
    repairTimer = setInterval(() => {
      if (closing || repairing || !roles) return;
      repairing = true;
      void Promise.all([
        roles.ensurePanel().catch(error => log(`역할 안내 메시지 복구 실패: ${errorMessage(error)}`)),
        letters?.ensurePanel().catch(error => log(`비밀 편지 안내 메시지 복구 실패: ${secretLetterError(error)}`)),
      ])
        .finally(() => { repairing = false; });
    }, 30_000);
    finishRepair();

    const finishScheduler = beginInitializationStep('스케줄러 설정 (15초 간격)');
    scheduler = new Scheduler(store, guild.id, async schedule => {
      if (!readyClient.isReady()) throw new Error('Discord 연결이 준비되지 않았습니다.');
      await sendSchedule(scheduleChannel, schedule);
    }, log);
    scheduler.start();
    finishScheduler();

    const finishCleaner = beginInitializationStep(`채널 비우기 스케줄러 설정 (${cleaner.scheduleLabel})`);
    cleaner.start();
    info(`[채널 비우기] 등록 채널: ${store.clearChannels(guild.id).length}개`);
    finishCleaner();

    const panelStatus = panelReady ? '동기화 완료' : '복구 대기 (30초 간격)';
    const letterStatus = letters ? letters.ready ? '동기화 완료' : '복구 대기 (30초 간격)' : '비활성화';
    info(`${readyClient.user.tag} 준비 완료 | 환경: ${environment.environment} | 서버: ${guild.name} | 시간대: Asia/Seoul | 역할 안내 메시지: ${panelStatus} | 비밀 편지: ${letterStatus} | 채널 비우기: ${cleaner.scheduleLabel} | 초기화 소요: ${Math.round(performance.now() - startedAt)}ms`);
  }

  client.once(Events.ClientReady, readyClient => {
    if (closing) return;
    finishLogin();
    startup = initialize(readyClient);
    void startup.catch(error => {
      log(`초기화 실패: ${errorMessage(error)}`);
      void shutdown(1);
    });
  });

  client.on(Events.InteractionCreate, interaction => {
    if (closing) return;
    if ((interaction.isButton() && interaction.customId === SECRET_LETTER_BUTTON)
      || (interaction.isModalSubmit() && interaction.customId === SECRET_LETTER_MODAL)) {
      const pending = handleSecretLetter(interaction, letters, log)
        .catch(error => log(`[비밀 편지] 처리 실패 | ${secretLetterError(error)}`));
      commandsInFlight.add(pending);
      void pending.finally(() => commandsInFlight.delete(pending));
      return;
    }
    if (!interaction.isChatInputCommand()) return;
    if (!context) {
      void interaction.reply({ content: '봇 초기화 중입니다. 잠시 후 다시 시도하세요.', flags: MessageFlags.Ephemeral })
        .catch(error => log(`초기화 안내 실패: ${errorMessage(error)}`));
      return;
    }
    const pending = handleCommand(interaction, context)
      .catch(error => log(`인터랙션 처리 실패: ${errorMessage(error)}`));
    commandsInFlight.add(pending);
    void pending.finally(() => commandsInFlight.delete(pending));
  });

  function reaction(reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser, added: boolean): void {
    if (closing || !roles || user.id === client.user?.id || user.bot) return;
    // IDs and emoji metadata are available on partials: no message fetch is required here.
    void roles.handleReaction({
      guildId: reaction.message.guildId,
      channelId: reaction.message.channelId,
      messageId: reaction.message.id,
      userId: user.id,
      emojiKey: reactionKey(reaction.emoji),
      added,
    }).catch(error => log(`역할 ${added ? '부여' : '제거'} 실패 (사용자 ${user.id}): ${errorMessage(error)}`));
  }

  client.on(Events.MessageReactionAdd, (value, user) => reaction(value, user, true));
  client.on(Events.MessageReactionRemove, (value, user) => reaction(value, user, false));

  function deletedMessage(id: string, guildId: string | null): void {
    if (closing || !guildId) return;
    if (letters && store.secretLetterPanel(guildId)?.messageId === id) {
      void letters.ensurePanel().catch(error => log(`삭제된 비밀 편지 안내 메시지 복구 실패: ${secretLetterError(error)}`));
    }
    if (!roles) return;
    const panel = store.panel(guildId);
    // Ignore our own deletion when moving the panel to another configured channel.
    if (!panel || panel.dirty || panel.messageId !== id) return;
    store.markPanelDirty(guildId);
    void roles.ensurePanel().catch(error => log(`삭제된 안내 메시지 복구 실패: ${errorMessage(error)}`));
  }
  client.on(Events.MessageDelete, message => deletedMessage(message.id, message.guildId));
  client.on(Events.MessageBulkDelete, messages => {
    for (const message of messages.values()) deletedMessage(message.id, message.guildId);
  });
  client.on(Events.Error, error => log(`Discord 오류: ${errorMessage(error)}`));
  client.on(Events.Warn, warning => log(`Discord 경고: ${warning}`));
  client.on(Events.ShardError, error => log(`Discord 연결 오류: ${errorMessage(error)}`));
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });

  const finishLogin = beginInitializationStep('Discord 로그인 및 Gateway 연결');
  try { await client.login(config.token); }
  catch (error) {
    log(`Discord 로그인 실패: ${errorMessage(error)}`);
    await shutdown(1);
  }
}

void main().catch(error => {
  log(`실행 실패: ${errorMessage(error)}`);
  process.exitCode = 1;
});
