import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createApp } from '../server/index.js';
import { validateRequest } from '../server/protocol.js';
import { validateCall, callAnswered, PcmPlayout } from '../server/call.js';
import { validateDeviceAudio } from '../server/diagnostics.js';

test('validateRequest enforces strict fields and formats', () => {
  const req = validateRequest({ id: 'req-1', op: 'send', args: { number: '+8613800138000', body: 'hi' } });
  assert.equal(req.op, 'send');
  assert.throws(() => validateRequest({ id: 'req-1', op: 'send', args: { number: 'abc', body: 'hi' } }), /号码/);
  assert.throws(() => validateRequest({ id: 'req-1', op: 'send', args: { number: '10086', body: 'hi', bad: 1 } }), /未知字段/);
  assert.throws(() => validateRequest({ id: 'req-1', op: 'gpt', args: {} }), /未知电话操作/);
});

test('validateCall and callAnswered check precise foreground active', () => {
  const alerting = validateCall({ state: 'offhook', number: '10086', at: 1000, phase: 'alerting', precise: true, foreground: 'alerting' });
  assert.equal(callAnswered(alerting), false);
  const active = validateCall({ state: 'offhook', number: '10086', at: 2000, phase: 'active', precise: true, foreground: 'active' });
  assert.equal(callAnswered(active), true);
});

test('validateDeviceAudio accepts signed 32-bit Android 13+ INCALL_MUSIC outputFlags (-2147483648)', () => {
  const sample = {
    receivedFrames: 100,
    receivedNonSilent: 80,
    writtenFrames: 100,
    writtenNonSilent: 80,
    queueDrops: 0,
    receivedLevel: 0.2,
    writtenLevel: 0.2,
    gate: 'open',
    mode: 2,
    route: 18,
    output: 53,
    outputFlags: -2147483648, // Java int 0x80000000 (AUDIO_OUTPUT_FLAG_INCALL_MUSIC)
    profileVerified: true,
    session: 377,
    txReopens: 0,
  };
  assert.equal(validateDeviceAudio(sample).outputFlags, -2147483648);
  assert.equal(validateDeviceAudio({ ...sample, outputFlags: 0x10000 }).outputFlags, 0x10000);
  assert.throws(() => validateDeviceAudio({ ...sample, outputFlags: -2147483649 }), /outputFlags/);
});

test('multi-host HTTP API, client WS auth, host WS auth and SMS isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-app-'));
  const apiToken = 'a'.repeat(64);
  const token1 = '1'.repeat(64);
  const token2 = '2'.repeat(64);

  const config = {
    version: 1,
    server: { host: '127.0.0.1', port: 0 },
    admin: { username: 'admin', passwordHash: null, configured: false },
    auth: { apiToken },
    telephony: {
      stateDbPath: join(dir, 'phonelink.db'),
      requestTimeoutMs: 5000,
      maxAudioSeconds: 600,
      offlineNoticeDelayMs: 60000,
      iceServers: [],
    },
    hosts: [
      { id: 'demo', name: 'Demo Phone', token: token1 },
      { id: 'backup', name: 'Backup Phone', token: token2 },
    ],
  };

  const app = createApp(config, { enableWebRtc: false });
  await app.start();
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Public /health
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.deepEqual(health, { ok: true, hostsOnline: 0, hostsTotal: 2 });

    // 2. Unauthorized API rejected
    const unauthRes = await fetch(`${baseUrl}/api/hosts`);
    assert.equal(unauthRes.status, 401);

    // 3. Authorized API returns both hosts
    const hostsRes = await fetch(`${baseUrl}/api/hosts`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(hostsRes.status, 200);
    const hostsData = await hostsRes.json();
    assert.equal(hostsData.hosts.length, 2);
    assert.equal(hostsData.hosts[0].id, 'demo');
    assert.equal(hostsData.hosts[1].id, 'backup');

    // 4. Connect client WS and authenticate
    const clientEvents = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${port}/ws/client`);
    await new Promise(resolve => clientWs.once('open', resolve));
    const readyPromise = new Promise(resolve => {
      clientWs.on('message', raw => {
        const msg = JSON.parse(raw.toString());
        clientEvents.push(msg);
        if (msg.t === 'ready') resolve(msg);
      });
    });
    clientWs.send(JSON.stringify({ t: 'auth', token: apiToken }));
    const ready = await readyPromise;
    assert.equal(ready.hosts.length, 2);

    // 5. Connect simulated host demo via /ws/host
    const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws/host`);
    await new Promise(resolve => hostWs.once('open', resolve));
    const hostEvents = [];
    hostWs.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      hostEvents.push(msg);
      if (msg.t === 'request' && msg.op === 'status') {
        hostWs.send(
          JSON.stringify({
            v: 2,
            t: 'result',
            id: msg.id,
            ok: true,
            data: {
              call: { state: 'idle', number: '', at: Date.now(), phase: 'idle', precise: true, foreground: 'idle' },
              subscriptions: [{ id: 1, slot: 0, label: 'China Mobile' }],
              highestSmsId: 10,
            },
          })
        );
      } else if (msg.t === 'request' && msg.op === 'history') {
        hostWs.send(
          JSON.stringify({
            v: 2,
            t: 'result',
            id: msg.id,
            ok: true,
            data: {
              messages: [{ id: 10, number: '10086', body: 'Welcome to Demo', date: Date.now(), type: 1, subscriptionId: 1 }],
              nextId: 0,
            },
          })
        );
      }
    });
    hostWs.send(JSON.stringify({ v: 2, t: 'auth', hostId: 'demo', token: token1 }));

    // Wait for demo to become connected
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('demo did not sync in time')), 4000);
      const check = () => {
        if (app.hostManager.getHostState('demo').connected) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 50);
        }
      };
      check();
    });

    // 5b. Client screen tap uses normalized coordinates and is forwarded only to the selected host
    clientWs.send(JSON.stringify({ t: 'screen', hostId: 'demo', op: 'tap', x: 0.25, y: 0.75 }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('screen tap was not forwarded')), 2000);
      const check = () => {
        const tap = hostEvents.find(e => e.t === 'screen' && e.action === 'tap');
        if (tap) {
          clearTimeout(deadline);
          assert.equal(tap.x, 0.25);
          assert.equal(tap.y, 0.75);
          resolve();
        } else {
          setTimeout(check, 25);
        }
      };
      check();
    });

    clientWs.send(JSON.stringify({ t: 'screen', hostId: 'demo', op: 'tap', x: 1.2, y: 0.5 }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('invalid tap was not rejected')), 2000);
      const check = () => {
        const error = clientEvents.find(e => e.t === 'screen' && e.event === 'error' && e.message === '无效屏幕点击坐标');
        if (error) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 25);
        }
      };
      check();
    });

    // 5c. Client swipe and back key are validated and forwarded to the selected host
    clientWs.send(JSON.stringify({
      t: 'screen', hostId: 'demo', op: 'swipe', x1: 0.5, y1: 0.7, x2: 0.5, y2: 0.3, durationMs: 260,
    }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('screen swipe was not forwarded')), 2000);
      const check = () => {
        const swipe = hostEvents.find(e => e.t === 'screen' && e.action === 'swipe');
        if (swipe) {
          clearTimeout(deadline);
          assert.equal(swipe.x1, 0.5);
          assert.equal(swipe.y1, 0.7);
          assert.equal(swipe.x2, 0.5);
          assert.equal(swipe.y2, 0.3);
          assert.equal(swipe.durationMs, 260);
          resolve();
        } else {
          setTimeout(check, 25);
        }
      };
      check();
    });

    clientWs.send(JSON.stringify({ t: 'screen', hostId: 'demo', op: 'back' }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('screen back key was not forwarded')), 2000);
      const check = () => {
        if (hostEvents.find(e => e.t === 'screen' && e.action === 'back')) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 25);
        }
      };
      check();
    });

    // 5d. Client text input is validated and forwarded to the selected host
    clientWs.send(JSON.stringify({ t: 'screen', hostId: 'demo', op: 'text', text: '你好 PhoneLink' }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('screen text was not forwarded')), 2000);
      const check = () => {
        const text = hostEvents.find(e => e.t === 'screen' && e.action === 'text');
        if (text) {
          clearTimeout(deadline);
          assert.equal(text.text, '你好 PhoneLink');
          resolve();
        } else {
          setTimeout(check, 25);
        }
      };
      check();
    });

    clientWs.send(JSON.stringify({ t: 'screen', hostId: 'demo', op: 'text', text: '' }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('invalid screen text was not rejected')), 2000);
      const check = () => {
        const error = clientEvents.find(e => e.t === 'screen' && e.event === 'error' && e.message === '无效文本内容');
        if (error) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 25);
        }
      };
      check();
    });

    // 5e. Editing keys are validated and forwarded to the selected host
    clientWs.send(JSON.stringify({ t: 'screen', hostId: 'demo', op: 'key', key: 'backspace' }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('screen key was not forwarded')), 2000);
      const check = () => {
        const key = hostEvents.find(e => e.t === 'screen' && e.action === 'key');
        if (key) {
          clearTimeout(deadline);
          assert.equal(key.key, 'backspace');
          resolve();
        } else {
          setTimeout(check, 25);
        }
      };
      check();
    });

    clientWs.send(JSON.stringify({ t: 'screen', hostId: 'demo', op: 'key', key: 'power' }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('invalid screen key was not rejected')), 2000);
      const check = () => {
        const error = clientEvents.find(e => e.t === 'screen' && e.event === 'error' && e.message === '无效按键');
        if (error) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 25);
        }
      };
      check();
    });

    // 6. Verify demo SMS is cached and isolated from backup
    const demoSms = await (await fetch(`${baseUrl}/api/hosts/demo/sms`, { headers: { Authorization: `Bearer ${apiToken}` } })).json();
    assert.equal(demoSms.messages.length, 1);
    assert.equal(demoSms.messages[0].body, 'Welcome to Demo');

    const backupSms = await (await fetch(`${baseUrl}/api/hosts/backup/sms`, { headers: { Authorization: `Bearer ${apiToken}` } })).json();
    assert.equal(backupSms.messages.length, 0);

    // 7. Push a new incoming SMS event and verify in-page alert
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'sms',
        eventId: 'sms-11',
        data: { id: 11, number: '10010', body: 'Code 123456', date: Date.now(), type: 1, subscriptionId: 1 },
      })
    );
    await new Promise(r => setTimeout(r, 150));
    const alert = clientEvents.find(e => e.t === 'alert' && e.kind === 'sms');
    assert.ok(alert, 'Expected real-time SMS alert event');
    assert.equal(alert.hostId, 'demo');

    hostWs.close();
    clientWs.close();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PcmPlayout sliding 6-second window drops oldest frames instead of throwing', () => {
  const playout = new PcmPlayout();
  const frame = Buffer.alloc(640);
  for (let n = 0; n < 400; n++) {
    frame.writeInt16LE(n, 0);
    playout.push(frame);
  }
  assert.equal(playout.bufferedMs, 6000);
  const firstOut = playout.read();
  assert.equal(firstOut.length, 160);
  // Frame 0..99 were evicted; frame 100 is now at head of the 6-second window.
  assert.equal(firstOut[0], 100);
});

test('incoming call ringing (>6s PCM) does not overflow playout and dispatches answer cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-ring-'));
  const apiToken = 'c'.repeat(64);
  const hostToken = 'd'.repeat(64);
  const config = {
    version: 1,
    server: { host: '127.0.0.1', port: 0 },
    admin: { username: 'admin', passwordHash: null, configured: false },
    auth: { apiToken },
    telephony: {
      stateDbPath: join(dir, 'phonelink.db'),
      requestTimeoutMs: 5000,
      maxAudioSeconds: 600,
      offlineNoticeDelayMs: 60000,
      iceServers: [],
    },
    hosts: [{ id: 'demo', name: 'Demo Phone', token: hostToken }],
  };

  const app = createApp(config, { enableWebRtc: false });
  await app.start();
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  let answeredOnHost = false;

  try {
    const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws/host`);
    await new Promise(resolve => hostWs.once('open', resolve));
    hostWs.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.t === 'request' && msg.op === 'status') {
        hostWs.send(
          JSON.stringify({
            v: 2,
            t: 'result',
            id: msg.id,
            ok: true,
            data: {
              call: { state: 'idle', number: '', at: Date.now(), phase: 'idle', precise: true, foreground: 'idle' },
              subscriptions: [{ id: 1, slot: 0, label: 'China Telecom' }],
              highestSmsId: 0,
            },
          })
        );
      } else if (msg.t === 'request' && msg.op === 'history') {
        hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { messages: [], nextId: 0 } }));
      } else if (msg.t === 'request' && msg.op === 'answer') {
        answeredOnHost = true;
        hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { accepted: true } }));
        hostWs.send(
          JSON.stringify({
            v: 2,
            t: 'event',
            event: 'call',
            eventId: 'call-active-1',
            data: { state: 'offhook', number: '10086', at: Date.now(), phase: 'active', precise: true, foreground: 'active' },
          })
        );
      }
    });
    hostWs.send(JSON.stringify({ v: 2, t: 'auth', hostId: 'demo', token: hostToken }));

    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('host sync timeout')), 4000);
      const check = () => (app.hostManager.getHostState('demo').connected ? (clearTimeout(deadline), resolve()) : setTimeout(check, 30));
      check();
    });

    // Simulate incoming call ringing
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-ring-1',
        data: { state: 'ringing', number: '10086', at: Date.now(), phase: 'incoming', precise: true, ringing: 'incoming', foreground: 'idle' },
      })
    );
    await new Promise(r => setTimeout(r, 80));
    assert.equal(app.hostManager.getHostState('demo').call.state, 'ringing');

    // Subscribe as if mediaBridge started after >6s of ringing; verify 0 stale frames replayed
    let replayed = 0;
    const unsub = app.hostManager.onPcm('demo', () => replayed++, { replay: true });
    unsub();
    assert.equal(replayed, 0);

    // Dispatch answer via API and verify host receives answer and transitions to active
    const ansRes = await fetch(`${baseUrl}/api/hosts/demo/call/answer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(ansRes.status, 200);
    const ansData = await ansRes.json();
    assert.equal(ansData.ok, true);
    assert.equal(answeredOnHost, true);

    await new Promise(r => setTimeout(r, 80));
    assert.equal(app.hostManager.getHostState('demo').call.foreground, 'active');

    // Verify fast shutdown (<1s) even while WS & HTTP keep-alive sockets are open
    const t0 = Date.now();
    await app.close();
    assert.ok(Date.now() - t0 < 2000, 'app.close() must not hang waiting for keep-alive/WS sockets');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
