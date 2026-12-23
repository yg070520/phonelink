package app.phonelink.host;

import android.content.Context;
import android.content.Intent;
import android.media.projection.MediaProjection;
import android.util.Log;
import android.content.res.Resources;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.webrtc.*;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.function.Consumer;

/** Read-only screen WebRTC peer. It does not create or inject touch input. */
final class HostScreenRtc {
    private static final String TAG = "HostScreenRtc";
    private final Context context;
    private final Intent permissionData;
    private final Consumer<JSONObject> send;
    private final Consumer<String> status;
    private final PeerConnectionFactory factory;
    private PeerConnection peer;
    private VideoSource videoSource;
    private VideoTrack videoTrack;
    private ScreenCapturerAndroid capturer;
    private SurfaceTextureHelper surfaceTextureHelper;
    private boolean remoteSet;
    private final List<IceCandidate> candidates = new ArrayList<>();
    private volatile boolean closed;

    HostScreenRtc(Context context, Intent permissionData, Consumer<JSONObject> send, Consumer<String> status) {
        this.context = context;
        this.permissionData = permissionData;
        this.send = send;
        this.status = status;
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context)
            .setEnableInternalTracer(false)
            .createInitializationOptions());
        factory = PeerConnectionFactory.builder().createPeerConnectionFactory();
    }

    void offer(String sdp, JSONArray servers) throws JSONException {
        closePeer();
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
            public void onSignalingChange(PeerConnection.SignalingState state) {}
            public void onIceConnectionChange(PeerConnection.IceConnectionState state) {
                Log.i(TAG, "ICE state=" + state.name());
                status.accept(state == PeerConnection.IceConnectionState.CONNECTED
                    ? "屏幕投屏已连接"
                    : "屏幕投屏：" + state.name());
            }
            public void onIceConnectionReceivingChange(boolean receiving) {}
            public void onIceGatheringChange(PeerConnection.IceGatheringState state) {}
            public void onIceCandidate(IceCandidate candidate) {
                send.accept(HostRtc.json(
                    "v", 2,
                    "t", "screen_candidate",
                    "candidate", HostRtc.json(
                        "candidate", candidate.sdp,
                        "sdpMid", candidate.sdpMid,
                        "sdpMLineIndex", candidate.sdpMLineIndex,
                        "usernameFragment", candidate.serverUrl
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
        capturer = new ScreenCapturerAndroid(permissionData, new MediaProjection.Callback() {
            @Override public void onStop() {
                status.accept("屏幕录制已停止");
            }
        });
        videoSource = factory.createVideoSource(false);
        surfaceTextureHelper = SurfaceTextureHelper.create("PhoneLinkScreenCapture", EglBase.create().getEglBaseContext());
        capturer.initialize(surfaceTextureHelper, context, videoSource.getCapturerObserver());
        videoTrack = factory.createVideoTrack("host-screen", videoSource);
        created.addTrack(videoTrack, Collections.singletonList("screen"));

        synchronized (candidates) {
            peer = created;
        }
        created.setRemoteDescription(new Sdp() {
            public void onSetSuccess() {
                remoteSet = true;
                synchronized (candidates) {
                    for (IceCandidate candidate : candidates) created.addIceCandidate(candidate);
                    candidates.clear();
                }
                created.createAnswer(new Sdp() {
                    public void onCreateSuccess(SessionDescription description) {
                        created.setLocalDescription(new Sdp() {
                            public void onSetSuccess() {
                                send.accept(HostRtc.json("v", 2, "t", "screen_answer", "sdp", description.description));
                            }
                        }, description);
                    }
                    public void onCreateFailure(String error) {
                        status.accept("屏幕 SDP 创建失败：" + error);
                        send.accept(HostRtc.json("v", 2, "t", "screen_error", "message", "屏幕 SDP 创建失败：" + error));
                    }
                }, new MediaConstraints());
            }
            public void onSetFailure(String error) {
                status.accept("屏幕 SDP 设置失败：" + error);
                send.accept(HostRtc.json("v", 2, "t", "screen_error", "message", "屏幕 SDP 设置失败：" + error));
            }
        }, new SessionDescription(SessionDescription.Type.OFFER, sdp));

        Resources resources = context.getResources();
        int width = resources.getDisplayMetrics().widthPixels;
        int height = resources.getDisplayMetrics().heightPixels;
        width = Math.min(width, 1920);
        height = Math.min(height, 1080);
        capturer.startCapture(width & ~15, height & ~15, 24);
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
        synchronized (candidates) {
            if (peer != null && remoteSet) peer.addIceCandidate(value);
            else if (candidates.size() < 100) candidates.add(value);
        }
    }

    private void closePeer() {
        PeerConnection oldPeer;
        synchronized (candidates) {
            oldPeer = peer;
            peer = null;
            remoteSet = false;
            candidates.clear();
        }
        if (oldPeer != null) {
            oldPeer.close();
            oldPeer.dispose();
        }
    }

    void close() {
        if (closed) return;
        closed = true;
        closePeer();
        if (capturer != null) {
            try { capturer.stopCapture(); } catch (Exception ignored) {}
            capturer.dispose();
            capturer = null;
        }
        if (surfaceTextureHelper != null) {
            surfaceTextureHelper.dispose();
            surfaceTextureHelper = null;
        }
        if (videoTrack != null) {
            videoTrack.dispose();
            videoTrack = null;
        }
        if (videoSource != null) {
            videoSource.dispose();
            videoSource = null;
        }
        factory.dispose();
        send.accept(HostRtc.json("v", 2, "t", "screen_ended"));
    }

    private static class Sdp implements SdpObserver {
        public void onCreateSuccess(SessionDescription value) {}
        public void onSetSuccess() {}
        public void onCreateFailure(String error) {}
        public void onSetFailure(String error) {}
    }
}
