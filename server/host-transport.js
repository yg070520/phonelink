import { randomUUID, timingSafeEqual } from 'node:crypto';
import wrtc from '@roamhq/wrtc';
import { preferOpusDtx } from './opus.js';
import { PcmResampler } from './resampler.js';

const { RTCPeerConnection, MediaStream } = wrtc;
const { RTCAudioSource, RTCAudioSink } = wrtc.nonstandard;

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

function assertFields(value, allowed) {
  if (!isObject(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error('托管消息包含未知字段');
  }
}

function validateCandidate(value) {
  assertFields(value, ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment']);
  if (
    typeof value.candidate !== 'string' ||
    value.candidate.length > 4096 ||
    typeof value.sdpMid !== 'string' ||
    value.sdpMid.length > 100 ||
    !Number.isInteger(value.sdpMLineIndex) ||
    value.sdpMLineIndex < 0 ||
    value.sdpMLineIndex > 16
  ) {
    throw new Error('无效 ICE candidate');
  }
  return value;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Multi-host authenticated WSS signaling + WebRTC/Opus media transport.
 * Each configured hostId holds at most one active session.
 */
export function createHostTransportHub(config, { onEvent, onConnection, onScreen = () => {}, onPcm = () => {}, enableWebRtc = true }) {
  const hostMap = new Map(config.hosts.map(h => [h.id, h]));
  const sessions = new Map(); // hostId -> session
  let stopped = false;

  const isReady = hostId => {
    const s = sessions.get(hostId);
    return Boolean(s?.authenticated && s.socket.readyState === 1);
  };

  function send(session, value) {
    if (
      (session.hostId && sessions.get(session.hostId) !== session) ||
      session.socket.readyState !== 1 ||
      session.socket.bufferedAmount > 1048576
    ) {
      throw new Error('托管连接不可用');
    }
    session.socket.send(JSON.stringify({ v: 2, ...value }));
  }

  function closeSession(session, reason = '托管端断开，执行结果可能未知；不会自动重试') {
    if (session.closed) return;
    session.closed = true;
    const hostId = session.hostId;
    console.info(`[host:${hostId ?? 'unauth'}] closing session: ${reason}`);
    if (hostId && sessions.get(hostId) === session) {
      sessions.delete(hostId);
    }
    clearTimeout(session.handshake);
    clearInterval(session.heartbeat);
    clearInterval(session.pump);
    clearTimeout(session.statsTimer);
    clearTimeout(session.disconnect);
    for (const entry of session.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    session.pending.clear();
    session.sink?.stop();
    session.track?.stop();
    if (session.pc) {
      session.pc.ontrack = null;
      session.pc.onicecandidate = null;
      session.pc.onconnectionstatechange = null;
      session.pc.close();
    }
    try {
      session.socket.close(1011, 'Host disconnected');
    } catch {}
    if (session.authenticated && hostId) {
      onConnection(hostId, false);
    }
  }

  async function startPeer(session) {
    const hostId = session.hostId;
    const pc = (session.pc = new RTCPeerConnection({ iceServers: config.telephony.iceServers }));
    const source = (session.source = new RTCAudioSource());
    const track = (session.track = source.createTrack());
    session.queue = [];
    session.half = null;
    session.remote = false;
    session.candidates = [];
    session.decoded = 0;
    session.rtpPackets = 0;

    pc.addTrack(track, new MediaStream([track]));
    pc.onicecandidate = event => {
      if (event.candidate && !session.closed && sessions.get(hostId) === session) {
        send(session, { t: 'candidate', candidate: event.candidate.toJSON() });
      }
    };
    pc.onconnectionstatechange = () => {
      if (session.closed || sessions.get(hostId) !== session) return;
      console.info(`[host:${hostId}] WebRTC ${pc.connectionState} ICE ${pc.iceConnectionState}`);
      clearTimeout(session.disconnect);
      // Audio is optional. Its ICE state must never terminate the host WSS session:
      // screen/WebRTC and LAN connectivity remain independent.
      if (['failed', 'closed'].includes(pc.connectionState)) {
        session.audioFailed = true;
        session.rtpPackets = 0;
      }
      if (pc.connectionState === 'disconnected') {
        session.audioFailed = true;
        session.rtpPackets = 0;
      }
      if (pc.connectionState === 'connected') {
        session.audioFailed = false;
      }
    };

    const resampler = new PcmResampler();
    pc.ontrack = event => {
      if (event.track.kind !== 'audio' || session.sink) return;
      session.sink = new RTCAudioSink(event.track);
      session.sink.ondata = data => {
        if (session.closed || sessions.get(hostId) !== session) return;
        try {
          resampler.push(data, pcm => {
            session.decoded++;
            onPcm(hostId, pcm);
          });
        } catch (error) {
          closeSession(session, error.message);
        }
      };
    };

    session.pump = setInterval(() => {
      if (session.closed || sessions.get(hostId) !== session) return;
      const pcm = session.half ?? session.queue.shift();
      const samples = new Int16Array(160);
      if (pcm) {
        const offset = session.half ? 320 : 0;
        for (let i = 0; i < 160; i++) samples[i] = pcm.readInt16LE(offset + i * 2);
        session.half = session.half ? null : pcm;
      }
      try {
        source.onData({ samples, sampleRate: 16000, bitsPerSample: 16, channelCount: 1, numberOfFrames: 160 });
      } catch (error) {
        closeSession(session, error.message);
      }
    }, 10);

    const inspect = async () => {
      if (session.closed || sessions.get(hostId) !== session) return;
      try {
        const stats = await pc.getStats();
        if (session.closed || sessions.get(hostId) !== session) return;
        const inbound = [...stats.values()].filter(
          v => v.type === 'inbound-rtp' && (v.kind === 'audio' || v.mediaType === 'audio') && !v.isRemote
        );
        session.rtpPackets = inbound.reduce((sum, v) => sum + (v.packetsReceived ?? 0), 0);
        if (!session.lastLog || Date.now() - session.lastLog >= 10000) {
          const outbound = [...stats.values()].filter(v => v.type === 'outbound-rtp' && !v.isRemote);
          console.info(`[host:${hostId}] media`, {
            phase: pc.connectionState,
            rtpPackets: session.rtpPackets,
            sentPackets: outbound.reduce((n, v) => n + (v.packetsSent ?? 0), 0),
            decodedFrames: session.decoded,
          });
          session.lastLog = Date.now();
        }
      } catch (error) {
        if (!session.closed) console.warn(`[host:${hostId}] stats`, error.message);
      }
      if (!session.closed && sessions.get(hostId) === session) {
        session.statsTimer = setTimeout(inspect, 1000);
      }
    };
    session.statsTimer = setTimeout(inspect, 1000);

    const offer = await pc.createOffer();
    if (session.closed) return;
    await pc.setLocalDescription({ type: offer.type, sdp: preferOpusDtx(offer.sdp) });
    if (session.closed) return;
    send(session, { t: 'offer', sdp: pc.localDescription.sdp, iceServers: config.telephony.iceServers });
  }

  function authenticate(value) {
    assertFields(value, ['v', 't', 'hostId', 'token']);
    if (value.t !== 'auth' || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token)) {
      throw new Error('托管认证格式无效');
    }
    let matched = null;
    if (value.hostId !== undefined) {
      if (typeof value.hostId !== 'string' || !hostMap.has(value.hostId)) {
        throw new Error('未知 hostId');
      }
      const candidateHost = hostMap.get(value.hostId);
      if (safeEqual(value.token, candidateHost.token)) matched = candidateHost;
    } else {
      for (const h of hostMap.values()) {
        if (safeEqual(value.token, h.token)) matched = h;
      }
    }
    if (!matched) throw new Error('托管认证失败');
    return matched;
  }

  async function handleMessage(session, data, binary) {
    if (session.closed) return;
    if (binary || data.length > 1048576) throw new Error('托管 WS 只接受 JSON 信令，不接受 PCM');
    const value = JSON.parse(data.toString());
    if (!isObject(value) || value.v !== 2) throw new Error('托管协议版本无效');

    if (!session.authenticated) {
      const host = authenticate(value);
      if (sessions.has(host.id)) {
        const existing = sessions.get(host.id);
        const existingSwitching = [...existing.pending.values()].some(e => e.op === 'switch_profile');
        const existingDegraded = existing.pc && ['disconnected', 'failed', 'closed'].includes(existing.pc.connectionState);
        if (existingSwitching || existingDegraded) {
          closeSession(existing, '托管端切卡或网络抖动后重连，平滑替换旧会话');
        } else {
          session.socket.close(4009, 'Host already connected');
          closeSession(session, '线路已在线，拒绝重复连接');
          return;
        }
      }
      session.hostId = host.id;
      session.authenticated = true;
      clearTimeout(session.handshake);
      sessions.set(host.id, session);
      console.info(`[host:${host.id}] authenticated`);
      send(session, { t: 'welcome', hostId: host.id });
      onConnection(host.id, true);
      // Audio is initiated lazily by media_prepare/media_start.
      // This keeps the host WSS and read-only screen link usable without TURN or UDP.
      return;
    }

    const hostId = session.hostId;
    if (value.t === 'answer') {
      assertFields(value, ['v', 't', 'sdp']);
      if (typeof value.sdp !== 'string' || value.sdp.length > 65536 || !value.sdp.startsWith('v=0') || session.remote) {
        throw new Error('无效托管 SDP');
      }
      await session.pc.setRemoteDescription({ type: 'answer', sdp: value.sdp });
      session.remote = true;
      for (const item of session.candidates) await session.pc.addIceCandidate(item);
      session.candidates = [];
      return;
    }

    if (value.t === 'candidate') {
      assertFields(value, ['v', 't', 'candidate']);
      const item = validateCandidate(value.candidate);
      if (session.remote) await session.pc.addIceCandidate(item);
      else {
        if (session.candidates.length >= 100) throw new Error('ICE candidate 过多');
        session.candidates.push(item);
      }
      return;
    }

    if (value.t === 'screen_answer') {
      assertFields(value, ['v', 't', 'sdp']);
      if (typeof value.sdp !== 'string' || value.sdp.length > 65536 || !value.sdp.startsWith('v=0')) {
        throw new Error('无效托管屏幕 SDP');
      }
      onScreen(hostId, { event: 'answer', sdp: value.sdp });
      return;
    }

    if (value.t === 'screen_candidate') {
      assertFields(value, ['v', 't', 'candidate']);
      onScreen(hostId, { event: 'candidate', candidate: value.candidate });
      return;
    }

    if (value.t === 'screen_error') {
      assertFields(value, ['v', 't', 'message']);
      onScreen(hostId, { event: 'error', message: value.message });
      return;
    }

    if (value.t === 'screen_ended') {
      assertFields(value, ['v', 't']);
      onScreen(hostId, { event: 'ended', message: '托管端屏幕投屏已停止' });
      return;
    }

    if (value.t === 'event') {
      assertFields(value, ['v', 't', 'event', 'eventId', 'data']);
      if (
        !['call', 'sms', 'sms_status', 'media', 'media_diagnostics', 'error'].includes(value.event) ||
        typeof value.eventId !== 'string' ||
        value.eventId.length > 150 ||
        !isObject(value.data)
      ) {
        throw new Error('无效托管事件');
      }
      if (value.event === 'media' && value.data.active === false) {
        session.queue = [];
        session.half = null;
      }
      onEvent(hostId, value);
      if (value.event === 'call') send(session, { t: 'call_ack', eventId: value.eventId });
      return;
    }

    assertFields(value, ['v', 't', 'id', 'ok', 'data', 'error']);
    if (
      value.t !== 'result' ||
      typeof value.ok !== 'boolean' ||
      typeof value.id !== 'string' ||
      value.id.length > 100 ||
      (value.error !== undefined && typeof value.error !== 'string')
    ) {
      throw new Error('无效托管响应');
    }
    const entry = session.pending.get(value.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    session.pending.delete(value.id);
    if (value.ok) entry.resolve(value.data);
    else entry.reject(new Error(value.error || '托管操作失败'));
  }

  return {
    attach(socket) {
      if (stopped) {
        socket.close(1012, 'Service stopping');
        return;
      }
      const session = {
        socket,
        hostId: null,
        authenticated: false,
        alive: true,
        closed: false,
        pending: new Map(),
      };
      session.handshake = setTimeout(() => closeSession(session, '托管认证超时'), 5000);
      session.heartbeat = setInterval(() => {
        if (!session.alive) {
          closeSession(session, '托管心跳超时');
          return;
        }
        session.alive = false;
        socket.ping();
      }, 45000);
      socket.on('pong', () => {
        session.alive = true;
      });
      let processing = Promise.resolve();
      socket.on('message', (data, binary) => {
        processing = processing
          .then(() => handleMessage(session, data, binary))
          .catch(error => {
            console.warn(`[host:${session.hostId ?? 'unauth'}]`, error.message);
            closeSession(session, error.message);
          });
      });
      socket.on('error', () => closeSession(session));
      socket.on('close', () => closeSession(session));
    },

    available: isReady,

    webrtcState(hostId) {
      const s = sessions.get(hostId);
      if (!s || !s.pc) return { phase: 'disconnected', rtpPackets: 0, decodedFrames: 0 };
      return {
        phase: s.pc.connectionState,
        ice: s.pc.iceConnectionState,
        rtpPackets: s.rtpPackets ?? 0,
        decodedFrames: s.decoded ?? 0,
      };
    },

    sendPcm(hostId, pcm) {
      if (!Buffer.isBuffer(pcm) || pcm.length !== 640) throw new Error('PCM 需为 640 字节');
      const s = sessions.get(hostId);
      if (!isReady(hostId) || s.pc?.connectionState !== 'connected' || s.queue.length >= 10) return false;
      s.queue.push(Buffer.from(pcm));
      return true;
    },

    sendScreen(hostId, value) {
      if (!isReady(hostId)) throw new Error('托管端离线，未下发');
      const session = sessions.get(hostId);
      send(session, { t: 'screen', ...value });
      return true;
    },

    async request(hostId, op, args = {}, id = randomUUID(), options = {}) {
      if (!isReady(hostId)) throw new Error('托管端离线，未下发');
      const session = sessions.get(hostId);
      if (enableWebRtc && (op === 'media_prepare' || op === 'media_start') && !session.pc) {
        await startPeer(session);
      }
      const effectiveTimeoutMs =
        Number.isInteger(options?.timeoutMs) && options.timeoutMs > 0
          ? options.timeoutMs
          : config.telephony.requestTimeoutMs;
      if (op === 'media_prepare' || op === 'media_start') {
        const deadline = Date.now() + 20000;
        while (
          sessions.get(hostId) === session &&
          (session.pc?.connectionState !== 'connected' || !session.decoded || !session.rtpPackets) &&
          Date.now() < deadline
        ) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (
          sessions.get(hostId) !== session ||
          session.pc?.connectionState !== 'connected' ||
          !session.decoded ||
          !session.rtpPackets
        ) {
          throw new Error('托管端 WebRTC 尚未就绪，未拨号/接听');
        }
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          session.pending.delete(id);
          reject(new Error('结果超时，可能已执行；不会自动重试'));
          closeSession(session, '托管请求超时');
        }, effectiveTimeoutMs);
        session.pending.set(id, { op, resolve, reject, timer });
        try {
          send(session, { t: 'request', id, op, args });
        } catch (error) {
          clearTimeout(timer);
          session.pending.delete(id);
          reject(error);
        }
      });
    },

    close() {
      stopped = true;
      for (const session of [...sessions.values()]) {
        closeSession(session, '服务停止，结果可能未知');
      }
    },
  };
}
