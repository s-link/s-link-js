// s-link.js — S-LiNK 2.0 のホスト側ライブラリ

export { SLink, MIN_VERSION_MINOR } from './device/slink.js';
export { Device } from './device/device.js';
export { Channel } from './device/channel.js';
export { Subscription } from './device/subscription.js';
export { Watcher } from './device/watcher.js';
export { SLinkEvent } from './device/events.js';
export {
  SLinkError,
  SLinkTimeoutError,
  SLinkDisconnectedError,
  SLinkUsageError,
  SLinkProtocolError,
  ERROR_CODES,
} from './errors.js';
export { FUNCTION_TABLE } from './functions/table.generated.js';
export { defineModel } from './functions/models.js';
export { createWebMidiPorts } from './transport/web-midi.js';
