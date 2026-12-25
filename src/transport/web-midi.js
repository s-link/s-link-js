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

  /**
   * ポートごとに、開閉を呼ばれた順に 1 つずつ行う。
   * Chrome の `close()` は少し後で効くので、閉じ終わる前に `open()` を呼ぶと、
   * 「すでに開いている」として解決したあとでポートが閉じてしまう。
   */
  const serial = () => {
    /** @type {Promise<void>} */
    let last = Promise.resolve();
    return (/** @type {() => Promise<void>} */ task) => {
      const run = last.then(task);
      last = run.catch(() => {});
      return run;
    };
  };

  /** @param {any} port */
  const wrapInput = (port) => {
    const inOrder = serial();
    /** @type {import('./types.js').InputPort} */
    const wrapped = {
      id: port.id,
      name: port.name ?? '',
      open: () => inOrder(async () => {
        // onmidimessage を設定するとポートが開くので、開くときにだけ設定する
        port.onmidimessage = (/** @type {any} */ event) => {
          if (wrapped.ondata && event.data) wrapped.ondata(event.data);
        };
        await port.open();
      }),
      close: () => inOrder(async () => {
        port.onmidimessage = null;
        await port.close();
      }),
      ondata: null,
    };
    return wrapped;
  };

  /** @param {any} port */
  const wrapOutput = (port) => {
    const inOrder = serial();
    return {
      id: port.id,
      name: port.name ?? '',
      open: () => inOrder(async () => {
        await port.open();
      }),
      close: () => inOrder(async () => {
        await port.close();
      }),
      send: (/** @type {Uint8Array} */ bytes) => port.send(bytes),
    };
  };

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
