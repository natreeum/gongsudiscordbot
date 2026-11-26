import { ChannelType, MessageFlags, PermissionFlagsBits, type Guild } from 'discord.js';
import { UserError } from './domain.js';
import { hasDiscordCode } from './discord.js';
import type { ChannelClearGateway, ClearableChannel } from './channel-cleaner.js';

export class DiscordChannelClearGateway implements ChannelClearGateway {
  constructor(private readonly guild: Guild) {}

  async open(channelId: string): Promise<ClearableChannel> {
    const channel = await this.guild.channels.fetch(channelId, { force: true });
    if (!channel || channel.guildId !== this.guild.id
      || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) {
      throw new UserError('이 서버의 텍스트 채널 또는 공지 채널을 선택하세요.');
    }
    const bot = await this.guild.members.fetchMe({ force: true });
    if (!channel.permissionsFor(bot)?.has([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.ManageMessages, PermissionFlagsBits.SendMessages,
    ])) {
      throw new UserError('대상 채널에 봇의 채널 보기·메시지 기록 보기·메시지 관리·메시지 보내기 권한이 필요합니다.');
    }
    return {
      async fetch(before) {
        const messages = await channel.messages.fetch({ before, limit: 100, cache: false });
        return [...messages.values()].map(message => ({ id: message.id, createdTimestamp: message.createdTimestamp }));
      },
      async deleteOne(id) {
        try { await channel.messages.delete(id); return true; }
        catch (error) {
          if (hasDiscordCode(error, 10008)) return false;
          throw error;
        }
      },
      async deleteMany(ids) { return (await channel.bulkDelete(ids)).size; },
      async complete(count) {
        await channel.send({
          content: `🧹✨ 채널 청소 끝! 반짝반짝 깨끗해졌어요 🫧 (${count}개 삭제)`,
          allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications,
        });
      },
    };
  }
}
