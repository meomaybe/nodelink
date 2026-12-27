/** Current audio pipeline execution mode. */
export type PipelineMode = 'Passthrough' | 'Dsp';

/** Real-time telemetry exported by the player pipeline and the audio pacer. */
export interface PlayerStats {
  mode: PipelineMode;
  positionMs: number;
  bufferHealthPct: number;
  pacerJitterUs: number;
  packetsSent: number;
  packetsLost: number;
}

export function defaultPlayerStats(): PlayerStats {
  return {
    mode: 'Passthrough',
    positionMs: 0,
    bufferHealthPct: 0,
    pacerJitterUs: 0,
    packetsSent: 0,
    packetsLost: 0,
  };
}
