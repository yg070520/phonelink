import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CompositionEvent as ReactCompositionEvent,
  type FormEvent as ReactFormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Battery,
  BatteryCharging,
  ChevronRight,
  CornerUpLeft,
  Download,
  Edit2,
  Keyboard,
  LogOut,
  Moon,
  Plus,
  RefreshCw,
  Shield,
  Sun,
  Trash2,
  Monitor,
} from 'lucide-react';
import { useClient } from '../lib/client';
import { useCellularAudio } from '../lib/audio';
import type { ThemeMode } from '../lib/theme';
import { isNativeApp, openNativeSettings, setNativeKeepAlive, triggerNativeLogout, useNativeBridge } from '../lib/native';
import type { NumberProfile, ScreenEvent, SwitchProfileResult } from '../lib/types';
import { formatSwitchResultFeedback, ProfileStatusBadges, SwitchProgress } from '../components/ProfilePicker';

interface ProfileFormState {
  id: string;
  label: string;
  phoneNumber: string;
  iccid: string;
  slot: string;
  switchTarget: string;
  editingExisting: boolean;
}

const EMPTY_FORM: ProfileFormState = {
  id: '',
  label: '',
  phoneNumber: '',
  iccid: '',
  slot: '',
  switchTarget: '',
  editingExisting: false,
};

const TAP_DRAG_THRESHOLD_PX = 10;
const SCREEN_SWIPE_DURATION_MS = 260;
const SCREEN_TEXT_BATCH_MS = 20;
const SCREEN_TEXT_MAX_CHARS = 2000;
const SCREEN_SPECIAL_KEYS: Record<string, string> = {
  Backspace: 'backspace',
  Enter: 'enter',
  Delete: 'delete',
  Tab: 'tab',
  Escape: 'escape',
  ArrowLeft: 'arrowleft',
  ArrowRight: 'arrowright',
  ArrowUp: 'arrowup',
  ArrowDown: 'arrowdown',
  Home: 'home',
  End: 'end',
};
const SCREEN_SWIPES: Record<'up' | 'down' | 'left' | 'right', { x1: number; y1: number; x2: number; y2: number }> = {
  up: { x1: 0.5, y1: 0.72, x2: 0.5, y2: 0.28 },
  down: { x1: 0.5, y1: 0.28, x2: 0.5, y2: 0.72 },
  left: { x1: 0.72, y1: 0.5, x2: 0.28, y2: 0.5 },
  right: { x1: 0.28, y1: 0.5, x2: 0.72, y2: 0.5 },
};

function normalizeVideoPoint(
  video: HTMLVideoElement,
  clientX: number,
  clientY: number
): { x: number; y: number } | null {
  const rect = video.getBoundingClientRect();
  const videoWidth = video.videoWidth;
  const videoHeight = video.videoHeight;
  if (rect.width <= 0 || rect.height <= 0 || videoWidth <= 0 || videoHeight <= 0) return null;

  // Matches object-fit: contain; ignores black bars outside the rendered video frame.
  const scale = Math.min(rect.width / videoWidth, rect.height / videoHeight);
  const renderedWidth = videoWidth * scale;
  const renderedHeight = videoHeight * scale;
  const left = rect.left + (rect.width - renderedWidth) / 2;
  const top = rect.top + (rect.height - renderedHeight) / 2;
  const localX = clientX - left;
  const localY = clientY - top;
  if (localX < 0 || localY < 0 || localX > renderedWidth || localY > renderedHeight) return null;

  return {
    x: Math.min(1, Math.max(0, localX / renderedWidth)),
    y: Math.min(1, Math.max(0, localY / renderedHeight)),
  };
}

function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function ScreenViewer({
  hostId,
  hostName,
  iceServers,
  sendScreen,
  onScreenEvent,
  onClose,
}: {
  hostId: string;
  hostName: string;
  iceServers: RTCIceServer[];
  sendScreen: (payload: Record<string, unknown>) => boolean;
  onScreenEvent: (listener: (event: ScreenEvent) => void) => () => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const pointerRef = useRef<{ pointerId: number; startX: number; startY: number; dragged: boolean } | null>(null);
  const keyboardRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const committedRef = useRef(false);
  const pendingTextRef = useRef('');
  const flushTimerRef = useRef<number | null>(null);
  const [status, setStatus] = useState('正在建立屏幕连接…');
  const nativeApp = isNativeApp();

  const handlePointerDown = (event: ReactPointerEvent<HTMLVideoElement>) => {
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    if (event.pointerType === 'mouse') focusKeyboard();
    pointerRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragged: false,
    };
    // 不拦截原生触摸：拖动时由浏览器滚动页面，把未显示完的投屏画面滑出来。
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLVideoElement>) => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.pointerId !== event.pointerId || pointer.dragged) return;
    if (Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) > TAP_DRAG_THRESHOLD_PX) {
      pointer.dragged = true;
    }
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLVideoElement>, cancelled: boolean) => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    pointerRef.current = null;
    if (cancelled || pointer.dragged) return;
    const video = videoRef.current;
    if (!video) return;
    const point = normalizeVideoPoint(video, event.clientX, event.clientY);
    if (!point) return;
    sendScreen({ t: 'screen', hostId, op: 'tap', x: point.x, y: point.y });
  };

  const sendSwipe = (direction: 'up' | 'down' | 'left' | 'right') => {
    sendScreen({ t: 'screen', hostId, op: 'swipe', ...SCREEN_SWIPES[direction], durationMs: SCREEN_SWIPE_DURATION_MS });
  };

  const sendBack = () => {
    sendScreen({ t: 'screen', hostId, op: 'back' });
  };

  const sendTextNow = useCallback(
    (text: string) => {
      let remaining = text;
      while (remaining.length > 0) {
        let end = Math.min(remaining.length, SCREEN_TEXT_MAX_CHARS);
        if (end < remaining.length) {
          const code = remaining.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end -= 1;
        }
        const chunk = remaining.slice(0, end);
        remaining = remaining.slice(end);
        if (chunk) sendScreen({ t: 'screen', hostId, op: 'text', text: chunk });
      }
    },
    [hostId, sendScreen]
  );

  const flushPendingText = useCallback(() => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const text = pendingTextRef.current;
    pendingTextRef.current = '';
    if (text) sendTextNow(text);
  }, [sendTextNow]);

  const queueText = useCallback(
    (text: string) => {
      if (!text) return;
      pendingTextRef.current += text;
      if (pendingTextRef.current.length >= SCREEN_TEXT_MAX_CHARS) {
        flushPendingText();
        return;
      }
      if (flushTimerRef.current === null) {
        flushTimerRef.current = window.setTimeout(() => {
          flushTimerRef.current = null;
          const pending = pendingTextRef.current;
          pendingTextRef.current = '';
          if (pending) sendTextNow(pending);
        }, SCREEN_TEXT_BATCH_MS);
      }
    },
    [flushPendingText, sendTextNow]
  );

  const sendSpecialKey = useCallback(
    (key: string) => {
      flushPendingText();
      sendScreen({ t: 'screen', hostId, op: 'key', key });
    },
    [flushPendingText, hostId, sendScreen]
  );

  const focusKeyboard = () => {
    const input = keyboardRef.current;
    if (!input) return;
    try {
      input.focus({ preventScroll: true });
    } catch {
      input.focus();
    }
  };

  useEffect(() => {
    if (window.matchMedia?.('(pointer: fine)').matches) focusKeyboard();
    return () => flushPendingText();
  }, [flushPendingText]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && target !== keyboardRef.current) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return;
      }
      const special = SCREEN_SPECIAL_KEYS[event.key];
      if (special) {
        event.preventDefault();
        sendSpecialKey(special);
        return;
      }
      if (event.key.length === 1) {
        event.preventDefault();
        queueText(event.key);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [queueText, sendSpecialKey]);

  const handleCompositionStart = () => {
    composingRef.current = true;
    committedRef.current = false;
  };

  const handleCompositionEnd = (event: ReactCompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    committedRef.current = true;
    const text = event.data || event.currentTarget.value;
    event.currentTarget.value = '';
    window.setTimeout(() => {
      committedRef.current = false;
    }, 0);
    if (text) queueText(text);
  };

  const handleKeyboardInput = (event: ReactFormEvent<HTMLTextAreaElement>) => {
    const input = event.currentTarget;
    const value = input.value;
    const native = event.nativeEvent as InputEvent;
    if (composingRef.current || native.isComposing) return;
    input.value = '';
    if (native.inputType === 'deleteContentBackward') {
      sendSpecialKey('backspace');
      return;
    }
    if (native.inputType === 'deleteContentForward') {
      sendSpecialKey('delete');
      return;
    }
    if (native.inputType === 'insertLineBreak' || native.inputType === 'insertParagraph') {
      sendSpecialKey('enter');
      return;
    }
    if (committedRef.current) return;
    if (value) queueText(value);
  };

  const controlPad = (
    <div className="screen-pad" role="group" aria-label="屏幕按键" onMouseDown={event => event.preventDefault()}>
      <button type="button" className="screen-pad__key screen-pad__key--up" aria-label="上滑" onClick={() => sendSwipe('up')}>
        <ArrowUp size={20} />
      </button>
      <button type="button" className="screen-pad__key screen-pad__key--left" aria-label="左滑" onClick={() => sendSwipe('left')}>
        <ArrowLeft size={20} />
      </button>
      <button type="button" className="screen-pad__key screen-pad__key--back" aria-label="返回键" onClick={sendBack}>
        <CornerUpLeft size={18} />
      </button>
      <button type="button" className="screen-pad__key screen-pad__key--right" aria-label="右滑" onClick={() => sendSwipe('right')}>
        <ArrowRight size={20} />
      </button>
      <button type="button" className="screen-pad__key screen-pad__key--down" aria-label="下滑" onClick={() => sendSwipe('down')}>
        <ArrowDown size={20} />
      </button>
    </div>
  );

  useEffect(() => {
    const pc = new RTCPeerConnection({ iceServers });
    const pendingCandidates: RTCIceCandidateInit[] = [];
    let remoteSet = false;
    let cancelled = false;

    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.ontrack = event => {
      if (cancelled || !videoRef.current) return;
      videoRef.current.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      setStatus('屏幕已连接，可点击画面操作');
    };
    pc.onconnectionstatechange = () => {
      if (cancelled) return;
      if (pc.connectionState === 'connected') setStatus('屏幕已连接，可点击画面操作');
      else if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) setStatus('屏幕连接已断开');
    };
    pc.onicecandidate = event => {
      if (event.candidate && !cancelled) {
        sendScreen({
          t: 'screen',
          hostId,
          op: 'candidate',
          candidate: event.candidate.toJSON(),
        });
      }
    };

    const off = onScreenEvent(event => {
      if (cancelled || event.hostId !== hostId) return;
      if (event.event === 'answer') {
        void pc.setRemoteDescription({ type: 'answer', sdp: event.sdp }).then(async () => {
          remoteSet = true;
          for (const candidate of pendingCandidates) await pc.addIceCandidate(candidate);
          pendingCandidates.length = 0;
        }).catch(error => setStatus(error instanceof Error ? error.message : '无法接收屏幕画面'));
      } else if (event.event === 'candidate') {
        const candidate = event.candidate;
        if (remoteSet) {
          void pc.addIceCandidate(candidate).catch(() => {});
        } else {
          pendingCandidates.push(candidate);
        }
      } else if (event.event === 'error') {
        setStatus(event.message);
      } else if (event.event === 'ended') {
        setStatus(event.message);
      }
    });

    void (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (!sendScreen({
          t: 'screen',
          hostId,
          op: 'offer',
          sdp: offer.sdp,
        })) {
          setStatus('与服务端的实时连接已断开');
        }
      } catch (error) {
        setStatus(error instanceof Error ? error.message : '无法建立屏幕连接');
      }
    })();

    return () => {
      cancelled = true;
      off();
      sendScreen({ t: 'screen', hostId, op: 'stop' });
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.close();
      if (videoRef.current) videoRef.current.srcObject = null;
      pointerRef.current = null;
    };
  }, [hostId, hostName, iceServers, sendScreen, onScreenEvent]);

  return (
    <div className="subpage" style={{ background: '#090d14' }}>
      <header className="page-header" style={{ background: 'rgba(9,13,20,.92)' }}>
        <div className="page-header__left">
          <button type="button" className="icon-btn" aria-label="返回设置" onClick={onClose}>
            <ArrowLeft size={20} />
          </button>
          <h1 className="page-header__title">{hostName} · 屏幕控制</h1>
        </div>
        <div className="page-header__actions">
          <span className="pill">{status}</span>
        </div>
      </header>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          background: '#090d14',
          position: 'relative',
        }}
      >
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          draggable={false}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={event => handlePointerEnd(event, false)}
          onPointerCancel={event => handlePointerEnd(event, true)}
          onContextMenu={event => event.preventDefault()}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            background: '#090d14',
            userSelect: 'none',
            cursor: 'crosshair',
          }}
        />
        {nativeApp && <div className="screen-pad-floating">{controlPad}</div>}
      </div>
      <textarea
        ref={keyboardRef}
        className="screen-keyboard-capture"
        aria-label="远程键盘输入"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        tabIndex={-1}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onInput={handleKeyboardInput}
      />
      {!nativeApp && (
        <div className="screen-pad-bar">
          <button
            type="button"
            className="screen-keyboard-btn"
            onMouseDown={event => event.preventDefault()}
            onClick={focusKeyboard}
          >
            <Keyboard size={16} />
            唤起输入法
          </button>
          {controlPad}
        </div>
      )}
    </div>
  );
}

export function StatusPage({
  theme,
  onToggleTheme,
}: {
  theme: ThemeMode;
  onToggleTheme: () => void;
}) {
  const {
    hosts,
    activeHost,
    activeHostId,
    setActiveHostId,
    activeMedia,
    wsStatus,
    username,
    logout,
    apiFetch,
    iceServers,
    sendScreen,
    onScreenEvent,
  } = useClient();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const audio = useCellularAudio();
  const native = useNativeBridge();

  const editProfileParam = searchParams.get('editProfile') || '';
  const newProfileParam = searchParams.get('newProfile') === '1';
  const screenParam = searchParams.get('screen') === '1';
  const [form, setForm] = useState<ProfileFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [switchingId, setSwitchingId] = useState('');
  const [confirmSwitchId, setConfirmSwitchId] = useState('');
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'warn' | 'danger' | 'neutral'; text: string; profileId?: string } | null>(null);
  const [apkInfo, setApkInfo] = useState<{
    available: boolean;
    version: string;
    filename: string;
    size: number;
    updatedAt: number | null;
  } | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateMessage, setUpdateMessage] = useState('');
  const [pendingUpdate, setPendingUpdate] = useState<{
    version: string;
    filename: string;
    size: number;
    updatedAt: number | null;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void apiFetch<{ available: boolean; version: string; filename: string; size: number; updatedAt: number | null }>(
      '/api/client/apk/info'
    )
      .then(data => {
        if (active) setApkInfo(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [apiFetch]);

  const hasNewerVersion = Boolean(
    native.isNative &&
      apkInfo?.available &&
      apkInfo.version &&
      (!native.versionName || compareVersions(apkInfo.version, native.versionName) > 0)
  );

  const handleCheckUpdate = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateMessage('');
    try {
      const data = await apiFetch<{
        available: boolean;
        version: string;
        filename: string;
        size: number;
        updatedAt: number | null;
      }>('/api/client/apk/info');
      setApkInfo(data);
      if (!data.available) {
        setUpdateMessage('服务端暂未构建客户端安装包');
        return;
      }
      if (!native.versionName || !data.version || compareVersions(data.version, native.versionName) > 0) {
        setPendingUpdate({
          version: data.version,
          filename: data.filename || 'phonelink-client.apk',
          size: data.size,
          updatedAt: data.updatedAt,
        });
      } else {
        setUpdateMessage(`当前已是最新版本 v${native.versionName}`);
      }
    } catch (err) {
      setUpdateMessage(err instanceof Error ? err.message : '检查更新失败');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const triggerApkDownload = (filename: string) => {
    const a = document.createElement('a');
    a.href = '/api/client/apk';
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const profiles = activeHost?.profiles ?? [];
  const capture = audio.capture ?? activeMedia.diagnostics?.capture ?? null;

  // Sync full-screen profile editor with URL history so Android system Back returns to /status
  useEffect(() => {
    if (newProfileParam) {
      setForm(cur => (cur && !cur.editingExisting ? cur : { ...EMPTY_FORM }));
      return;
    }
    if (editProfileParam) {
      const target = profiles.find(p => p.id === editProfileParam);
      if (target) {
        setForm(cur =>
          cur && cur.editingExisting && cur.id === target.id
            ? cur
            : {
                id: target.id,
                label: target.label,
                phoneNumber: target.boundNumber || target.phoneNumber,
                iccid: target.iccid,
                slot: target.slot != null ? String(target.slot) : '',
                switchTarget: target.switchTarget,
                editingExisting: true,
              }
        );
      }
      return;
    }
    setForm(null);
  }, [newProfileParam, editProfileParam, profiles]);

  const closeEditor = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      const next = new URLSearchParams(searchParams);
      next.delete('editProfile');
      next.delete('newProfile');
      setSearchParams(next, { replace: true });
    }
  };

  const openScreen = () => {
    const next = new URLSearchParams(searchParams);
    next.set('screen', '1');
    setSearchParams(next);
  };

  const closeScreen = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      const next = new URLSearchParams(searchParams);
      next.delete('screen');
      setSearchParams(next, { replace: true });
    }
  };

  const openEdit = (p: NumberProfile) => {
    setFeedback(null);
    const next = new URLSearchParams(searchParams);
    next.set('editProfile', p.id);
    next.delete('newProfile');
    setSearchParams(next);
  };

  const openNew = () => {
    setFeedback(null);
    const next = new URLSearchParams(searchParams);
    next.set('newProfile', '1');
    next.delete('editProfile');
    setSearchParams(next);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form || !activeHostId || saving) return;
    const cleanId = form.id.trim().toLowerCase();
    if (!cleanId) {
      setFeedback({ tone: 'warn', text: '请填写稳定的配置 ID（例如 voxi / dito2）' });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      await apiFetch(`/api/hosts/${encodeURIComponent(activeHostId)}/profiles/${encodeURIComponent(cleanId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          label: form.label.trim(),
          phoneNumber: form.phoneNumber.trim(),
          iccid: form.iccid.trim(),
          slot: form.slot === '' ? null : Number(form.slot),
          switchTarget: form.switchTarget.trim(),
        }),
      });
      closeEditor();
      setFeedback({ tone: 'ok', text: `已保存号码绑定 ${cleanId}` });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (profileId: string) => {
    if (!activeHostId) return;
    setFeedback(null);
    try {
      await apiFetch(`/api/hosts/${encodeURIComponent(activeHostId)}/profiles/${encodeURIComponent(profileId)}`, {
        method: 'DELETE',
      });
      setFeedback({ tone: 'ok', text: `已移除人工绑定 ${profileId}` });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSwitch = async (profile: NumberProfile) => {
    if (!activeHostId || switchingId) return;
    if (confirmSwitchId !== profile.id) {
      setConfirmSwitchId(profile.id);
      return;
    }
    setConfirmSwitchId('');
    setSwitchingId(profile.id);
    setFeedback({ tone: 'neutral', text: `正在切换到 ${profile.label} 并等待激活与注册…`, profileId: profile.id });
    try {
      const res = await apiFetch<SwitchProfileResult>(
        `/api/hosts/${encodeURIComponent(activeHostId)}/profiles/${encodeURIComponent(profile.id)}/switch`,
        {
          method: 'POST',
          body: JSON.stringify({ confirm: true }),
          timeoutMs: 90000,
        }
      );
      setFeedback({ ...formatSwitchResultFeedback(res, profile.label), profileId: profile.id });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : String(err), profileId: profile.id });
    } finally {
      setSwitchingId('');
    }
  };

  const handleUnifiedLogout = async () => {
    await logout();
    if (native.isNative) {
      triggerNativeLogout();
    }
  };

  if (screenParam && activeHost) {
    return (
      <ScreenViewer
        hostId={activeHost.id}
        hostName={activeHost.name}
        iceServers={iceServers}
        sendScreen={sendScreen}
        onScreenEvent={onScreenEvent}
        onClose={closeScreen}
      />
    );
  }

  // --- Full-screen Profile Editor Subpage ---
  if (form) {
    return (
      <div className="subpage">
        <header className="page-header">
          <div className="page-header__left">
            <button type="button" className="icon-btn" aria-label="返回设置" onClick={closeEditor}>
              <ArrowLeft size={20} />
            </button>
            <h1 className="page-header__title">
              {form.editingExisting ? `编辑绑定 · ${form.id}` : '新增号码绑定'}
            </h1>
          </div>
        </header>
        <form className="subpage__body" onSubmit={e => void handleSave(e)}>
          <div className="field">
            <label htmlFor="pf-id">稳定配置 ID</label>
            <input
              id="pf-id"
              className="input mono"
              disabled={form.editingExisting}
              placeholder="如 voxi / dito1 / ct"
              value={form.id}
              onChange={e => setForm({ ...form, id: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="pf-label">展示别名</label>
            <input
              id="pf-label"
              className="input"
              placeholder="如 VOXI / 中国电信"
              value={form.label}
              onChange={e => setForm({ ...form, label: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="pf-number">本机号码</label>
            <input
              id="pf-number"
              className="input mono"
              placeholder="+15550000001"
              value={form.phoneNumber}
              onChange={e => setForm({ ...form, phoneNumber: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="pf-iccid">ICCID（18–22位，可选）</label>
            <input
              id="pf-iccid"
              className="input mono"
              placeholder="89000000000000000001"
              value={form.iccid}
              onChange={e => setForm({ ...form, iccid: e.target.value })}
            />
          </div>
          <div className="field">
            <label>卡槽提示</label>
            <div className="chip-strip">
              {[
                { val: '', label: '自动' },
                { val: '0', label: '卡槽 1' },
                { val: '1', label: '卡槽 2' },
              ].map(opt => (
                <button
                  key={opt.val || 'auto'}
                  type="button"
                  className={`sim-chip ${form.slot === opt.val ? 'sim-chip--selected' : ''}`}
                  onClick={() => setForm({ ...form, slot: opt.val })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <label htmlFor="pf-switch">STK 切换菜单名（可选）</label>
            <input
              id="pf-switch"
              className="input"
              placeholder="如 VOXI / DITO1"
              value={form.switchTarget}
              onChange={e => setForm({ ...form, switchTarget: e.target.value })}
            />
          </div>
          <button type="submit" className="btn btn--full" disabled={saving}>
            {saving ? '保存中…' : '保存绑定'}
          </button>
        </form>
      </div>
    );
  }

  const displayOrigin = native.origin || window.location.origin;
  const displayUser = username || native.username || '已登录';

  return (
    <>
      <header className="page-header">
        <div className="page-header__left">
          <h1 className="page-header__title">设置</h1>
        </div>
        <div className="page-header__actions">
          <span className={`pill ${wsStatus === 'online' ? 'pill--ok' : 'pill--warn'}`}>
            <span className={`dot ${wsStatus === 'online' ? 'dot--ok' : 'dot--warn'}`} />
            {wsStatus === 'online' ? '已连接' : wsStatus === 'connecting' ? '连接中' : '已断开'}
          </span>
        </div>
      </header>

      {/* 1. 应用与通知 */}
      <div className="group-header">
        <span>应用与通知</span>
      </div>
      <div className="settings-group">
        {native.isNative && (
          <>
            <div className="settings-row">
              <div className="settings-row__main">
                <span className="settings-row__label">后台保活与系统通知</span>
                <span className="settings-row__sub">
                  {native.enabled ? native.statusText || '后台常驻已开启' : '已关闭（无常驻通知与推送）'}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={native.enabled}
                aria-label="开关后台保活与通知"
                className={`switch ${native.enabled ? 'switch--on' : ''}`}
                onClick={() => setNativeKeepAlive(!native.enabled)}
              >
                <span className="switch__thumb" />
              </button>
            </div>
            <div
              className="settings-row settings-row--clickable"
              role="button"
              tabIndex={0}
              onClick={openNativeSettings}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') openNativeSettings();
              }}
            >
              <div className="settings-row__main">
                <span className="settings-row__label">后台保活与锁屏来电引导</span>
                <span className="settings-row__sub">按机型适配省电策略、自启动、全屏权限与 5 秒延迟锁屏来电测试</span>
              </div>
              <div className="row" style={{ gap: 4, color: 'var(--text-muted)' }}>
                <Shield size={16} />
                <ChevronRight size={16} />
              </div>
            </div>
          </>
        )}

        <div
          className="settings-row settings-row--clickable"
          role="button"
          tabIndex={0}
          onClick={onToggleTheme}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ' ') onToggleTheme();
          }}
        >
          <div className="settings-row__main">
            <span className="settings-row__label">外观主题</span>
            <span className="settings-row__sub">{theme === 'dark' ? '深色模式' : '浅色模式'}</span>
          </div>
          <span className="pill">
            {theme === 'dark' ? <Moon size={13} /> : <Sun size={13} />}
            {theme === 'dark' ? '深色' : '浅色'}
          </span>
        </div>

        {native.isNative ? (
          <>
            <div
              className="settings-row settings-row--clickable"
              role="button"
              tabIndex={0}
              onClick={() => void handleCheckUpdate()}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') void handleCheckUpdate();
              }}
            >
              <div className="settings-row__main">
                <span className="settings-row__label">检查更新</span>
                <span className="settings-row__sub">
                  {checkingUpdate
                    ? '正在检查新版本…'
                    : updateMessage ||
                      (native.versionName ? `当前版本 v${native.versionName}` : '点击检查服务端最新版本')}
                </span>
              </div>
              <div className="row" style={{ gap: 6 }}>
                {hasNewerVersion && <span className="pill pill--ok">新版本 v{apkInfo?.version}</span>}
                <RefreshCw size={16} className={checkingUpdate ? 'spin' : undefined} style={{ color: 'var(--text-muted)' }} />
              </div>
            </div>
            <div
              className="settings-row settings-row--clickable"
              role="button"
              tabIndex={0}
              onClick={() => window.location.reload()}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') window.location.reload();
              }}
            >
              <div className="settings-row__main">
                <span className="settings-row__label">刷新页面</span>
                <span className="settings-row__sub">重新加载最新网页控制台界面</span>
              </div>
              <RefreshCw size={16} style={{ color: 'var(--text-muted)' }} />
            </div>
          </>
        ) : (
          apkInfo?.available && (
            <a
              className="settings-row settings-row--clickable"
              href="/api/client/apk"
              download={apkInfo.filename || 'phonelink-client.apk'}
            >
              <div className="settings-row__main">
                <span className="settings-row__label">下载 Android 保活客户端</span>
                <span className="settings-row__sub">
                  {apkInfo.version ? `v${apkInfo.version} · ` : ''}
                  {(apkInfo.size / 1024 / 1024).toFixed(2)} MB
                </span>
              </div>
              <Download size={17} style={{ color: 'var(--accent)' }} />
            </a>
          )
        )}
      </div>

      {/* 2. 托管设备 */}
      <div className="group-header">
        <span>托管设备</span>
      </div>
      <div className="settings-group">
        {hosts.length === 0 ? (
          <div className="settings-row">
            <span className="muted">尚无已配置的托管线路</span>
          </div>
        ) : (
          hosts.map(host => (
            <div
              key={host.id}
              className={`settings-row ${hosts.length > 1 ? 'settings-row--clickable' : ''}`}
              onClick={() => {
                if (hosts.length > 1) setActiveHostId(host.id);
              }}
            >
              <div className="settings-row__main">
                <div className="row" style={{ gap: 6 }}>
                  <span className="settings-row__label">{host.name}</span>
                  <span className="muted mono" style={{ fontSize: 12 }}>
                    {host.id}
                  </span>
                </div>
                <span className="settings-row__sub">
                  信令 {host.call.precise ? '就绪' : '等待'} · WebRTC {host.webrtc?.phase ?? 'disconnected'} ·{' '}
                  {host.switchCapability
                    ? host.switchCapability.available
                      ? '切卡就绪'
                      : host.switchCapability.locked
                        ? '已锁屏'
                        : '切卡不可用'
                    : '切卡未知'}
                </span>
              </div>
              <div className="row" style={{ gap: 6 }}>
                {host.connected && (
                  <button
                    type="button"
                    className="icon-btn"
                    title="查看只读屏幕"
                    aria-label={`查看 ${host.name} 的只读屏幕`}
                    onClick={event => {
                      event.stopPropagation();
                      setActiveHostId(host.id);
                      openScreen();
                    }}
                  >
                    <Monitor size={16} />
                  </button>
                )}
                {host.connected && host.battery && typeof host.battery.level === 'number' && (
                  <span
                    className={`pill ${
                      host.battery.level <= 20 && !host.battery.charging
                        ? 'pill--danger'
                        : host.battery.charging || host.battery.full
                          ? 'pill--ok'
                          : ''
                    }`}
                    title={
                      host.battery.temperatureC != null ? `电池温度 ${host.battery.temperatureC.toFixed(1)}°C` : undefined
                    }
                  >
                    {host.battery.charging || host.battery.plugged ? <BatteryCharging size={13} /> : <Battery size={13} />}
                    {host.battery.level}%
                    {host.battery.full ? ' 已充满' : host.battery.charging ? ' 充电中' : ''}
                  </span>
                )}
                <span className={`pill ${host.connected ? 'pill--ok' : 'pill--danger'}`}>
                  <span className={`dot ${host.connected ? 'dot--ok' : 'dot--danger'}`} />
                  {host.connected ? '在线' : '离线'}
                </span>
              </div>
            </div>
          ))
        )}
      </div>

      {/* 3. SIM 与本机号码 */}
      {activeHost && (
        <>
          <div className="group-header">
            <span>SIM 与本机号码 · {activeHost.name}</span>
            <button type="button" className="btn btn--ghost btn--sm" onClick={openNew}>
              <Plus size={13} /> 新增
            </button>
          </div>

          {activeHost.switchCapability && !activeHost.switchCapability.available && (
            <p className="muted" style={{ padding: '4px 16px 8px', color: 'var(--warn)', fontSize: 12.5 }}>
              远程切卡受限：{activeHost.switchCapability.reason}
            </p>
          )}

          {feedback && !feedback.profileId && !switchingId && (
            <p
              className="muted"
              role="status"
              style={{
                padding: '6px 16px',
                color:
                  feedback.tone === 'danger'
                    ? 'var(--danger)'
                    : feedback.tone === 'warn'
                      ? 'var(--warn)'
                      : feedback.tone === 'ok'
                        ? 'var(--ok)'
                        : 'var(--accent)',
              }}
            >
              {feedback.text}
            </p>
          )}

          <div className="settings-group">
            {profiles.length === 0 ? (
              <div className="settings-row">
                <span className="muted">暂无号码配置</span>
              </div>
            ) : (
              profiles.map(p => (
                <div key={p.id} className="feed-row" style={{ background: 'transparent' }}>
                  <div className="feed-row__top">
                    <div className="row" style={{ gap: 6, minWidth: 0, flex: 1 }}>
                      <strong style={{ fontSize: 15, whiteSpace: 'nowrap', flexShrink: 0 }}>{p.label}</strong>
                      <span
                        className="mono muted"
                        style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}
                      >
                        {p.phoneNumber || '号码未知'}
                      </span>
                    </div>
                    <div className="row" style={{ gap: 4, flexShrink: 0 }}>
                      {!p.active && p.iccid && (
                        <button
                          type="button"
                          className={`btn btn--sm ${confirmSwitchId === p.id ? 'btn--pending' : 'btn--ghost'}`}
                          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                          disabled={!activeHost.connected || Boolean(switchingId) || activeHost.switchCapability?.available === false}
                          onClick={() => void handleSwitch(p)}
                        >
                          <RefreshCw size={12} className={switchingId === p.id ? 'spin' : undefined} />
                          {switchingId === p.id ? '切换中…' : confirmSwitchId === p.id ? '确认切换' : '切换'}
                        </button>
                      )}
                      <button type="button" className="icon-btn icon-btn--sm" title="编辑" onClick={() => openEdit(p)}>
                        <Edit2 size={15} />
                      </button>
                      {p.source === 'manual' && (
                        <button type="button" className="icon-btn icon-btn--sm" title="删除" onClick={() => void handleDelete(p.id)}>
                          <Trash2 size={15} />
                        </button>
                      )}
                    </div>
                  </div>
                  <ProfileStatusBadges profile={p} />
                  <div className="muted mono" style={{ fontSize: 11.5 }}>
                    ICCID {p.iccid || '未知'}
                    {p.subscriptionId != null ? ` · subId=${p.subscriptionId}` : ''}
                  </div>
                  {switchingId === p.id && <SwitchProgress />}
                  {feedback && feedback.profileId === p.id && !switchingId && (
                    <p
                      className="muted"
                      role="status"
                      style={{
                        margin: 0,
                        fontSize: 12.5,
                        color:
                          feedback.tone === 'danger'
                            ? 'var(--danger)'
                            : feedback.tone === 'warn'
                              ? 'var(--warn)'
                              : feedback.tone === 'ok'
                                ? 'var(--ok)'
                                : 'var(--accent)',
                      }}
                    >
                      {feedback.text}
                    </p>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      )}

      {/* 4. 音频诊断（从拨号页移入此处，不打扰日常拨号） */}
      {(activeMedia.active || activeMedia.diagnostics) && (
        <>
          <div className="group-header">
            <span>通话音频诊断</span>
          </div>
          <div className="settings-group">
            <details className="diagnostics-panel" style={{ borderTop: 'none' }}>
              <summary>{activeMedia.active ? '实时音频链路诊断（展开查看）' : '上次通话音频诊断（展开查看）'}</summary>
              {activeMedia.diagnostics && (
                <div className="diagnostics-box">
                  <div>
                    服务端收包：{activeMedia.diagnostics.rtp.packets} 包 · 解码 {activeMedia.diagnostics.decoded.dbfs.toFixed(0)} dBFS
                    <meter min={-120} max={0} value={activeMedia.diagnostics.decoded.dbfs} />
                  </div>
                  <div>
                    上行门控：{activeMedia.diagnostics.gateOpen ? '已放行' : `等待 ${activeMedia.diagnostics.foreground}`} · 转发{' '}
                    {activeMedia.diagnostics.forwarded.frames} 帧
                  </div>
                  {activeMedia.diagnostics.device && (
                    <div>
                      手机注入：收到 {activeMedia.diagnostics.device.receivedFrames} · 写入 {activeMedia.diagnostics.device.writtenFrames} ·{' '}
                      {activeMedia.diagnostics.device.gate}
                    </div>
                  )}
                  {capture && (
                    <div className="mono">
                      Mic: {capture.trackState} enabled={String(capture.trackEnabled)} sent={capture.packets}pkts
                    </div>
                  )}
                </div>
              )}
            </details>
          </div>
        </>
      )}

      {/* 5. 账号（唯一登出入口，展示当前域名与账号） */}
      <div className="group-header">
        <span>当前账号</span>
      </div>
      <div className="settings-group" style={{ marginBottom: 20 }}>
        <div className="settings-row">
          <div className="settings-row__main">
            <span className="settings-row__label">{displayUser}</span>
            <span className="settings-row__sub mono">{displayOrigin}</span>
          </div>
        </div>
        <div
          className="settings-row settings-row--clickable"
          role="button"
          tabIndex={0}
          onClick={() => void handleUnifiedLogout()}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ' ') void handleUnifiedLogout();
          }}
        >
          <span className="settings-row__label" style={{ color: 'var(--danger)' }}>
            退出登录
          </span>
          <LogOut size={17} style={{ color: 'var(--danger)' }} />
        </div>
      </div>

      {pendingUpdate && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="发现新版本"
          onClick={() => setPendingUpdate(null)}
        >
          <div className="modal-sheet" style={{ maxWidth: 420 }} onClick={e => e.stopPropagation()}>
            <div className="modal-sheet__head">
              <strong style={{ fontSize: 16 }}>发现新版本 v{pendingUpdate.version}</strong>
            </div>
            <div className="modal-sheet__body">
              <p className="muted">
                当前版本：{native.versionName ? `v${native.versionName}` : '未知'} → 最新版本：v{pendingUpdate.version}
                <br />
                安装包：<span className="mono">{pendingUpdate.filename}</span>（
                {(pendingUpdate.size / 1024 / 1024).toFixed(2)} MB）
              </p>
              <div className="row" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setPendingUpdate(null)}>
                  暂不更新
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => {
                    const target = pendingUpdate.filename;
                    setPendingUpdate(null);
                    triggerApkDownload(target);
                  }}
                >
                  <Download size={14} /> 确认下载
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
