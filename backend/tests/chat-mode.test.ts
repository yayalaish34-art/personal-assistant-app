/**
 * chat-mode.test.ts — the written chat (the default) never opens the mic and
 * never plays her voice; the spoken mode does both. Runs the phone's real
 * LiveSession against a fake Gemini socket and a fake audio library that
 * counts every attempt to record or play.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const audio = vi.hoisted(() => ({ recorderStarts: 0, played: 0, sessionOn: 0 }));

vi.mock('../../frontend/node_modules/react-native-audio-api', () => {
  class AudioRecorder {
    onAudioReady() {
      return { status: 'ok' };
    }
    async start() {
      audio.recorderStarts += 1;
      return { status: 'ok' };
    }
    clearOnAudioReady() {}
    isRecording() {
      return false;
    }
    async stop() {}
  }
  class AudioContext {
    destination = {};
    createGain() {
      return { connect() {} };
    }
    createBufferQueueSource() {
      return {
        connect() {},
        start() {},
        stop() {},
        clearBuffers() {},
        enqueueBuffer() {
          audio.played += 1;
        },
      };
    }
    async decodePCMInBase64() {
      return { duration: 0.1, getChannelData: () => new Float32Array(10) };
    }
    async close() {}
  }
  return {
    AudioContext,
    AudioRecorder,
    AudioManager: {
      setSystemOptions() {},
      async setAudioSessionActivity(on: boolean) {
        if (on) audio.sessionOn += 1;
      },
    },
  };
});

/** A Gemini Live socket that accepts the setup and answers each text turn. */
class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 0;
  binaryType = '';
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(raw: string) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (msg.setup) this.push({ setupComplete: {} });
    if (msg.realtimeInput?.text === 'ארוך') {
      // A reply still on its way: three seconds of voice, the words, no end yet.
      this.push({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'A'.repeat(192_000) } }] } } });
      this.push({ serverContent: { outputTranscription: { text: 'אלמוג, מחר יש לך שלוש פגישות ואימון בערב.' } } });
      return;
    }
    if (msg.realtimeInput?.text) {
      // Her reply: audio and its transcript, then the turn ends.
      this.push({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } });
      this.push({ serverContent: { outputTranscription: { text: 'מחר יש לך פגישה עם רון בעשר.' } } });
      this.push({ serverContent: { turnComplete: true } });
    }
  }
  push(m: unknown) {
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(m) }), 0);
  }
  close() {
    this.readyState = 3;
  }
}

const ticket = async () => ({ url: 'wss://fake', token: 't', model: 'm', inputRate: 16000, outputRate: 24000 });

function callbacks() {
  const phases: string[] = [];
  const replies: Array<{ text: string; state: string }> = [];
  return {
    phases,
    replies,
    cb: {
      onUserText() {},
      onAgentText(_n: number, text: string, state: string) {
        replies.push({ text, state });
      },
      onPhase(p: string) {
        phases.push(p);
      },
      async onToolCall() {
        return '{}';
      },
      onDeleteHeld() {},
      onEnded() {},
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

describe('the written chat and the spoken conversation', () => {
  beforeEach(() => {
    audio.recorderStarts = 0;
    audio.played = 0;
    audio.sessionOn = 0;
    vi.stubGlobal('WebSocket', FakeSocket);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('written: no mic, no audio session, nothing played — the reply arrives as text', async () => {
    const { LiveSession } = await import('../../frontend/src/lib/geminiLive.js');
    const { cb, phases, replies } = callbacks();
    const session = await LiveSession.start(ticket, cb as never, 'he', { audio: false });
    session.sendText('מה יש לי מחר?');
    await settle();

    expect(audio.recorderStarts).toBe(0);
    expect(audio.sessionOn).toBe(0);
    expect(audio.played).toBe(0);
    expect(phases).not.toContain('speaking');
    expect(replies.at(-1)).toEqual({ text: 'מחר יש לך פגישה עם רון בעשר.', state: 'done' });
    // The line went up as text; no audio was ever streamed up.
    const sock = FakeSocket.last!;
    expect(sock.sent.some((m) => m.realtimeInput?.text === 'מה יש לי מחר?')).toBe(true);
    expect(sock.sent.some((m) => m.realtimeInput?.audio)).toBe(false);
    await session.close();
  });

  it('going over to writing mid-reply keeps her whole sentence (not "אלמוג,…")', async () => {
    const { LiveSession } = await import('../../frontend/src/lib/geminiLive.js');
    const { cb, replies } = callbacks();
    const session = await LiveSession.start(ticket, cb as never, 'he');
    session.sendText('ארוך');
    await settle();
    session.settle();
    expect(replies.at(-1)).toEqual({ text: 'אלמוג, מחר יש לך שלוש פגישות ואימון בערב.', state: 'done' });
    await session.close();
  });

  it('…whereas being talked over still trims to what was heard', async () => {
    const { LiveSession } = await import('../../frontend/src/lib/geminiLive.js');
    const { cb, replies } = callbacks();
    const session = await LiveSession.start(ticket, cb as never, 'he');
    session.sendText('ארוך');
    await settle();
    session.hush();
    const last = replies.at(-1)!;
    expect(last.state).toBe('cut');
    expect(last.text.length).toBeLessThan('אלמוג, מחר יש לך שלוש פגישות ואימון בערב.'.length);
    await session.close();
  });

  it('spoken: the mic opens and her voice is played, as before', async () => {
    const { LiveSession } = await import('../../frontend/src/lib/geminiLive.js');
    const { cb, phases, replies } = callbacks();
    const session = await LiveSession.start(ticket, cb as never, 'he');
    session.sendText('מה יש לי מחר?');
    await settle();

    expect(audio.recorderStarts).toBe(1);
    expect(audio.sessionOn).toBe(1);
    expect(audio.played).toBeGreaterThan(0);
    expect(phases).toContain('speaking');
    expect(replies.at(-1)?.text).toBe('מחר יש לך פגישה עם רון בעשר.');
    await session.close();
  });
});
