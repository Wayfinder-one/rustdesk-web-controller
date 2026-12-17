const { TextDecoder, TextEncoder } = require('node:util');

if (typeof global.TextEncoder === 'undefined') {
  global.TextEncoder = TextEncoder;
}
if (typeof global.TextDecoder === 'undefined') {
  global.TextDecoder = TextDecoder;
}

if (typeof global.EncodedVideoChunk === 'undefined') {
  global.EncodedVideoChunk = class EncodedVideoChunk {
    constructor(init) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.duration = init.duration ?? null;
      this.byteLength = init.data.byteLength;
      this._data = new Uint8Array(
        init.data.buffer,
        init.data.byteOffset,
        init.data.byteLength
      ).slice();
    }
    copyTo(destination) {
      new Uint8Array(destination.buffer, destination.byteOffset ?? 0, this._data.length).set(
        this._data
      );
    }
  };
}
