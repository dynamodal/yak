import { afterEach, describe, expect, it, vi } from 'vitest';
import { migratePairing } from './sync-service';

const RELAY = 'wss://yak.example/signal';

describe('migratePairing', () => {
  it('moves a pairing on the old ntfy.sh default to the relay', () => {
    const next = migratePairing({ secret: 'S', signalingUrl: 'https://ntfy.sh/', peers: ['p'] }, RELAY);
    expect(next).toEqual({ secret: 'S', signalingUrl: RELAY, signalingVersion: 2, peers: ['p'] });
  });

  it('keeps a self-hosted ntfy server or a relay URL', () => {
    expect(migratePairing({ secret: 'S', signalingUrl: 'https://ntfy.example.com' }, RELAY).signalingUrl).toBe('https://ntfy.example.com');
    expect(migratePairing({ secret: 'S', signalingUrl: 'ws://localhost:8787/signal' }, RELAY).signalingUrl).toBe('ws://localhost:8787/signal');
  });

  it('keeps ntfy.sh when it was chosen under the relay default', () => {
    const chosen = { secret: 'S', signalingUrl: 'https://ntfy.sh', signalingVersion: 2 };
    expect(migratePairing(chosen, RELAY)).toBe(chosen);
  });
});

describe('SyncService document filter', () => {
  it('syncs the account document and spaces the app allows, nothing else', async () => {
    const { SyncService } = await import('./sync-service');
    const { DocumentStore } = await import('../core/doc-store');
    const store = new DocumentStore(() => ({ whenLoaded: Promise.resolve(), destroy: () => Promise.resolve() }));
    const allowed = new Set(['account/aaaaaaaaaaaaaaaaaaaaaaaa', 'space/s1', 'space/s1/private']);
    const svc = new SyncService(store, { deviceId: 'me', allowDoc: (id) => allowed.has(id) });
    const allows = (svc as unknown as { allows(peer: string, doc: string): boolean }).allows.bind(svc);
    expect(allows('peer', 'account/aaaaaaaaaaaaaaaaaaaaaaaa')).toBe(true);
    expect(allows('peer', 'space/s1/private')).toBe(true);
    expect(allows('peer', 'space/s2')).toBe(false);
    expect(allows('peer', 'account/bbbbbbbbbbbbbbbbbbbbbbbb')).toBe(false);
    expect(allows('peer', 'notes/x')).toBe(false);
    expect(svc.pairedAccountId).toBeUndefined();
    svc.setAccount('aaaaaaaaaaaaaaaaaaaaaaaa'); // no pairing yet: nothing to record
    expect(svc.pairedAccountId).toBeUndefined();
  });
});

describe('SyncService file frames', () => {
  it('honours file frames from a direct link only, never from the relay (#166)', async () => {
    const { SyncService } = await import('./sync-service');
    const { DocumentStore } = await import('../core/doc-store');
    const { encodeControl, encodeFilePiece } = await import('./doc-mux');
    const store = new DocumentStore(() => ({ whenLoaded: Promise.resolve(), destroy: () => Promise.resolve() }));
    const svc = new SyncService(store, { deviceId: 'me' });
    const calls: string[] = [];
    (svc as unknown as { files: unknown }).files = { onPiece: () => calls.push('piece'), onControl: () => (calls.push('control'), true) };
    const feed = (svc as unknown as { onLinkData(p: string, d: Uint8Array, via: 'direct' | 'relay'): void }).onLinkData.bind(svc);
    const hash = 'a'.repeat(64);
    const piece = encodeFilePiece('s', hash, 0, new Uint8Array([1, 2, 3]));
    const want = encodeControl({ kind: 'file-get', unit: 's', hash, i: [0] });
    feed('peer', piece, 'relay');
    feed('peer', want, 'relay');
    expect(calls).toEqual([]);
    feed('peer', piece, 'direct');
    feed('peer', want, 'direct');
    expect(calls).toEqual(['piece', 'control']);
  });
});

describe('SyncService reconnect triggers', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a log line written to the shared log is not a local edit; an edit to a space is (#164)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { addEventListener: () => undefined });
    vi.stubGlobal('document', { addEventListener: () => undefined, visibilityState: 'visible' });
    const { SyncService } = await import('./sync-service');
    const { DocumentStore } = await import('../core/doc-store');
    const { SharedLogWriter } = await import('./shared-log');
    const store = new DocumentStore(() => ({ whenLoaded: Promise.resolve(), destroy: () => Promise.resolve() }));
    const svc = new SyncService(store, { deviceId: 'me' });
    const reconnect = vi.fn();
    // A mesh with a peer that is not connected: the state in which edits trigger reconnects.
    (svc as unknown as { mesh: unknown }).mesh = { peers: [{ id: 'peer', state: 'reconnecting' }], reconnect };
    const accountLog = await store.open('account/aaaaaaaaaaaaaaaaaaaaaaaa/log'); // open before the triggers are installed
    (svc as unknown as { installTriggers(): void }).installTriggers();
    const writer = new SharedLogWriter({
      log: svc.log,
      device: 'me',
      openAccountLog: () => Promise.resolve(accountLog),
      openSpaceLog: () => store.open('space/s1/log'), // opened after
    });
    writer.start();
    for (let i = 0; i < 20; i++) {
      svc.log.log('link', `line ${i}`);
      svc.log.log('space', `space line ${i}`, 's1');
      await vi.advanceTimersByTimeAsync(300);
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(accountLog.getMap('lines').size).toBeGreaterThan(0);
    expect((await store.open('space/s1/log')).getMap('lines').size).toBeGreaterThan(0);
    expect(reconnect).not.toHaveBeenCalled();

    const space = await store.open('space/s1');
    space.getMap('m').set('k', 1);
    await vi.advanceTimersByTimeAsync(600);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(reconnect.mock.calls[0]![0]).toBe('local edit');
    writer.close();
  });

  /** A service whose mesh only records reconnects, with a stand-in for `navigator.connection`. */
  async function withConnection(info: { type?: string; effectiveType?: string }) {
    vi.useFakeTimers();
    const handlers: (() => void)[] = [];
    const connection = { ...info, addEventListener: (_: string, h: () => void) => handlers.push(h) };
    vi.stubGlobal('window', { addEventListener: () => undefined });
    vi.stubGlobal('document', { addEventListener: () => undefined, visibilityState: 'visible' });
    vi.stubGlobal('navigator', { connection });
    const { SyncService } = await import('./sync-service');
    const { DocumentStore } = await import('../core/doc-store');
    const store = new DocumentStore(() => ({ whenLoaded: Promise.resolve(), destroy: () => Promise.resolve() }));
    const svc = new SyncService(store, { deviceId: 'me' });
    const all = vi.fn();
    // Only network changes count here; the safety timer also calls reconnect while a device is away.
    const reconnect = { get mock() { return { calls: all.mock.calls.filter((c) => c[0] === 'network change') }; } };
    (svc as unknown as { mesh: unknown }).mesh = { peers: [{ id: 'peer', state: 'waiting-for-peer' }], reconnect: all };
    (svc as unknown as { installTriggers(): void }).installTriggers();
    const fire = (): void => handlers.forEach((h) => h());
    return { svc, connection, reconnect, all, fire };
  }

  it('a connection change with the same type and effectiveType reconnects nothing (#186)', async () => {
    const { svc, reconnect, fire } = await withConnection({ effectiveType: '4g' });
    // Chromium's estimates move every 20 to 40 s for hours.
    for (let i = 0; i < 200; i++) {
      fire();
      await vi.advanceTimersByTimeAsync(i % 2 ? 20_000 : 40_000);
    }
    expect(reconnect.mock.calls).toHaveLength(0);
    const lines = svc.log.all().filter((e) => e.detail.includes('network change'));
    expect(lines.length).toBeLessThanOrEqual(12); // once per 10 minutes at most
  });

  it('real connection changes that keep coming back off, and start over after a quiet spell (#186)', async () => {
    const { connection, reconnect, all, fire } = await withConnection({ type: 'wifi', effectiveType: '4g' });
    const times: number[] = [];
    all.mockImplementation((reason: string) => reason === 'network change' && times.push(Date.now()));
    const start = Date.now();
    for (let i = 0; i < 60; i++) {
      connection.effectiveType = i % 2 ? '4g' : '3g';
      fire();
      await vi.advanceTimersByTimeAsync(20_000);
    }
    // 20 minutes of a change every 20 s: the first at once, then 30 s, 60 s, 120 s, 240 s and 300 s apart.
    expect(times.length).toBeLessThanOrEqual(8);
    expect(times[0]! - start).toBeLessThan(1000);
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!).toBeGreaterThanOrEqual(gaps[i - 1]! - 1000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(5 * 60_000 + 1000);
    expect(reconnect.mock.calls.every((c) => c[0] === 'network change' && c[1].force === true)).toBe(true);
    // Quiet for a while, then a real switch reconnects at once again.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const before = times.length;
    connection.type = 'cellular';
    fire();
    await vi.advanceTimersByTimeAsync(1000);
    expect(times.length).toBe(before + 1);
  });

  it('without type or effectiveType every change counts, backed off (#186)', async () => {
    const { reconnect, fire } = await withConnection({});
    for (let i = 0; i < 30; i++) {
      fire();
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(reconnect.mock.calls.length).toBeGreaterThan(0);
    expect(reconnect.mock.calls.length).toBeLessThanOrEqual(5);
  });
});

describe('SyncService day refusal', () => {
  it('exposes when the relay pauses sync for the day, and nothing for a per-minute pause (#186)', async () => {
    const { SyncService } = await import('./sync-service');
    const { DocumentStore } = await import('../core/doc-store');
    const store = new DocumentStore(() => ({ whenLoaded: Promise.resolve(), destroy: () => Promise.resolve() }));
    const svc = new SyncService(store, { deviceId: 'me' });
    const until = Date.now() + 5 * 3600_000;
    const mesh = { peers: [], state: 'waiting-for-peer', signalingProblem: false, signalingPausedUntil: until, relayRefusal: { kind: 'day', scope: 'share', retryMs: 5 * 3600_000, resetsAt: Math.floor(until / 1000) } as unknown };
    (svc as unknown as { mesh: unknown }).mesh = mesh;
    expect(svc.status.relayPausedUntil).toBe(until);
    mesh.relayRefusal = { kind: 'rate', retryMs: 60_000 };
    expect(svc.status.relayPausedUntil).toBeUndefined();
  });
});

/**
 * Sockets one device may open in an hour of noisy triggers with one device linked and two away
 * (#186). A budget, not a target: the fixed code stays well under it; the loop it guards against
 * opened one stream and two relay sockets per `change` event (hundreds an hour).
 */
const HOURLY_SIGNALING_SOCKETS_BUDGET = 10;
const HOURLY_RELAY_SOCKETS_BUDGET = 20;

describe('SyncService socket budget (#186)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('an hour of noisy triggers opens few signaling and relay sockets', async () => {
    vi.useFakeTimers();
    const on = new Map<string, ((e?: unknown) => void)[]>();
    const add = (type: string, h: (e?: unknown) => void): void => void on.set(type, [...(on.get(type) ?? []), h]);
    const fire = (type: string, e?: unknown): void => on.get(type)?.forEach((h) => h(e));
    const connection = { type: undefined as string | undefined, effectiveType: '4g', addEventListener: (t: string, h: () => void) => add(`connection:${t}`, h) };
    vi.stubGlobal('window', { addEventListener: add });
    vi.stubGlobal('document', { addEventListener: add, visibilityState: 'visible' });
    vi.stubGlobal('navigator', { connection });

    const { SyncService } = await import('./sync-service');
    const { DocumentStore } = await import('../core/doc-store');
    const { PeerMesh } = await import('./peer-mesh');
    const { deriveKeys, generateSecret } = await import('./pairing-secret');
    const keys = await deriveKeys(generateSecret());

    // A relay that is up: every watch connects and hears keepalives; publishes go nowhere (nobody answers by signaling).
    let signalingSockets = 0;
    const transport = {
      publish: () => Promise.resolve(),
      subscribe(_mailbox: string, handlers: import('./signaling').SubscribeHandlers) {
        signalingSockets++;
        handlers.onStatus?.('connected');
        const keepalive = setInterval(() => handlers.onActivity?.(), 25_000);
        return () => clearInterval(keepalive);
      },
    };
    // Relay data links: the device 'bbb' is on the relay and links at once; 'ccc' and 'ddd' are away.
    const relaySockets: Record<string, number> = {};
    const createRelay = (peer: string, events: import('./relay-link').RelayLinkEvents) => {
      let closed = false;
      return {
        start() {
          relaySockets[peer] = (relaySockets[peer] ?? 0) + 1;
          if (peer === 'bbb') queueMicrotask(() => !closed && events.onOpen());
        },
        send: () => undefined,
        close() {
          closed = true;
        },
        get live() {
          return !closed;
        },
      };
    };
    // Direct links never open (an offer goes out and is never answered).
    const createLink = () => ({ createOffer: () => Promise.resolve({ code: 'offer' }), acceptOffer: () => Promise.resolve({ code: 'answer' }), acceptAnswer: () => Promise.resolve(), send: () => undefined, close: () => undefined });

    const store = new DocumentStore(() => ({ whenLoaded: Promise.resolve(), destroy: () => Promise.resolve() }));
    const svc = new SyncService(store, { deviceId: 'aaa' });
    const mesh = new PeerMesh({
      selfId: 'aaa',
      knownPeers: ['bbb', 'ccc', 'ddd'],
      topic: keys.topic,
      key: keys.key,
      transport,
      createLink,
      createRelay,
      log: svc.log,
      onPeersChanged: () => undefined,
      onLinkOpen: () => undefined,
      onLinkData: () => undefined,
      onLinkClose: () => undefined,
    });
    (svc as unknown as { mesh: unknown }).mesh = mesh;
    (svc as unknown as { installTriggers(): void }).installTriggers();
    mesh.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mesh.peers.find((p) => p.id === 'bbb')?.state).toBe('connected');

    const HOUR = 60 * 60_000;
    const STEP = 20_000;
    for (let t = 0; t < HOUR; t += STEP) {
      const tick = t / STEP;
      // Chromium's estimates move every ~20 s; now and then the network really changes.
      if (tick % 45 === 44) connection.effectiveType = connection.effectiveType === '4g' ? '3g' : '4g';
      fire('connection:change');
      if (tick % 3 === 0) fire('focus');
      if (tick % 6 === 0) fire('visibilitychange');
      await vi.advanceTimersByTimeAsync(STEP); // the safety timer (3 min) runs meanwhile
    }

    const relayTotal = Object.values(relaySockets).reduce((a, b) => a + b, 0);
    expect(mesh.peers.find((p) => p.id === 'bbb')?.state).toBe('connected');
    expect(signalingSockets).toBeLessThanOrEqual(HOURLY_SIGNALING_SOCKETS_BUDGET);
    expect(relayTotal).toBeLessThanOrEqual(HOURLY_RELAY_SOCKETS_BUDGET);
    mesh.stop();
  });
});
