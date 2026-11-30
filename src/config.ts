export interface Config {
  token: string;
  scheduleChannelId: string;
  roleChannelId: string;
  secretLetters?: { channelId: string; adminsChannelId: string };
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} 환경변수가 필요합니다. .env.example을 확인하세요.`);
    return value;
  };
  const channelId = (name: string): string => {
    const value = required(name);
    if (!/^[1-9]\d{16,19}$/.test(value)) {
      throw new Error(`${name}은 Discord 채널 ID여야 합니다.`);
    }
    return value;
  };
  const config: Config = {
    token: required('DISCORD_BOT_TOKEN'),
    scheduleChannelId: channelId('SCHEDULE_ALERT_CHANNEL_ID'),
    roleChannelId: channelId('ROLE_EMOJI_CHANNEL_ID'),
  };
  if (env.SECRET_LETTER_CHANNEL_ID?.trim() || env.ADMINS_CHANNEL_ID?.trim()) {
    const channel = channelId('SECRET_LETTER_CHANNEL_ID');
    const admins = channelId('ADMINS_CHANNEL_ID');
    if (new Set([channel, admins, config.scheduleChannelId, config.roleChannelId]).size
      !== new Set([config.scheduleChannelId, config.roleChannelId]).size + 2) {
      throw new Error('비밀 편지의 두 채널은 서로 다르고 스케줄·역할 채널과도 분리해야 합니다.');
    }
    config.secretLetters = { channelId: channel, adminsChannelId: admins };
  }
  return config;
}
