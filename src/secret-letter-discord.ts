import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ComponentType, EmbedBuilder, LabelBuilder,
  MessageFlags, ModalBuilder, OverwriteType, PermissionFlagsBits, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type Guild, type Message, type MessageCreateOptions, type ModalSubmitInteraction,
  type TextChannel,
} from 'discord.js';
import { hasDiscordCode } from './discord.js';
import { scheduleMinute, UserError } from './domain.js';
import {
  SECRET_LETTER_BUTTON, SECRET_LETTER_INPUT, SECRET_LETTER_MAX_LENGTH, SECRET_LETTER_MODAL, SECRET_LETTER_NOTICE,
  SecretLetterService, secretLetterError, secretLetterReceipt, type AnonymousLetter, type SecretLetterGateway,
} from './secret-letters.js';
import type { SecretLetterPanel } from './store.js';

const writingPermissions = [PermissionFlagsBits.SendMessages, PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.SendMessagesInThreads];

export function secretLetterPanelPayload() {
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(0xF2A9C0).setTitle('💌 비밀 편지함')
      .setDescription(['관리자에게 전하고 싶은 이야기를 남겨주세요.', '', SECRET_LETTER_NOTICE,
        '', '아래 버튼으로 편지를 작성해주세요.'].join('\n'))
      .setFooter({ text: '내용 1~4,000자 · 전송 간격 60초' })],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(SECRET_LETTER_BUTTON).setLabel('편지 보내기').setEmoji('💌').setStyle(ButtonStyle.Primary),
    )],
    allowedMentions: { parse: [] as never[] },
  };
}

export function secretLetterModal(): ModalBuilder {
  return new ModalBuilder().setCustomId(SECRET_LETTER_MODAL).setTitle('💌 비밀 편지 보내기')
    .addLabelComponents(new LabelBuilder().setLabel('관리자에게 전할 내용')
      .setDescription('작성자 정보는 공개되지 않지만, 법적 문제 발생 시 봇 관리자가 계정을 확인할 수 있습니다.')
      .setTextInputComponent(new TextInputBuilder().setCustomId(SECRET_LETTER_INPUT)
        .setStyle(TextInputStyle.Paragraph).setRequired(true).setMinLength(1).setMaxLength(SECRET_LETTER_MAX_LENGTH)));
}

export function anonymousLetterPayload(letter: AnonymousLetter): MessageCreateOptions {
  const time = scheduleMinute(new Date(letter.createdAt)).occurrence.replace('T', ' ');
  return {
    embeds: [new EmbedBuilder().setTitle(`💌 비밀 편지 #${letter.id}`).setDescription(letter.content)
      .setFooter({ text: `접수 시각: ${time} (Asia/Seoul)` })],
    allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
    nonce: letter.interactionId,
    enforceNonce: true,
  };
}

export class DiscordSecretLetterGateway implements SecretLetterGateway {
  constructor(private readonly guild: Guild, private readonly channelId: string, private readonly adminsChannelId: string) {}

  private async channel(id: string): Promise<TextChannel> {
    const channel = await this.guild.channels.fetch(id, { force: true });
    if (!channel || channel.guildId !== this.guild.id || channel.type !== ChannelType.GuildText) {
      throw new UserError('비밀 편지 채널은 설정된 서버의 일반 텍스트 채널이어야 합니다.');
    }
    return channel;
  }

  async validate(): Promise<void> {
    const [inbox, admins, bot, roles] = await Promise.all([
      this.channel(this.channelId), this.channel(this.adminsChannelId),
      this.guild.members.fetchMe({ force: true }), this.guild.roles.fetch(), this.guild.fetch(),
    ]);
    for (const channel of [inbox, admins]) {
      const required = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.EmbedLinks];
      if (!channel.permissionsFor(bot)?.has(required)) {
        throw new UserError(`비밀 편지 채널 ${channel.id}의 봇 보기·기록 읽기·메시지 전송·링크 첨부 권한을 확인하세요.`);
      }
    }
    // @everyone denies alone are insufficient: role/member allows override them.
    for (const role of roles.values()) {
      if (role.permissions.has(PermissionFlagsBits.Administrator) || role.tags?.botId === bot.id) continue;
      if (inbox.permissionsFor(role)?.any(writingPermissions)) {
        throw new UserError('비밀 편지 접수 채널에서 일반 역할의 메시지 전송·스레드 생성·스레드 내 전송을 차단하세요.');
      }
      if (admins.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel)) {
        throw new UserError('관리자 수신 채널은 Administrator 권한이 있는 역할과 이 봇만 볼 수 있도록 설정하세요.');
      }
    }
    for (const channel of [inbox, admins]) {
      for (const overwrite of channel.permissionOverwrites.cache.values()) {
        if (overwrite.type !== OverwriteType.Member || overwrite.id === bot.id) continue;
        const relevant = channel.id === inbox.id ? overwrite.allow.any(writingPermissions)
          : overwrite.allow.has(PermissionFlagsBits.ViewChannel);
        if (!relevant) continue;
        const member = await this.guild.members.fetch({ user: overwrite.id, force: true }).catch(error => {
          if (hasDiscordCode(error, 10007, 10013)) return null;
          throw error;
        });
        if (member && member.id !== this.guild.ownerId && !member.permissions.has(PermissionFlagsBits.Administrator)) {
          throw new UserError('비밀 편지 채널의 사용자별 권한 예외를 제거하세요. 접수 채널 쓰기와 관리자 채널 보기는 관리자·봇만 허용합니다.');
        }
      }
    }
  }

  private isPanel(message: Message): boolean {
    return message.author.id === this.guild.client.user.id && message.components.some(row =>
      row.type === ComponentType.ActionRow && row.components.some(component =>
        component.type === ComponentType.Button && component.customId === SECRET_LETTER_BUTTON));
  }

  private async delete(message: Message): Promise<void> {
    try { await message.delete(); }
    catch (error) { if (!hasDiscordCode(error, 10008)) throw error; }
  }

  async syncPanel(previous: SecretLetterPanel | null): Promise<string> {
    if (previous && previous.channelId !== this.channelId) {
      try {
        const old = await this.guild.channels.fetch(previous.channelId, { force: true });
        if (old?.type === ChannelType.GuildText) {
          const message = await old.messages.fetch({ message: previous.messageId, force: true });
          if (message.author.id === this.guild.client.user.id) await this.delete(message);
        }
      } catch (error) { if (!hasDiscordCode(error, 10003, 10008)) throw error; }
    }
    const channel = await this.channel(this.channelId);
    const panels: Message[] = [];
    let before: string | undefined;
    // Recover a send whose DB checkpoint was interrupted; remove only this bot's duplicate panels.
    for (;;) {
      const messages = await channel.messages.fetch({ limit: 100, before, cache: false });
      for (const message of messages.values()) {
        if (this.isPanel(message) || (previous?.channelId === channel.id && message.id === previous.messageId
          && message.author.id === this.guild.client.user.id)) panels.push(message);
      }
      if (messages.size < 100) break;
      before = messages.reduce((minimum, message) => BigInt(message.id) < BigInt(minimum) ? message.id : minimum, messages.first()!.id);
    }
    const panel = panels.find(message => message.id === previous?.messageId) ?? panels[0];
    for (const duplicate of panels) if (duplicate.id !== panel?.id) await this.delete(duplicate);
    const payload = secretLetterPanelPayload();
    if (panel) {
      const row = panel.components[0];
      const button = row?.type === ComponentType.ActionRow ? row.components[0] : undefined;
      const sameComponents = panel.components.length === 1 && row?.type === ComponentType.ActionRow
        && row.components.length === 1 && button?.type === ComponentType.Button
        && button.customId === SECRET_LETTER_BUTTON && button.label === '편지 보내기'
        && button.style === ButtonStyle.Primary && !button.disabled && button.emoji?.name === '💌';
      const current = panel.embeds[0];
      const expected = payload.embeds[0]!.toJSON();
      const sameEmbed = panel.embeds.length === 1 && current !== undefined && current.title === expected.title
        && current.description === expected.description && current.color === expected.color
        && current.footer?.text === expected.footer?.text && !current.footer?.iconURL
        && !current.fields.length && !current.author && !current.image && !current.thumbnail
        && !current.url && !current.timestamp;
      if (panel.content !== payload.content || !sameComponents || !sameEmbed) await panel.edit(payload);
      return panel.id;
    }
    return (await channel.send({ ...payload, flags: MessageFlags.SuppressNotifications })).id;
  }

  async send(letter: AnonymousLetter): Promise<string> {
    return (await (await this.channel(this.adminsChannelId)).send(anonymousLetterPayload(letter))).id;
  }
}

export async function handleSecretLetter(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  service: SecretLetterService | undefined,
  log: (message: string) => void,
): Promise<void> {
  try {
    if (!service) throw new UserError('비밀 편지 기능이 비활성화되어 있거나 초기화 중입니다.');
    if (!service.isPanel(interaction.guildId, interaction.channelId, interaction.message?.id) || interaction.user.bot) {
      throw new UserError('현재 비밀 편지 안내 메시지에서 다시 작성해주세요.');
    }
    if (interaction.isButton()) {
      if (!service.ready) throw new UserError('비밀 편지 채널 설정을 확인 중입니다. 잠시 후 다시 시도해주세요.');
      await interaction.showModal(secretLetterModal());
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const letter = await service.submit(interaction.id, interaction.user.id, interaction.fields.getTextInputValue(SECRET_LETTER_INPUT));
    await interaction.editReply({ content: secretLetterReceipt(letter), allowedMentions: { parse: [] } });
  } catch (error) {
    if (!(error instanceof UserError)) log(`[비밀 편지] 인터랙션 처리 실패 | ${secretLetterError(error)}`);
    const content = error instanceof UserError ? error.message
      : '편지 처리 결과를 확인하지 못했어요. 중복 제출하지 말고 봇 운영자에게 문의해주세요.';
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content, allowedMentions: { parse: [] } });
      else await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    } catch (replyError) { log(`[비밀 편지] 응답 실패 | ${secretLetterError(replyError)}`); }
  }
}
