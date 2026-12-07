// Web MIDI API を搬送の口に合わせる。

/**
 * @param {any} midiAccess `navigator.requestMIDIAccess({ sysex: true })` の結果
 * @returns {import('./types.js').PortProvider}
 */
export function createWebMidiPorts(midiAccess) {
  /** @type {Map<string, import('./types.js').InputPort>} */
  const inputs = new Map();
  /** @type {Map<string, import('./types.js').OutputPort>} */
  const outputs = new Map();

  /** @param {any} port */
  const wrapInput = (port) => {
    /** @type {import('./types.js').InputPort} */
    const wrapped = {
      id: port.id,
      name: port.name ?? '',
      open: async () => {
        // onmidimessage を設定するとポートが開くので、開くときにだけ設定する
        port.onmidimessage = (/** @type {any} */ event) => {
          if (wrapped.ondata && event.data) wrapped.ondata(event.data);
        };
        await port.open();
      },
      close: async () => {
        port.onmidimessage = null;
        await port.close();
      },
      ondata: null,
    };
    return wrapped;
  };

  /** @param {any} port */
  const wrapOutput = (port) => ({
    id: port.id,
    name: port.name ?? '',
    open: async () => {
      await port.open();
    },
    close: async () => {
      await port.close();
    },
    send: (/** @type {Uint8Array} */ bytes) => port.send(bytes),
  });

  /**
   * @template T
   * @param {any} live MIDIInputMap / MIDIOutputMap
   * @param {Map<string, T>} cache
   * @param {(port: any) => T} wrap
   * @returns {T[]}
   */
  const list = (live, cache, wrap) => {
    const present = new Set();
    /** @type {T[]} */
    const out = [];
    live.forEach((/** @type {any} */ port) => {
      if (port.state !== 'connected') return;
      present.add(port.id);
      let wrapped = cache.get(port.id);
      if (!wrapped) {
        wrapped = wrap(port);
        cache.set(port.id, wrapped);
      }
      out.push(wrapped);
    });
    for (const id of [...cache.keys()]) {
      if (!present.has(id)) cache.delete(id);
    }
    return out;
  };

  /** @type {import('./types.js').PortProvider} */
  const provider = {
    inputs: () => list(midiAccess.inputs, inputs, wrapInput),
    outputs: () => list(midiAccess.outputs, outputs, wrapOutput),
    onchange: null,
  };
  midiAccess.onstatechange = () => provider.onchange?.();
  return provider;
}
