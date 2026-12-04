'use strict';
// Decoder for the JQ6500 MP3 module serial protocol as sent by the firmware
// (audio_executor.c): 7E <len> <cmd> [data..] EF, len = 2 + data bytes.
const CMDS = {
  0x01: 'next', 0x02: 'prev', 0x03: 'play_index', 0x04: 'vol_up', 0x05: 'vol_down', 0x06: 'set_volume',
  0x0B: 'stop', 0x0D: 'play', 0x0E: 'pause', 0x11: 'set_play_mode',
};

class JQ6500 {
  constructor(onEvent) {
    this.buf = [];
    this.onEvent = onEvent;
    this.state = { volume: 20, track: 0, playing: false, mode: 0, frames: 0, errors: 0 };
  }

  feed(byte, t) {
    if (this.buf.length === 0 && byte !== 0x7E) { this.state.errors++; return; }
    this.buf.push(byte);
    if (this.buf.length >= 2) {
      const len = this.buf[1];
      const total = len + 2; // 7E + len..EF(len counts len,cmd,data) + EF
      if (len < 2 || len > 10) { this.buf = []; this.state.errors++; return; }
      if (this.buf.length === total) {
        const frame = this.buf;
        this.buf = [];
        if (frame[total - 1] !== 0xEF) { this.state.errors++; return; }
        this.handle(frame.slice(2, total - 1), t);
      }
    }
  }

  handle(body, t) {
    const cmd = body[0], data = body.slice(1);
    const name = CMDS[cmd] || `0x${cmd.toString(16)}`;
    const s = this.state;
    s.frames++;
    switch (name) {
      case 'play_index': s.track = (data[0] << 8) | data[1]; s.playing = true; break;
      case 'set_volume': s.volume = data[0]; break;
      case 'vol_up': s.volume = Math.min(30, s.volume + 1); break;
      case 'vol_down': s.volume = Math.max(0, s.volume - 1); break;
      case 'stop': s.playing = false; break;
      case 'pause': s.playing = false; break;
      case 'play': s.playing = true; break;
      case 'next': s.track += 1; s.playing = true; break;
      case 'prev': s.track = Math.max(1, s.track - 1); s.playing = true; break;
      case 'set_play_mode': s.mode = data[0]; break;
      default: break;
    }
    this.onEvent({ t, cmd: name, data, state: { ...s } });
  }
}

module.exports = { JQ6500 };
