export type CallPhase =
  | 'unknown'
  | 'idle'
  | 'dialing'
  | 'alerting'
  | 'active'
  | 'holding'
  | 'incoming'
  | 'waiting'
  | 'disconnecting'
  | 'disconnected';

export const CALL_LABELS: Record<CallPhase, string> = {
  unknown: '精确状态未知',
  idle: '空闲',
  dialing: '正在拨号',
  alerting: '对方响铃中',
  active: '已接通',
  holding: '通话保持中',
  incoming: '来电振铃',
  waiting: '来电等待',
  disconnecting: '正在挂断',
  disconnected: '已挂断',
};

export interface CallState {
  state: 'unknown' | 'idle' | 'ringing' | 'offhook';
  number: string;
  at: number | null;
  subscriptionId?: number | null;
  phase?: CallPhase;
  precise?: boolean;
  foreground?: CallPhase;
  background?: CallPhase;
  ringing?: CallPhase;
  disconnectCause?: number | null;
  preciseDisconnectCause?: number | null;
  imsDisconnectCause?: { code: number; extraCode: number; message: string | null } | null;
}

export function callLabel(call: CallState): string {
  return CALL_LABELS[call.phase ?? (call.state === 'idle' ? 'idle' : 'unknown')];
}

export interface SubscriptionInfo {
  id: number;
  slot: number;
  label: string;
  active?: boolean;
  iccid?: string;
  phoneNumber?: string;
  phoneNumberSource?: string;
  phoneAccountId?: string | null;
  cellularState?: string;
  cellularNetworkType?: string;
  iwlanRegistered?: boolean | null;
  imsRegistered?: boolean | null;
  imsRegistrationTech?: string;
  wifiCallingEnabled?: boolean | null;
  wifiCallingRegistered?: boolean | null;
}

export interface NumberProfile {
  id: string;
  hostId: string;
  label: string;
  phoneNumber: string;
  boundNumber: string;
  detectedNumber: string;
  phoneNumberSource: string;
  iccid: string;
  slot: number | null;
  subscriptionId: number | null;
  active: boolean;
  displayName: string;
  carrierName: string;
  mcc: string;
  mnc: string;
  phoneAccountReady: boolean;
  phoneAccountId: string | null;
  cellularState: string;
  cellularNetworkType: string;
  signalLevel?: number | null;
  signalDbm?: number | null;
  iwlanRegistered: boolean | null;
  imsRegistered: boolean | null;
  imsRegistrationTech: string;
  wifiCallingEnabled: boolean | null;
  wifiCallingRegistered: boolean | null;
  switchTarget: string;
  source: 'manual' | 'config' | 'device';
}

export interface SwitchCapability {
  method: string;
  available: boolean;
  locked: boolean | null;
  reason: string;
}

export interface SwitchProfileResult {
  switched: boolean;
  alreadyActive: boolean;
  matched: boolean;
  activated: boolean;
  serviceReady: boolean;
  registrationState: 'ready' | 'iwlan_only' | 'not_ready' | 'not_activated';
  registrationTimedOut: boolean;
  detail?: string;
  profile?: NumberProfile;
}

export interface HostWebRtcState {
  phase: string;
  ice?: string;
  rtpPackets: number;
  decodedFrames: number;
}

export interface HostBatteryState {
  level: number | null;
  charging: boolean;
  full?: boolean;
  plugged: boolean;
  pluggedType?: 'ac' | 'usb' | 'wireless' | 'none';
  temperatureC?: number;
}

export interface HostState {
  id: string;
  name: string;
  connected: boolean;
  at: number | null;
  error: string | null;
  callRecordId?: number | null;
  call: CallState;
  subscriptions: SubscriptionInfo[];
  profiles?: NumberProfile[];
  battery?: HostBatteryState | null;
  switchCapability?: SwitchCapability;
  webrtc?: HostWebRtcState;
}

export interface SmsMessage {
  id: number;
  number: string;
  body: string;
  date: number;
  type: number;
  subscriptionId: number;
  localNumber?: string;
  localIccid?: string;
  localLabel?: string;
  localProfileId?: string;
}

export interface SmsReceipt {
  id: string;
  part: number;
  parts: number;
  resultCode: number;
  phase: 'sent' | 'delivered';
  deliveryStatus?: number;
}

export interface CallRecord {
  id: number;
  hostId: string;
  number: string;
  direction: 'incoming' | 'outgoing';
  startedAt: number;
  activeAt: number | null;
  endedAt: number | null;
  phase: CallPhase;
  disconnectCause: number | null;
  preciseDisconnectCause: number | null;
  imsCode: number | null;
  subscriptionId?: number | null;
  localNumber?: string;
  localIccid?: string;
  localLabel?: string;
  localProfileId?: string;
}

export interface AlertItem {
  id: string;
  hostId: string;
  kind: 'incoming_call' | 'sms' | 'host_offline' | 'host_online';
  title: string;
  body: string;
  at: number;
  smsId?: number;
  number?: string;
}

export interface CaptureDiagnostics {
  trackEnabled: boolean;
  trackMuted: boolean;
  trackState: 'live' | 'ended' | 'absent';
  senderBound: boolean;
  direction: RTCRtpTransceiverDirection | 'stopped' | 'unknown';
  packets: number;
  bytes: number;
  audioLevel: number | null;
  captureLevel: number | null;
  processing: boolean;
  at?: number;
}

export interface AudioMeter {
  frames: number;
  nonSilentFrames: number;
  rms: number;
  peak: number;
  dbfs: number;
}

export interface UplinkDiagnostics {
  at: number;
  rtp: { packets: number; bytes: number; lost: number; newPackets: number; newBytes: number; audioLevel: number | null };
  decoded: AudioMeter;
  forwarded: AudioMeter;
  input: { sampleRate: number; channels: number; bits: number } | null;
  sendDrops: number;
  gateOpen: boolean;
  foreground: string;
  capture: CaptureDiagnostics | null;
  device: {
    at: number;
    receivedFrames: number;
    receivedNonSilent: number;
    writtenFrames: number;
    writtenNonSilent: number;
    queueDrops: number;
    receivedLevel: number;
    writtenLevel: number;
    gate: string;
    mode: number;
    route: number;
    output?: number;
    outputFlags?: number;
    profileVerified?: boolean;
    session?: number;
    txReopens?: number;
  } | null;
}

export interface MediaState {
  active: boolean;
  ready?: boolean;
  phase?: string;
  bufferedMs?: number;
  firstDownlinkMs?: number | null;
  downlinkFrames?: number;
  uplinkFrames?: number;
  gatedFrames?: number;
  diagnostics?: UplinkDiagnostics | null;
}

export type HostCommand =
  | { op: 'status' | 'answer' | 'hangup'; args: Record<string, never> }
  | { op: 'history'; args: { limit?: number; beforeId?: number; afterId?: number } }
  | { op: 'dial'; args: { number: string; profileId?: string; subscriptionId?: number } }
  | { op: 'send'; args: { number: string; body: string; profileId?: string; subscriptionId?: number } };

export interface CommandResult {
  id: string;
  hostId: string;
  ok: boolean;
  data?: { messages?: SmsMessage[]; nextId?: number; accepted?: boolean; parts?: number; subscriptionId?: number };
  error?: string;
}

export type MediaEvent =
  | { t: 'media'; hostId: string; event: 'state'; media: MediaState }
  | { t: 'media'; hostId: string; event: 'answer'; sdp: string }
  | { t: 'media'; hostId: string; event: 'candidate'; candidate: RTCIceCandidateInit }
  | { t: 'media'; hostId: string; event: 'ended' | 'error'; message: string };

export type ScreenEvent =
  | { t: 'screen'; hostId: string; event: 'answer'; sdp: string }
  | { t: 'screen'; hostId: string; event: 'candidate'; candidate: RTCIceCandidateInit }
  | { t: 'screen'; hostId: string; event: 'ended' | 'error'; message: string };
