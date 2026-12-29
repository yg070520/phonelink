import { createHash } from 'node:crypto';
import { createStore } from './store.js';
import { validateRequest, SIDE_EFFECTS, validateHostId, validateProfileId } from './protocol.js';
import { createHostTransportHub } from './host-transport.js';
import { validateDeviceAudio } from './diagnostics.js';
import { validateCall, callAnswered } from './call.js';

const PHONE_NUMBER_RE = /^\+?[0-9]{3,20}$/;
const ICCID_RE = /^[0-9]{18,22}$/;

function normalizeSub(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const active = raw.active === undefined ? true : Boolean(raw.active);
  const slot = Number.isInteger(raw.slot) && raw.slot >= 0 ? raw.slot : -1;
  const label = typeof raw.label === 'string' ? raw.label : `SIM ${id}`;
  const displayName = typeof raw.displayName === 'string' ? raw.displayName : label;
  const carrierName = typeof raw.carrierName === 'string' ? raw.carrierName : '';
  const iccid = typeof raw.iccid === 'string' ? raw.iccid.trim() : '';
  const phoneNumber = typeof raw.phoneNumber === 'string' ? raw.phoneNumber.trim() : '';
  const phoneNumberSource = typeof raw.phoneNumberSource === 'string' ? raw.phoneNumberSource : (phoneNumber ? 'sub_info' : 'none');
  const phoneAccountId = typeof raw.phoneAccountId === 'string' && raw.phoneAccountId ? raw.phoneAccountId : null;
  const hasRichFields = 'cellularState' in raw || 'phoneAccountId' in raw || 'imsRegistered' in raw;
  return {
    id,
    slot,
    label,
    active,
    iccid,
    displayName,
    carrierName,
    mcc: typeof raw.mcc === 'string' ? raw.mcc : '',
    mnc: typeof raw.mnc === 'string' ? raw.mnc : '',
    phoneNumber,
    phoneNumberSource,
    phoneAccountId,
    phoneAccountReady: hasRichFields ? Boolean(active && phoneAccountId) : active,
    cellularState: typeof raw.cellularState === 'string' ? raw.cellularState : (active ? 'unknown' : 'inactive'),
    cellularNetworkType: typeof raw.cellularNetworkType === 'string' ? raw.cellularNetworkType : 'UNKNOWN',
    signalLevel: Number.isInteger(raw.signalLevel) && raw.signalLevel >= 0 && raw.signalLevel <= 4 ? raw.signalLevel : null,
    signalDbm: Number.isInteger(raw.signalDbm) && raw.signalDbm < 0 && raw.signalDbm > -150 ? raw.signalDbm : null,
    iwlanRegistered: typeof raw.iwlanRegistered === 'boolean' ? raw.iwlanRegistered : null,
    imsRegistered: typeof raw.imsRegistered === 'boolean' ? raw.imsRegistered : null,
    imsRegistrationTech: typeof raw.imsRegistrationTech === 'string' ? raw.imsRegistrationTech : 'unknown',
    wifiCallingEnabled: typeof raw.wifiCallingEnabled === 'boolean' ? raw.wifiCallingEnabled : null,
    wifiCallingRegistered: typeof raw.wifiCallingRegistered === 'boolean' ? raw.wifiCallingRegistered : null,
  };
}

/**
 * Multi-host telephony manager.
 * Coordinates host states, number/SIM profiles, SMS sync, idempotent commands, call history, and in-page alerts.
 */
export function createHostManager(config, { broadcast, store: externalStore, transportFactory = createHostTransportHub, enableWebRtc = true }) {
  const ownsStore = !externalStore;
  const store = externalStore ?? createStore(config.telephony.stateDbPath);
  const hosts = new Map();
  let closed = false;

  for (const hostCfg of config.hosts) {
    hosts.set(hostCfg.id, {
      id: hostCfg.id,
      name: hostCfg.name,
      configProfiles: Array.isArray(hostCfg.profiles) ? hostCfg.profiles : [],
      state: {
        id: hostCfg.id,
        name: hostCfg.name,
        connected: false,
        at: null,
        call: { state: 'unknown', number: '', at: null, subscriptionId: null },
        callRecordId: store.currentCallId(hostCfg.id),
        subscriptions: [],
        profiles: [],
        battery: null,
        switchCapability: { method: 'stk_ui', available: false, locked: null, reason: '等待托管设备连接' },
        error: '等待托管设备连接',
        webrtc: { phase: 'disconnected', rtpPackets: 0, decodedFrames: 0 },
      },
      audioListeners: new Set(),
      connectionListeners: new Set(),
      callListeners: new Set(),
      pcmHistory: [],
      mediaDiagnostics: null,
      activeCommands: new Map(),
      pendingDialAttribution: null,
      switching: false,
      syncing: false,
      syncTask: null,
      offlineTimer: null,
      offlineNotified: false,
    });
  }

  function requireHost(hostId) {
    validateHostId(hostId);
    const entry = hosts.get(hostId);
    if (!entry) throw new Error(`未知线路: ${hostId}`);
    return entry;
  }

  function buildProfiles(entry) {
    const manualRows = store.listProfiles(entry.id);
    const subs = (entry.state.subscriptions || []).map(normalizeSub).filter(Boolean);

    // Combine config profiles + manual SQLite profiles (manual overrides config by id)
    const configuredMap = new Map();
    for (const cp of entry.configProfiles) {
      configuredMap.set(cp.id, {
        id: cp.id,
        label: cp.label || '',
        phoneNumber: cp.phoneNumber || '',
        iccid: cp.iccid || '',
        slot: cp.slot ?? null,
        switchTarget: cp.switchTarget || '',
        lastSubId: null,
        source: 'config',
      });
    }
    for (const mp of manualRows) {
      const base = configuredMap.get(mp.id);
      configuredMap.set(mp.id, {
        id: mp.id,
        label: mp.label || base?.label || '',
        phoneNumber: mp.phoneNumber || base?.phoneNumber || '',
        iccid: mp.iccid || base?.iccid || '',
        slot: mp.slot ?? base?.slot ?? null,
        switchTarget: mp.switchTarget || base?.switchTarget || '',
        lastSubId: mp.lastSubId ?? null,
        source: 'manual',
      });
    }

    const matchedSubIds = new Set();
    const profiles = [];

    // 1. Emit configured/manual profiles enriched with live/known subscription telemetry
    for (const cfg of configuredMap.values()) {
      let sub = null;
      if (cfg.iccid) {
        sub = subs.find(s => s.iccid && s.iccid === cfg.iccid) ?? null;
      }
      if (!sub && cfg.lastSubId) {
        sub = subs.find(s => s.id === cfg.lastSubId && (!cfg.iccid || !s.iccid || s.iccid === cfg.iccid)) ?? null;
      }
      if (sub) matchedSubIds.add(sub.id);

      const detectedNumber = sub?.phoneNumber || '';
      const boundNumber = cfg.phoneNumber || '';
      const phoneNumber = boundNumber || detectedNumber;
      const phoneNumberSource = boundNumber
        ? cfg.source
        : (detectedNumber ? (sub?.phoneNumberSource || 'sub_info') : 'none');

      profiles.push({
        id: cfg.id,
        hostId: entry.id,
        label: cfg.label || sub?.displayName || sub?.carrierName || cfg.id,
        phoneNumber,
        boundNumber,
        detectedNumber,
        phoneNumberSource,
        iccid: cfg.iccid || sub?.iccid || '',
        slot: sub && sub.active ? sub.slot : cfg.slot,
        subscriptionId: sub ? sub.id : null,
        active: Boolean(sub?.active),
        displayName: sub?.displayName || '',
        carrierName: sub?.carrierName || '',
        mcc: sub?.mcc || '',
        mnc: sub?.mnc || '',
        phoneAccountReady: Boolean(sub?.phoneAccountReady),
        phoneAccountId: sub?.phoneAccountId ?? null,
        cellularState: sub ? sub.cellularState : 'inactive',
        cellularNetworkType: sub ? sub.cellularNetworkType : 'UNKNOWN',
        signalLevel: sub ? sub.signalLevel : null,
        signalDbm: sub ? sub.signalDbm : null,
        iwlanRegistered: sub ? sub.iwlanRegistered : false,
        imsRegistered: sub ? sub.imsRegistered : false,
        imsRegistrationTech: sub ? sub.imsRegistrationTech : 'none',
        wifiCallingEnabled: sub ? sub.wifiCallingEnabled : null,
        wifiCallingRegistered: sub ? sub.wifiCallingRegistered : false,
        switchTarget: cfg.switchTarget || '',
        source: cfg.source,
      });
    }

    // 2. Emit unmatched device subscriptions (active or historical known)
    for (const sub of subs) {
      if (matchedSubIds.has(sub.id)) continue;
      const stableId = sub.iccid ? `iccid:${sub.iccid}` : `sub:${sub.id}`;
      profiles.push({
        id: stableId,
        hostId: entry.id,
        label: sub.displayName || sub.carrierName || sub.label || `SIM ${sub.id}`,
        phoneNumber: sub.phoneNumber || '',
        boundNumber: '',
        detectedNumber: sub.phoneNumber || '',
        phoneNumberSource: sub.phoneNumber ? sub.phoneNumberSource : 'none',
        iccid: sub.iccid || '',
        slot: sub.active ? sub.slot : null,
        subscriptionId: sub.id,
        active: sub.active,
        displayName: sub.displayName || '',
        carrierName: sub.carrierName || '',
        mcc: sub.mcc || '',
        mnc: sub.mnc || '',
        phoneAccountReady: sub.phoneAccountReady,
        phoneAccountId: sub.phoneAccountId ?? null,
        cellularState: sub.cellularState,
        cellularNetworkType: sub.cellularNetworkType,
        signalLevel: sub.signalLevel,
        signalDbm: sub.signalDbm,
        iwlanRegistered: sub.iwlanRegistered,
        imsRegistered: sub.imsRegistered,
        imsRegistrationTech: sub.imsRegistrationTech,
        wifiCallingEnabled: sub.wifiCallingEnabled,
        wifiCallingRegistered: sub.wifiCallingRegistered,
        switchTarget: '',
        source: 'device',
      });
    }

    // Sort: active first (by slot), then inactive (by label)
    profiles.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      const sa = a.slot ?? 99;
      const sb = b.slot ?? 99;
      if (sa !== sb) return sa - sb;
      return a.id.localeCompare(b.id);
    });
    return profiles;
  }

  function resolveAttributionBySubId(entry, subId) {
    if (!Number.isInteger(subId) || subId <= 0) return null;
    const profiles = entry.state.profiles?.length ? entry.state.profiles : buildProfiles(entry);
    const match = profiles.find(p => p.subscriptionId === subId);
    if (!match) {
      return {
        subscriptionId: subId,
        localNumber: '',
        localIccid: '',
        localLabel: '',
        localProfileId: '',
      };
    }
    return {
      subscriptionId: subId,
      localNumber: match.phoneNumber || '',
      localIccid: match.iccid || '',
      localLabel: match.label || '',
      localProfileId: match.id || '',
    };
  }

  function isServiceReady(profile) {
    return Boolean(profile && profile.active && (profile.cellularState === 'in_service' || profile.imsRegistered === true));
  }

  function backfillConfirmedSmsAttribution(entry) {
    const profiles = entry.state.profiles || [];
    // Group profiles by subscriptionId; only backfill when a subId maps uniquely to one confirmed ICCID+number profile
    const bySubId = new Map();
    for (const p of profiles) {
      if (!Number.isInteger(p.subscriptionId) || p.subscriptionId <= 0) continue;
      const list = bySubId.get(p.subscriptionId) || [];
      list.push(p);
      bySubId.set(p.subscriptionId, list);
    }
    for (const [subId, list] of bySubId.entries()) {
      if (list.length !== 1) continue;
      const p = list[0];
      if (!p.iccid || !p.phoneNumber) continue;
      store.backfillSmsAttribution(entry.id, subId, {
        localNumber: p.phoneNumber,
        localIccid: p.iccid,
        localLabel: p.label,
        localProfileId: p.id,
      });
    }
  }

  function resolveTargetSubscription(entry, args, op) {
    if (entry.switching) {
      throw new Error('设备正在切换号码，请等待切卡完成后再操作');
    }
    const profiles = buildProfiles(entry);
    entry.state.profiles = profiles;
    const activeSubs = (entry.state.subscriptions || []).map(normalizeSub).filter(s => s && s.active);

    if (args.profileId) {
      const profile = profiles.find(p => p.id === args.profileId);
      if (!profile) {
        throw new Error(`当前设备未找到号码配置 ${args.profileId}`);
      }
      if (!profile.active || !Number.isInteger(profile.subscriptionId) || profile.subscriptionId <= 0) {
        throw new Error(`号码「${profile.label}${profile.phoneNumber ? ` ${profile.phoneNumber}` : ''}」当前未激活，请先显式确认切换后再操作，禁止回退其他卡`);
      }
      // Re-verify live subscription identity (ICCID + active slot) to prevent subId reuse mismatch
      const liveSub = activeSubs.find(s => s.id === profile.subscriptionId);
      if (!liveSub) {
        throw new Error(`号码「${profile.label}」对应的订阅 subId=${profile.subscriptionId} 已不在活跃列表，禁止回退其他卡`);
      }
      if (profile.iccid && liveSub.iccid && profile.iccid !== liveSub.iccid) {
        throw new Error(`号码「${profile.label}」目标 ICCID 与当前活跃卡不一致，已拒绝以防错卡`);
      }
      if (op === 'dial' && !profile.phoneAccountReady) {
        throw new Error(`号码「${profile.label}」未映射到可用的 PhoneAccountHandle，禁止回退其他卡拨号`);
      }
      return {
        subscriptionId: profile.subscriptionId,
        attribution: {
          subscriptionId: profile.subscriptionId,
          localNumber: profile.phoneNumber || '',
          localIccid: profile.iccid || '',
          localLabel: profile.label || '',
          localProfileId: profile.id,
        },
      };
    }

    if (args.subscriptionId !== undefined) {
      const match = profiles.find(p => p.subscriptionId === args.subscriptionId);
      if (!match || !match.active) {
        throw new Error(`订阅 subId=${args.subscriptionId} 当前未激活，禁止静默回退其他卡`);
      }
      if (op === 'dial' && !match.phoneAccountReady) {
        throw new Error(`订阅 subId=${args.subscriptionId} 未映射到可用的 PhoneAccountHandle，禁止回退错卡`);
      }
      return {
        subscriptionId: args.subscriptionId,
        attribution: {
          subscriptionId: args.subscriptionId,
          localNumber: match.phoneNumber || '',
          localIccid: match.iccid || '',
          localLabel: match.label || '',
          localProfileId: match.id,
        },
      };
    }

    return { subscriptionId: undefined, attribution: null };
  }

  function publishState(entry) {
    entry.state.profiles = buildProfiles(entry);
    entry.state.webrtc = transport.webrtcState(entry.id);
    broadcast({ t: 'host_state', hostId: entry.id, host: { ...entry.state } });
  }

  function emitAlert(entry, kind, title, body, extra = null) {
    broadcast({
      t: 'alert',
      hostId: entry.id,
      kind,
      title,
      body,
      at: Date.now(),
      ...(extra && typeof extra === 'object' ? extra : {}),
    });
  }

  function scheduleOfflineAlert(entry) {
    clearTimeout(entry.offlineTimer);
    entry.offlineTimer = setTimeout(() => {
      if (closed || transport.available(entry.id) || entry.offlineNotified) return;
      entry.offlineNotified = true;
      emitAlert(entry, 'host_offline', `${entry.name} 已离线`, '托管连接已断开，请检查手机网络或特权进程状态');
    }, config.telephony.offlineNoticeDelayMs);
  }

  function storeSms(entry, row, announce = true) {
    const attribution = resolveAttributionBySubId(entry, row.subscriptionId);
    const { isNewIncoming, message } = store.upsertSms(entry.id, row, attribution);
    if (isNewIncoming && announce) {
      broadcast({ t: 'sms', hostId: entry.id, message });
      const localTag = message.localNumber || message.localLabel;
      emitAlert(
        entry,
        'sms',
        `新短信 · ${message.number}${localTag ? ` → ${localTag}` : ''}`,
        message.body.slice(0, 120),
        { smsId: message.id, number: message.number }
      );
    }
  }

  const transport = transportFactory(config, {
    enableWebRtc,
    onScreen(hostId, message) {
      broadcast({ t: 'screen', hostId, ...message });
    },
    onConnection(hostId, connected) {
      const entry = hosts.get(hostId);
      if (!entry) return;
      clearTimeout(entry.offlineTimer);
      if (connected) {
        if (entry.offlineNotified) {
          entry.offlineNotified = false;
          emitAlert(entry, 'host_online', `${entry.name} 已恢复在线`, '托管连接与信令已重新建立');
        }
      } else if (!closed) {
        scheduleOfflineAlert(entry);
      }
      entry.pcmHistory = [];
      entry.mediaDiagnostics = null;
      for (const listener of entry.connectionListeners) listener(connected);
      entry.state = {
        ...entry.state,
        connected: false,
        error: connected ? '同步设备状态' : '托管端离线，数据可能陈旧',
      };
      publishState(entry);
      if (connected) void refreshHost(entry);
    },

    onPcm(hostId, pcm) {
      const entry = hosts.get(hostId);
      if (!entry || entry.state.call.state === 'idle') return;
      if (entry.state.call.state !== 'ringing') {
        entry.pcmHistory.push({ pcm, answered: callAnswered(entry.state.call) });
        if (entry.pcmHistory.length > 250) entry.pcmHistory.shift();
      }
      for (const listener of entry.audioListeners) listener(pcm);
    },

    onEvent(hostId, message) {
      const entry = hosts.get(hostId);
      if (!entry) return;
      try {
        if (message.event === 'call') {
          const prevCall = entry.state.call;
          const call = validateCall(message.data);
          let attribution = resolveAttributionBySubId(entry, call.subscriptionId);
          if (!attribution && entry.pendingDialAttribution && call.state !== 'idle') {
            attribution = entry.pendingDialAttribution;
          }
          const recordId = store.observeCall(entry.id, call, attribution);
          if (call.state === 'idle') entry.pendingDialAttribution = null;
          entry.state = { ...entry.state, call, callRecordId: recordId, at: Date.now() };
          publishState(entry);
          if (call.state === 'ringing' && prevCall.state !== 'ringing') {
            const localTag = attribution?.localNumber || attribution?.localLabel;
            emitAlert(
              entry,
              'incoming_call',
              `来电 · ${call.number || '未知号码'}`,
              `${entry.name}${localTag ? ` (${localTag})` : ''} 正在振铃`
            );
          }
          if (call.state === 'idle' || call.state === 'ringing') entry.pcmHistory = [];
          for (const listener of entry.callListeners) listener(call);
        } else if (message.event === 'media_diagnostics') {
          entry.mediaDiagnostics = { ...validateDeviceAudio(message.data), at: Date.now() };
        } else if (message.event === 'media') {
          for (const listener of entry.connectionListeners) listener(message.data?.active === true);
        } else if (message.event === 'sms') {
          storeSms(entry, message.data, true);
        } else if (message.event === 'sms_status') {
          const d = message.data;
          if (!d || typeof d.id !== 'string' || !['sent', 'delivered'].includes(d.phase) || !Number.isInteger(d.resultCode)) {
            throw new Error('无效短信回执');
          }
          broadcast({ t: 'sms_status', hostId: entry.id, receipt: d });
        } else if (message.event === 'error') {
          entry.state = { ...entry.state, error: String(message.data?.message || '桥接错误') };
          publishState(entry);
        }
      } catch (error) {
        entry.state = { ...entry.state, error: error.message };
        publishState(entry);
      }
    },
  });

  async function syncHost(entry, { force = false } = {}) {
    if (entry.syncing || closed || !transport.available(entry.id)) return;
    if (entry.switching && !force) return;
    entry.syncing = true;
    try {
      const status = await transport.request(entry.id, 'status');
      status.call = validateCall(status.call);
      if (!Array.isArray(status.subscriptions) || !Number.isSafeInteger(status.highestSmsId)) {
        throw new Error('无效桥接状态');
      }
      // Refresh subscriptions & profiles BEFORE storing synced SMS so attribution snapshots are accurate
      entry.state.subscriptions = status.subscriptions;
      entry.state.profiles = buildProfiles(entry);
      backfillConfirmedSmsAttribution(entry);

      const watermark = store.getMeta(entry.id, 'smsAfterId');
      const isInitial = watermark === null;
      let afterId = isInitial ? Math.max(0, status.highestSmsId - 50) : Number(watermark);
      // 新短信由托管端事件实时推送；仅在首次同步或水位落后时才拉取历史，避免每次轮询都查询手机短信库。
      if (isInitial || force || status.highestSmsId > afterId) {
        for (;;) {
          const page = await transport.request(entry.id, 'history', { afterId, limit: 100 });
          for (const row of page.messages) {
            storeSms(entry, row, !isInitial);
            afterId = Math.max(afterId, row.id);
          }
          store.setMeta(entry.id, 'smsAfterId', afterId);
          if (!page.nextId) break;
        }
        if (isInitial && status.highestSmsId > afterId) {
          store.setMeta(entry.id, 'smsAfterId', status.highestSmsId);
        }
      }
      if (entry.state.call.at && entry.state.call.at > status.call.at) {
        status.call = entry.state.call;
      }
      const callAttr = resolveAttributionBySubId(entry, status.call.subscriptionId);
      const recordId = store.observeCall(entry.id, status.call, callAttr);
      entry.state = {
        ...entry.state,
        ...status,
        id: entry.id,
        name: entry.name,
        callRecordId: recordId,
        battery: status.battery && typeof status.battery === 'object' ? status.battery : entry.state.battery ?? null,
        switchCapability: status.switchCapability ?? {
          method: 'stk_ui',
          available: false,
          locked: null,
          reason: '当前托管 APK 版本未上报切卡能力',
        },
        connected: true,
        at: Date.now(),
        error: null,
      };
      publishState(entry);
      for (const listener of entry.callListeners) listener(entry.state.call);
    } catch (error) {
      entry.state = { ...entry.state, connected: false, error: error.message };
      publishState(entry);
    } finally {
      entry.syncing = false;
    }
  }

  function refreshHost(entry, options = {}) {
    if (closed) return Promise.resolve();
    if (entry.switching && !options.force) return Promise.resolve();
    return (entry.syncTask ??= syncHost(entry, options).finally(() => {
      entry.syncTask = null;
    }));
  }

  const refreshTimer = setInterval(() => {
    for (const entry of hosts.values()) {
      if (transport.available(entry.id) && !entry.switching) void refreshHost(entry);
    }
  }, 60000);
  refreshTimer.unref();

  // Initialize profile views even before host connects
  for (const entry of hosts.values()) {
    entry.state.profiles = buildProfiles(entry);
  }

  return {
    listHosts() {
      return [...hosts.values()].map(entry => ({
        ...entry.state,
        profiles: buildProfiles(entry),
        webrtc: transport.webrtcState(entry.id),
      }));
    },

    getHostState(hostId) {
      const entry = requireHost(hostId);
      return {
        ...entry.state,
        profiles: buildProfiles(entry),
        webrtc: transport.webrtcState(entry.id),
      };
    },

    listProfiles(hostId) {
      const entry = requireHost(hostId);
      return buildProfiles(entry);
    },

    upsertProfile(hostId, profileId, raw) {
      const entry = requireHost(hostId);
      validateProfileId(profileId);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('配置数据无效');
      }
      const allowed = ['label', 'phoneNumber', 'iccid', 'slot', 'switchTarget'];
      if (Object.keys(raw).some(k => !allowed.includes(k))) {
        throw new Error('配置包含未知字段');
      }
      const label = raw.label === undefined || raw.label === null ? '' : String(raw.label).trim();
      if (label.length > 64) throw new Error('别名长度不能超过 64');
      const phoneNumber = raw.phoneNumber === undefined || raw.phoneNumber === null ? '' : String(raw.phoneNumber).trim();
      if (phoneNumber && !PHONE_NUMBER_RE.test(phoneNumber)) {
        throw new Error('本机号码需为 3–20 位数字，可带前导 +');
      }
      const iccid = raw.iccid === undefined || raw.iccid === null ? '' : String(raw.iccid).trim();
      if (iccid && !ICCID_RE.test(iccid)) {
        throw new Error('ICCID 需为 18–22 位数字');
      }
      let slot = null;
      if (raw.slot !== undefined && raw.slot !== null && raw.slot !== '') {
        const n = Number(raw.slot);
        if (!Number.isInteger(n) || n < 0 || n > 1) throw new Error('卡槽必须为 0 或 1');
        slot = n;
      }
      const switchTarget = raw.switchTarget === undefined || raw.switchTarget === null ? '' : String(raw.switchTarget).trim();
      if (switchTarget.length > 64) throw new Error('STK 切换菜单名不能超过 64 字符');

      store.upsertProfile(entry.id, { id: profileId, label, phoneNumber, iccid, slot, switchTarget });
      publishState(entry);
      return buildProfiles(entry).find(p => p.id === profileId) ?? null;
    },

    deleteProfile(hostId, profileId) {
      const entry = requireHost(hostId);
      validateProfileId(profileId);
      const deleted = store.deleteProfile(entry.id, profileId);
      publishState(entry);
      return deleted;
    },

    async switchProfile(hostId, profileId, { confirm = false, timeoutMs = 35000, registrationWaitMs = 12000 } = {}) {
      const entry = requireHost(hostId);
      validateProfileId(profileId);
      if (confirm !== true) {
        throw new Error('切换非激活号码必须显式确认（confirm: true）');
      }
      if (!entry.state.connected || !transport.available(entry.id)) {
        throw new Error('托管设备离线，无法切换号码');
      }
      if (entry.state.call.state !== 'idle') {
        throw new Error('当前有通话进行中，禁止切换 SIM 卡');
      }
      if (entry.switching) {
        throw new Error('该设备正在执行切卡，请稍候');
      }
      const cooldownMs = 15000;
      const sinceLastSwitch = Date.now() - (entry.lastSwitchFinishedAt || 0);
      if (entry.lastSwitchFinishedAt && sinceLastSwitch < cooldownMs) {
        const waitSec = Math.max(1, Math.ceil((cooldownMs - sinceLastSwitch) / 1000));
        throw new Error(`刚完成过一次切卡，为保护 BeeSIM 卡槽状态，请 ${waitSec} 秒后再试`);
      }
      const profiles = buildProfiles(entry);
      const target = profiles.find(p => p.id === profileId);
      if (!target) throw new Error(`未找到号码配置 ${profileId}`);
      if (target.active) {
        const ready = isServiceReady(target);
        const regState = ready ? 'ready' : (target.iwlanRegistered === true ? 'iwlan_only' : 'not_ready');
        return {
          switched: false,
          alreadyActive: true,
          matched: true,
          activated: true,
          serviceReady: ready,
          registrationState: regState,
          registrationTimedOut: false,
          profile: target,
          host: this.getHostState(hostId),
        };
      }
      if (!target.iccid || !ICCID_RE.test(target.iccid)) {
        throw new Error(`号码「${target.label}」缺少合法的 18–22 位目标 ICCID，拒绝执行无可靠目标的切卡`);
      }
      const targetLabel = target.switchTarget || target.iccid;

      const targetSlot = target.slot === 0 || target.slot === 1 ? target.slot : 1;
      const deviceTimeoutMs = Math.max(10000, Math.min(60000, Number(timeoutMs) || 45000));
      const transportTimeoutMs = deviceTimeoutMs + 20000;
      const regWaitBudgetMs = Math.max(0, Math.min(30000, Number(registrationWaitMs) ?? 12000));

      entry.switching = true;
      try {
        let result = null;
        let disconnectedDuringSwitch = false;
        try {
          result = await transport.request(
            entry.id,
            'switch_profile',
            {
              targetLabel,
              expectedIccid: target.iccid,
              slot: targetSlot,
              timeoutMs: deviceTimeoutMs,
            },
            undefined,
            { timeoutMs: transportTimeoutMs }
          );
        } catch (err) {
          // Airplane mode / SIM refresh can momentarily drop WSS; wait for host reconnect and verify real ICCID
          if (/断开|重连|超时/.test(err.message)) {
            disconnectedDuringSwitch = true;
            const reconnectDeadline = Date.now() + 25000;
            while (!closed && Date.now() < reconnectDeadline) {
              if (transport.available(entry.id)) {
                await refreshHost(entry, { force: true });
                const check = buildProfiles(entry).find(p => p.id === profileId) ?? null;
                if (check && check.active && check.iccid === target.iccid && check.slot === targetSlot) {
                  result = { matched: true, detail: '切卡期间网络短暂重连，重连后已核实目标 ICCID 激活' };
                  break;
                }
              }
              await new Promise(r => setTimeout(r, 1500));
            }
            if (!result) throw err;
          } else {
            throw err;
          }
        }
        if (!disconnectedDuringSwitch) {
          await refreshHost(entry, { force: true });
        }

        let updated = buildProfiles(entry).find(p => p.id === profileId) ?? null;
        const verifyActivated = p =>
          Boolean(
            result?.matched === true &&
            p &&
            p.active &&
            Number.isInteger(p.subscriptionId) &&
            p.subscriptionId > 0 &&
            p.iccid === target.iccid &&
            p.slot === targetSlot
          );

        let activated = verifyActivated(updated);
        const settleDeadline = Date.now() + regWaitBudgetMs;
        while (activated && !isServiceReady(updated) && Date.now() < settleDeadline) {
          await new Promise(r => setTimeout(r, Math.min(1500, Math.max(50, settleDeadline - Date.now()))));
          await refreshHost(entry, { force: true });
          updated = buildProfiles(entry).find(p => p.id === profileId) ?? null;
          activated = verifyActivated(updated);
        }

        const serviceReady = Boolean(activated && isServiceReady(updated));
        const registrationState = !activated
          ? 'not_activated'
          : serviceReady
            ? 'ready'
            : (updated?.iwlanRegistered === true ? 'iwlan_only' : 'not_ready');
        const registrationTimedOut = Boolean(activated && !serviceReady);

        return {
          switched: true,
          alreadyActive: false,
          matched: activated,
          activated,
          serviceReady,
          registrationState,
          registrationTimedOut,
          detail: result?.detail || '',
          profile: updated ?? target,
          host: this.getHostState(hostId),
        };
      } finally {
        entry.switching = false;
        entry.lastSwitchFinishedAt = Date.now();
      }
    },

    mediaDiagnostics(hostId) {
      return requireHost(hostId).mediaDiagnostics;
    },

    getSms(hostId, smsId) {
      getEntry(hostId);
      return store.getSmsById(hostId, smsId);
    },
    listSms(hostId, query) {
      requireHost(hostId);
      return store.listSms(hostId, query);
    },

    listCalls(hostId, query) {
      requireHost(hostId);
      return store.listCalls(hostId, query);
    },

    async prepareMedia(hostId) {
      const entry = requireHost(hostId);
      if (!entry.state.connected || !entry.state.call.precise) {
        throw new Error('精确通话信令尚未就绪');
      }
      if (entry.state.call.state === 'idle') {
        entry.pcmHistory = [];
        entry.mediaDiagnostics = null;
      }
      return transport.request(hostId, 'media_prepare', { mode: 'human' });
    },

    stopMedia(hostId) {
      requireHost(hostId);
      if (transport.available(hostId)) {
        return transport.request(hostId, 'media_stop').catch(() => {});
      }
      return Promise.resolve();
    },

    sendPcm(hostId, pcm) {
      return transport.sendPcm(hostId, pcm);
    },

    sendScreen(hostId, value) {
      requireHost(hostId);
      return transport.sendScreen(hostId, value);
    },

    onPcm(hostId, listener, { replay = false } = {}) {
      const entry = requireHost(hostId);
      if (replay) {
        for (const frame of entry.pcmHistory) listener(frame.pcm);
      }
      entry.audioListeners.add(listener);
      return () => entry.audioListeners.delete(listener);
    },

    onCall(hostId, listener) {
      const entry = requireHost(hostId);
      entry.callListeners.add(listener);
      return () => entry.callListeners.delete(listener);
    },

    onConnection(hostId, listener) {
      const entry = requireHost(hostId);
      entry.connectionListeners.add(listener);
      return () => entry.connectionListeners.delete(listener);
    },

    attachHost(socket) {
      transport.attach(socket);
    },

    refreshAll() {
      for (const entry of hosts.values()) {
        if (transport.available(entry.id) && !entry.switching) void refreshHost(entry);
      }
    },

    start() {
      for (const entry of hosts.values()) {
        scheduleOfflineAlert(entry);
      }
    },

    async request(hostId, raw, websocket = false) {
      const entry = requireHost(hostId);
      const request = validateRequest(raw, websocket);
      const { id, op, args } = request;
      if (!SIDE_EFFECTS.has(op)) {
        const data = await transport.request(entry.id, op, args);
        if (op === 'history' && Array.isArray(data?.messages)) {
          for (const row of data.messages) storeSms(entry, row, false);
        }
        return data;
      }
      const hash = createHash('sha256')
        .update(JSON.stringify({ op, args: Object.fromEntries(Object.entries(args).sort()) }))
        .digest('hex');
      const previous = store.getCommand(entry.id, id);
      if (previous) {
        if (previous.hash !== hash) throw new Error('相同 id 的请求内容不同');
        if (entry.activeCommands.has(id)) return entry.activeCommands.get(id);
        if (previous.result) {
          const saved = JSON.parse(previous.result);
          if (saved.ok) return saved.data;
          throw new Error(saved.error);
        }
        throw new Error('此请求曾下发，结果未知；不会再次执行');
      }
      if (!entry.state.connected || !transport.available(entry.id)) {
        throw new Error('托管设备离线，未下发');
      }

      // Resolve and strictly validate target SIM/profile before dispatching to host (no silent fallback!)
      let wireArgs = { ...args };
      let targetAttribution = null;
      if (op === 'dial' || op === 'send') {
        const resolved = resolveTargetSubscription(entry, args, op);
        delete wireArgs.profileId;
        if (resolved.subscriptionId !== undefined) {
          wireArgs.subscriptionId = resolved.subscriptionId;
        }
        targetAttribution = resolved.attribution;
      }

      store.insertCommand(entry.id, id, hash);
      if (op === 'dial' && targetAttribution) {
        entry.pendingDialAttribution = targetAttribution;
      }
      const operation = (async () => {
        try {
          const data = await transport.request(entry.id, op, wireArgs, id);
          store.finishCommand(entry.id, id, { ok: true, data });
          return data;
        } catch (error) {
          if (op === 'dial') entry.pendingDialAttribution = null;
          store.finishCommand(entry.id, id, { ok: false, error: error.message });
          throw error;
        } finally {
          entry.activeCommands.delete(id);
        }
      })();
      entry.activeCommands.set(id, operation);
      return operation;
    },

    close() {
      closed = true;
      clearInterval(refreshTimer);
      for (const entry of hosts.values()) clearTimeout(entry.offlineTimer);
      transport.close();
      const inflight = [];
      for (const entry of hosts.values()) {
        inflight.push(...entry.activeCommands.values());
        if (entry.syncTask) inflight.push(entry.syncTask);
      }
      return Promise.allSettled(inflight).then(() => {
        if (ownsStore) store.close();
      });
    },
  };
}
