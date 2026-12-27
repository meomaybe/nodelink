import { snowflakeFromJson, snowflakeToJson, type Snowflake, type SnowflakeInput } from './id.js';

/** Voice state update payload forwarded from Discord Gateway v10 to voice-link. */
export interface VoiceStateUpdate {
  guildId: Snowflake;
  channelId: Snowflake | null;
  userId: Snowflake;
  sessionId: string;
}

/** Voice server update payload forwarded from Discord Gateway v10 to voice-link. */
export interface VoiceServerUpdate {
  guildId: Snowflake;
  token: string;
  endpoint: string | null;
}

export interface VoiceStateUpdateInput {
  guildId: SnowflakeInput;
  channelId?: SnowflakeInput | null;
  userId: SnowflakeInput;
  sessionId: string;
}

export interface VoiceServerUpdateInput {
  guildId: SnowflakeInput;
  token: string;
  endpoint?: string | null;
}

export function makeVoiceStateUpdate(input: VoiceStateUpdateInput): VoiceStateUpdate {
  return {
    guildId: snowflakeToJson(input.guildId),
    channelId: input.channelId === null || input.channelId === undefined ? null : snowflakeToJson(input.channelId),
    userId: snowflakeToJson(input.userId),
    sessionId: input.sessionId,
  };
}

export function makeVoiceServerUpdate(input: VoiceServerUpdateInput): VoiceServerUpdate {
  return {
    guildId: snowflakeToJson(input.guildId),
    token: input.token,
    endpoint: input.endpoint ?? null,
  };
}

/** Deserializes a voice state update from snake_case JSON (Rustlink/Rust serde wire). */
export function voiceStateUpdateFromJson(raw: unknown): VoiceStateUpdate {
  const obj = raw as Record<string, unknown>;
  return {
    guildId: snowflakeFromJson(obj.guild_id ?? obj.guildId),
    channelId:
      obj.channel_id === null || obj.channel_id === undefined
        ? (obj.channelId === null || obj.channelId === undefined
            ? null
            : snowflakeFromJson(obj.channelId))
        : snowflakeFromJson(obj.channel_id),
    userId: snowflakeFromJson(obj.user_id ?? obj.userId),
    sessionId: String(obj.session_id ?? obj.sessionId ?? ''),
  };
}

/** Deserializes a voice server update from snake_case JSON (Rustlink/Rust serde wire). */
export function voiceServerUpdateFromJson(raw: unknown): VoiceServerUpdate {
  const obj = raw as Record<string, unknown>;
  return {
    guildId: snowflakeFromJson(obj.guild_id ?? obj.guildId),
    token: String(obj.token ?? ''),
    endpoint: (obj.endpoint ?? null) as string | null,
  };
}

/** Serializes to snake_case JSON matching Rust serde. */
export function voiceStateUpdateToJson(v: VoiceStateUpdate): Record<string, unknown> {
  return {
    guild_id: v.guildId,
    channel_id: v.channelId,
    user_id: v.userId,
    session_id: v.sessionId,
  };
}
