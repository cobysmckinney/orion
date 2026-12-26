// A stand-in for sherpa-onnx-node in the dictation process (worker.js, via
// ORION_TEST_DICTATION_ENGINE): the real process protocol without the native
// addon or a model. The first sample picks the outcome: 1 fails the decode,
// 1.25 crashes the process, -1 returns no result, -0.5 is silence,
// anything else "hears" the sample count.
let loads = 0;
module.exports = {
  OfflineRecognizer: {
    createAsync: async config => {
      loads++;
      return {
        createStream: () => ({ acceptWaveform(wave) { this.wave = wave; } }),
        decodeAsync: async stream => {
          const first = stream.wave.samples[0];
          if (first === 1) throw new Error('decoder failed');
          if (first === 1.25) process.exit(3);
          if (first === -1) return null;
          if (first === -0.5) return { text: '' };
          return { text: ` heard ${stream.wave.samples.length} samples at ${stream.wave.sampleRate} with ${config.modelConfig.modelType} (load ${loads}) ` };
        },
      };
    },
  },
};
