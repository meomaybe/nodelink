/**
 * Shared error type used across all engine, voice, media, and source modules.
 * Messages mirror Rustlink's `EngineError` Display impls.
 */
export type EngineErrorKind =
  | 'DiscordGateway'
  | 'DiscordRest'
  | 'VoiceConnection'
  | 'Crypto'
  | 'Pacer'
  | 'Demux'
  | 'Codec'
  | 'Dsp'
  | 'Source'
  | 'Http'
  | 'Io'
  | 'Json'
  | 'InvalidState'
  | 'ChannelClosed'
  | 'Timeout'
  | 'Other';

export interface EngineErrorOptions {
  status?: number;
  cause?: unknown;
}

export class EngineError extends Error {
  readonly kind: EngineErrorKind;
  readonly status?: number;

  constructor(kind: EngineErrorKind, message: string, options: EngineErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'EngineError';
    this.kind = kind;
    if (options.status !== undefined) this.status = options.status;
  }

  static discordGateway(message: string): EngineError {
    return new EngineError('DiscordGateway', `discord gateway error: ${message}`);
  }

  static discordRest(status: number, message: string): EngineError {
    return new EngineError('DiscordRest', `discord REST error (status ${status}): ${message}`, {
      status,
    });
  }

  static voiceConnection(message: string): EngineError {
    return new EngineError('VoiceConnection', `voice connection error: ${message}`);
  }

  static crypto(message: string): EngineError {
    return new EngineError('Crypto', `voice crypto error: ${message}`);
  }

  static pacer(message: string): EngineError {
    return new EngineError('Pacer', `audio pacer error: ${message}`);
  }

  static demux(message: string): EngineError {
    return new EngineError('Demux', `demuxer error: ${message}`);
  }

  static codec(message: string): EngineError {
    return new EngineError('Codec', `codec error: ${message}`);
  }

  static dsp(message: string): EngineError {
    return new EngineError('Dsp', `dsp error: ${message}`);
  }

  static source(message: string): EngineError {
    return new EngineError('Source', `source resolution error: ${message}`);
  }

  static http(message: string): EngineError {
    return new EngineError('Http', `http transport error: ${message}`);
  }

  static io(message: string): EngineError {
    return new EngineError('Io', `i/o error: ${message}`);
  }

  static json(message: string): EngineError {
    return new EngineError('Json', `json serialization error: ${message}`);
  }

  static invalidState(message: string): EngineError {
    return new EngineError('InvalidState', `invalid state: ${message}`);
  }

  static channelClosed(): EngineError {
    return new EngineError('ChannelClosed', 'internal channel closed');
  }

  static timeout(message: string): EngineError {
    return new EngineError('Timeout', `operation timed out: ${message}`);
  }

  static other(message: string): EngineError {
    return new EngineError('Other', message);
  }
}

export type EngineResult<T> = Promise<T>;

/** Converts any thrown value into an EngineError without losing its message. */
export function asEngineError(err: unknown): EngineError {
  if (err instanceof EngineError) return err;
  if (err instanceof Error) return EngineError.other(err.message);
  return EngineError.other(String(err));
}

/** Normalizes an unknown rejection into a plain Error for internal helpers. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
