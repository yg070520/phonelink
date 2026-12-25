package app.phonelink.host;

import android.content.Context;
import android.content.Intent;
import android.graphics.Rect;
import android.media.projection.MediaProjection;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.webrtc.*;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/** Screen WebRTC peer; tap input is injected through the privileged shell bridge. */
final class HostScreenRtc {
    private static final String TAG = "HostScreenRtc";
    private final Context context;
    private final Intent permissionData;
    private final Consumer<JSONObject> send;
    private final Consumer<String> status;
    private final PeerConnectionFactory factory;
    private final EglBase eglBase;
    private final Object stateLock = new Object();
    private PeerConnection peer;
    private VideoSource videoSource;
    private VideoTrack videoTrack;
    private ScreenCapturerAndroid capturer;
    private SurfaceTextureHelper surfaceTextureHelper;
    private boolean remoteSet;
    private boolean captureStarted;
    private long offerToken;
    private final List<IceCandidate> candidates = new ArrayList<>();
    private final AtomicBoolean closed = new AtomicBoolean();

    HostScreenRtc(Context context, Intent permissionData, Consumer<JSONObject> send, Consumer<String> status) {
        this.context = context;
        this.permissionData = permissionData;
        this.send = send;
        this.status = status;
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context)
            .setEnableInternalTracer(false)
            .createInitializationOptions());
        eglBase = EglBase.create();
        factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(new DefaultVideoEncoderFactory(eglBase.getEglBaseContext(), true, true))
            .setVideoDecoderFactory(new DefaultVideoDecoderFactory(eglBase.getEglBaseContext()))
            .createPeerConnectionFactory();
    }

    void offer(String sdp, JSONArray servers) throws JSONException {
        if (closed.get()) return;
        closePeerAndMedia();
        final long token;
        synchronized (stateLock) {
            if (closed.get()) return;
            token = ++offerToken;
        }
        List<PeerConnection.IceServer> ice = new ArrayList<>();
        for (int i = 0; i < servers.length(); i++) {
            JSONObject item = servers.getJSONObject(i);
            JSONArray urls = item.getJSONArray("urls");
            List<String> values = new ArrayList<>();
            for (int j = 0; j < urls.length(); j++) values.add(urls.getString(j));
            PeerConnection.IceServer.Builder builder = PeerConnection.IceServer.builder(values);
            if (item.has("username")) builder.setUsername(item.optString("username"));
            if (item.has("credential")) builder.setPassword(item.optString("credential"));
            ice.add(builder.createIceServer());
        }

        PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(ice);
        config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        PeerConnection created = factory.createPeerConnection(config, new PeerConnection.Observer() {
            public void onSignalingChange(PeerConnection.SignalingState state) {
                Log.i(TAG, "signaling=" + state.name());
            }
            public void onIceConnectionChange(PeerConnection.IceConnectionState state) {
                Log.i(TAG, "ICE state=" + state.name());
                boolean connected = state == PeerConnection.IceConnectionState.CONNECTED
                    || state == PeerConnection.IceConnectionState.COMPLETED;
                status.accept(connected
                    ? "屏幕投屏已连接"
                    : "屏幕投屏：" + state.name());
            }
            public void onIceConnectionReceivingChange(boolean receiving) {}
            public void onIceGatheringChange(PeerConnection.IceGatheringState state) {
                Log.i(TAG, "ICE gathering=" + state.name());
            }
            public void onIceCandidate(IceCandidate candidate) {
                Log.i(TAG, "local candidate " + candidate.sdpMid + " " + candidate.sdp);
                if (!active(token)) return;
                send.accept(HostRtc.json(
                    "v", 2,
                    "t", "screen_candidate",
                    "candidate", HostRtc.json(
                        "candidate", candidate.sdp,
                        "sdpMid", candidate.sdpMid,
                        "sdpMLineIndex", candidate.sdpMLineIndex
                    )
                ));
            }
            public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
            public void onAddStream(MediaStream stream) {}
            public void onRemoveStream(MediaStream stream) {}
            public void onDataChannel(DataChannel channel) { channel.close(); }
            public void onRenegotiationNeeded() {}
            public void onAddTrack(RtpReceiver receiver, MediaStream[] streams) {}
        });
        if (created == null) throw new IllegalStateException("屏幕 WebRTC peer 创建失败");

        mediaProjectionIntentCheck(permissionData);
        ScreenCapturerAndroid newCapturer = new ScreenCapturerAndroid(permissionData, new MediaProjection.Callback() {
            @Override public void onStop() {
                status.accept("屏幕录制已停止");
            }
        });
        VideoSource newSource = factory.createVideoSource(true);
        SurfaceTextureHelper newSurface = SurfaceTextureHelper.create(
            "PhoneLinkScreenCapture",
            eglBase.getEglBaseContext()
        );
        newCapturer.initialize(newSurface, context, newSource.getCapturerObserver());
        VideoTrack newTrack = factory.createVideoTrack("host-screen", newSource);
        created.addTrack(newTrack, Collections.singletonList("screen"));

        boolean current;
        synchronized (stateLock) {
            current = !closed.get() && token == offerToken;
            if (current) {
                capturer = newCapturer;
                surfaceTextureHelper = newSurface;
                videoSource = newSource;
                videoTrack = newTrack;
                remoteSet = false;
                captureStarted = false;
                peer = created;
            }
        }
        if (!current) {
            created.close();
            created.dispose();
            newCapturer.dispose();
            newSurface.dispose();
            newTrack.dispose();
            newSource.dispose();
            return;
        }

        created.setRemoteDescription(new Sdp() {
            public void onSetSuccess() {
                Log.i(TAG, "setRemoteDescription success");
                List<IceCandidate> queued;
                synchronized (stateLock) {
                    if (!active(token)) return;
                    remoteSet = true;
                    queued = new ArrayList<>(candidates);
                    candidates.clear();
                }
                for (IceCandidate candidate : queued) {
                    if (!created.addIceCandidate(candidate)) {
                        Log.w(TAG, "addIceCandidate failed " + candidate.sdpMid);
                    }
                }
                created.createAnswer(new Sdp() {
                    public void onCreateSuccess(SessionDescription description) {
                        Log.i(TAG, "createAnswer success");
                        if (!active(token)) return;
                        created.setLocalDescription(new Sdp() {
                            public void onSetSuccess() {
                                Log.i(TAG, "setLocalDescription success");
                                if (!active(token)) return;
                                configureScreenSenders(created);
                                if (!startCaptureIfNeeded(token)) return;
                                send.accept(HostRtc.json("v", 2, "t", "screen_answer", "sdp", description.description));
                            }
                            public void onSetFailure(String error) {
                                Log.e(TAG, "setLocalDescription failed: " + error);
                                reportError(token, "屏幕 SDP 设置失败：" + error);
                            }
                        }, description);
                    }
                    public void onCreateFailure(String error) {
                        Log.e(TAG, "createAnswer failed: " + error);
                        reportError(token, "屏幕 SDP 创建失败：" + error);
                    }
                }, new MediaConstraints());
            }
            public void onSetFailure(String error) {
                Log.e(TAG, "setRemoteDescription failed: " + error);
                reportError(token, "屏幕 SDP 设置失败：" + error);
            }
        }, new SessionDescription(SessionDescription.Type.OFFER, sdp));
    }

    private boolean active(long token) {
        synchronized (stateLock) {
            return !closed.get() && token == offerToken;
        }
    }

    private void reportError(long token, String message) {
        if (!active(token)) return;
        status.accept(message);
        send.accept(HostRtc.json("v", 2, "t", "screen_error", "message", message));
    }

    private void configureScreenSenders(PeerConnection connection) {
        for (RtpSender sender : connection.getSenders()) {
            MediaStreamTrack track = sender.track();
            if (track == null || !"video".equals(track.kind())) continue;
            configureSender(sender);
        }
    }

    private void configureSender(RtpSender sender) {
        try {
            RtpParameters parameters = sender.getParameters();
            if (parameters == null || parameters.encodings == null || parameters.encodings.isEmpty()) {
                Log.w(TAG, "screen sender parameters unavailable");
                return;
            }
            parameters.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION;
            for (RtpParameters.Encoding encoding : parameters.encodings) {
                encoding.active = true;
                encoding.maxBitrateBps = 8_000_000;
                encoding.minBitrateBps = 1_500_000;
                encoding.maxFramerate = 30;
                encoding.scaleResolutionDownBy = 1.0;
            }
            boolean applied = sender.setParameters(parameters);
            Log.i(TAG, "screen sender configured applied=" + applied + " encodings=" + parameters.encodings.size());
        } catch (Throwable error) {
            Log.e(TAG, "screen sender configure failed", error);
        }
    }

    private boolean startCaptureIfNeeded(long token) {
        ScreenCapturerAndroid target;
        synchronized (stateLock) {
            if (!active(token)) return false;
            if (captureStarted) return true;
            target = capturer;
            if (target == null) return false;
            captureStarted = true;
        }
        try {
            int width = 0;
            int height = 0;
            WindowManager windowManager = context.getSystemService(WindowManager.class);
            if (windowManager != null) {
                Rect bounds = windowManager.getMaximumWindowMetrics().getBounds();
                width = bounds.width();
                height = bounds.height();
            }
            if (width <= 0 || height <= 0) {
                DisplayMetrics metrics = context.getResources().getDisplayMetrics();
                width = metrics.widthPixels;
                height = metrics.heightPixels;
            }
            width &= ~1;
            height &= ~1;
            target.startCapture(width, height, 30);
            Log.i(TAG, "screen capture started " + width + "x" + height);
            return true;
        } catch (Throwable error) {
            Log.e(TAG, "screen capture start failed", error);
            synchronized (stateLock) {
                if (token == offerToken) captureStarted = false;
            }
            reportError(token, "屏幕采集启动失败：" + error.getMessage());
            return false;
        }
    }

    private void mediaProjectionIntentCheck(Intent data) {
        if (data == null) throw new IllegalStateException("屏幕录制未授权，请在托管端 App 中授权");
    }

    void candidate(JSONObject candidate) throws JSONException {
        IceCandidate value = new IceCandidate(
            candidate.optString("sdpMid"),
            candidate.getInt("sdpMLineIndex"),
            candidate.getString("candidate")
        );
        PeerConnection target = null;
        synchronized (stateLock) {
            if (peer != null && remoteSet) target = peer;
            else if (candidates.size() < 100) candidates.add(value);
        }
        if (target != null) {
            try {
                if (!target.addIceCandidate(value)) {
                    Log.w(TAG, "addIceCandidate failed " + value.sdpMid);
                }
            } catch (Exception error) {
                Log.w(TAG, "addIceCandidate error", error);
            }
        }
    }

    private void closePeerAndMedia() {
        PeerConnection oldPeer;
        ScreenCapturerAndroid oldCapturer;
        SurfaceTextureHelper oldSurface;
        VideoTrack oldTrack;
        VideoSource oldSource;
        boolean wasCapturing;
        synchronized (stateLock) {
            offerToken++;
            oldPeer = peer;
            peer = null;
            remoteSet = false;
            wasCapturing = captureStarted;
            captureStarted = false;
            candidates.clear();
            oldCapturer = capturer;
            capturer = null;
            oldSurface = surfaceTextureHelper;
            surfaceTextureHelper = null;
            oldTrack = videoTrack;
            videoTrack = null;
            oldSource = videoSource;
            videoSource = null;
        }
        if (oldPeer != null) {
            oldPeer.close();
            oldPeer.dispose();
        }
        if (oldCapturer != null) {
            if (wasCapturing) {
                try { oldCapturer.stopCapture(); } catch (Exception ignored) {}
            }
            oldCapturer.dispose();
        }
        if (oldSurface != null) oldSurface.dispose();
        if (oldTrack != null) oldTrack.dispose();
        if (oldSource != null) oldSource.dispose();
    }

    void close() {
        if (!closed.compareAndSet(false, true)) return;
        closePeerAndMedia();
        factory.dispose();
        eglBase.release();
        send.accept(HostRtc.json("v", 2, "t", "screen_ended"));
    }

    private static class Sdp implements SdpObserver {
        public void onCreateSuccess(SessionDescription value) {}
        public void onSetSuccess() {}
        public void onCreateFailure(String error) {}
        public void onSetFailure(String error) {}
    }
}
