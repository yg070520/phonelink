package app.phonelink.host;

import android.app.*;
import android.content.*;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.*;
import org.json.*;
import org.webrtc.audio.PhonePcm;
import okhttp3.*;

import java.util.concurrent.*;

/** Foreground owner of outbound WSS (/ws/host), native WebRTC and the local shell Binder. */
public final class HostService extends Service {
    private static final String ACTION_ALARM_RECONNECT = "app.phonelink.host.ALARM_RECONNECT";
    private static final String ACTION_SCREEN_PERMISSION = "app.phonelink.host.SCREEN_PERMISSION";
    private static final long NETWORK_DEBOUNCE_MS = 400L;
    static volatile String bridgeState = "特权进程未运行（插 USB 执行激活命令）", connection = "未连接", media = "未连接";
    static volatile boolean running;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService control = Executors.newSingleThreadExecutor();
    // 服务端每 45 秒发一次 WebSocket ping，这里只需保留一个很长的兜底心跳，避免额外唤醒射频。
    private final OkHttpClient http = new OkHttpClient.Builder().pingInterval(5, TimeUnit.MINUTES).build();
    private volatile IHostBridge bridge;
    private volatile WebSocket socket;
    private volatile HostRtc rtc;
    private volatile HostScreenRtc screenRtc;
    private volatile Intent screenPermissionData;
    private boolean stopped, binding;
    private int reconnectAttempt;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private AlarmManager alarmManager;
    private PendingIntent reconnectAlarmIntent;
    private volatile Network activeNetwork;
    private volatile String activeLinkSignature;
    private final Runnable reconnectTask = this::connect;
    private final Runnable networkReconnectTask = () -> {
        if (stopped || bridge == null) return;
        reconnectAttempt = 0;
        if (socket != null) disconnect();
        connect();
    };
    private final BroadcastReceiver alarmReconnectReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (!stopped && bridge != null && socket == null) {
                connect();
            }
        }
    };
    private final BroadcastReceiver screenReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (stopped) return;
            refreshNotification();
            if (bridge != null && socket == null) {
                reconnectAttempt = 0;
                connect();
            }
        }
    };
    private final Runnable checkBridge = new Runnable() {
        public void run() {
            if (stopped) return;
            bindBridge();
            if (bridge == null || binding) main.postDelayed(this, 5000);
        }
    };
    private final HostCapture capture = new HostCapture(PhonePcm::capture, PhonePcm::clear);
    private final java.util.List<JSONObject> pendingIce = new java.util.ArrayList<>();
    private volatile long generation;
    private PowerManager.WakeLock wake;
    private PowerManager.WakeLock screenWake;
    private android.database.sqlite.SQLiteDatabase journal;
    private IBinder boundBinder;
    private final IBinder.DeathRecipient bridgeDead = () -> {
        HostRtc value = rtc;
        if (value != null) value.stopCapture();
        main.post(() -> lostBridge("特权进程未运行（插 USB 执行激活命令）"));
    };
    private final IHostEvents events = new IHostEvents.Stub() {
        public void event(String value) {
            try {
                JSONObject event = new JSONObject(value);
                event.put("v", 2);
                if (event.optString("event").equals("call")) capture.state(event.getString("eventId"));
                send(event);
            } catch (JSONException error) {
                android.util.Log.e("PhoneLinkHost", "Invalid bridge event", error);
            }
        }

        public void pcm(byte[] value) {
            try {
                capture.capture(value);
            } catch (Exception error) {
                main.post(() -> retry(generation, error.getMessage()));
            }
        }

        public synchronized boolean markAttempt(String id) {
            if (id == null || !id.matches("[a-zA-Z0-9-]{1,100}")) throw new IllegalArgumentException("Invalid operation id");
            ContentValues values = new ContentValues();
            values.put("id", id);
            return journal.insertWithOnConflict("attempts", null, values, android.database.sqlite.SQLiteDatabase.CONFLICT_IGNORE) != -1;
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        journal = openOrCreateDatabase("attempts.db", MODE_PRIVATE, null);
        journal.execSQL("PRAGMA synchronous=FULL");
        journal.execSQL("CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY)");
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel("host", "PhoneLink 托管", NotificationManager.IMPORTANCE_LOW));
        refreshNotification();
        PowerManager power = getSystemService(PowerManager.class);
        wake = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "phonelink:host");
        screenWake = power.newWakeLock(
            PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
            "phonelink:screen"
        );
        screenWake.setReferenceCounted(false);

        alarmManager = getSystemService(AlarmManager.class);
        Intent alarmIntent = new Intent(ACTION_ALARM_RECONNECT);
        alarmIntent.setPackage(getPackageName());
        reconnectAlarmIntent = PendingIntent.getBroadcast(
            this,
            2001,
            alarmIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        IntentFilter alarmFilter = new IntentFilter(ACTION_ALARM_RECONNECT);
        IntentFilter screenFilter = new IntentFilter();
        screenFilter.addAction(Intent.ACTION_SCREEN_ON);
        screenFilter.addAction(Intent.ACTION_USER_PRESENT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(alarmReconnectReceiver, alarmFilter, Context.RECEIVER_NOT_EXPORTED);
            registerReceiver(screenReceiver, screenFilter, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(alarmReconnectReceiver, alarmFilter);
            registerReceiver(screenReceiver, screenFilter);
        }
        registerNetworkMonitor();
        main.post(checkBridge);

        PhonePcm.output = value -> {
            IHostBridge target = bridge;
            if (target != null) {
                try {
                    target.pcm(value);
                } catch (RemoteException error) {
                    main.post(() -> lostBridge("音频 Binder 已断开"));
                }
            }
        };
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int id) {
        if (intent != null && ACTION_SCREEN_PERMISSION.equals(intent.getAction())) {
            screenPermissionData = intent.getParcelableExtra("data");
            refreshNotification();
        }
        bindBridge();
        return START_STICKY;
    }

    private void bindBridge() {
        if (stopped || binding || bridge != null) return;
        IBinder candidate = BridgeProvider.bridge;
        if (candidate == null || !candidate.isBinderAlive()) {
            bridgeState = "特权进程未运行（插 USB 执行激活命令）";
            refreshNotification();
            return;
        }
        binding = true;
        bridgeState = "启动中";
        refreshNotification();
        boundBinder = candidate;
        try {
            candidate.linkToDeath(bridgeDead, 0);
        } catch (RemoteException error) {
            lostBridge("特权进程已退出");
            return;
        }
        IHostBridge target = IHostBridge.Stub.asInterface(candidate);
        bridge = target;
        control.execute(() -> {
            try {
                target.initialize(events);
                main.post(() -> {
                    if (!stopped && boundBinder == candidate) {
                        binding = false;
                        bridgeState = "运行中（shell 权限）";
                        refreshNotification();
                        connect();
                    }
                });
            } catch (Exception error) {
                main.post(() -> lostBridge("初始化失败：" + error.getMessage()));
            }
        });
    }

    private void lostBridge(String reason) {
        if (boundBinder == null || !boundBinder.isBinderAlive()) reason = "特权进程未运行（插 USB 执行激活命令）";
        if (boundBinder != null) {
            try {
                boundBinder.unlinkToDeath(bridgeDead, 0);
            } catch (java.util.NoSuchElementException ignored) {}
        }
        boundBinder = null;
        bridge = null;
        binding = false;
        bridgeState = reason;
        disconnect();
        refreshNotification();
        main.removeCallbacks(checkBridge);
        main.postDelayed(checkBridge, 5000);
    }

    private void connect() {
        if (stopped || bridge == null || socket != null) return;
        cancelScheduledReconnect();
        main.removeCallbacks(networkReconnectTask);
        var settings = getSharedPreferences("host", MODE_PRIVATE);
        String origin = settings.getString("origin", BuildConfig.HOST_ORIGIN);
        String hostId = settings.getString("hostId", BuildConfig.HOST_ID);
        String token = settings.getString("token", BuildConfig.HOST_TOKEN);
        if (
            !origin.matches("https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?") ||
            !hostId.matches("[a-z0-9][a-z0-9_-]{0,31}") ||
            !token.matches("[a-f0-9]{64}")
        ) {
            connection = "请填写 HTTPS 服务地址、线路 hostId 和 64 位托管令牌";
            refreshNotification();
            return;
        }
        long current = ++generation;
        connection = "连接中";
        refreshNotification();
        socket = http.newWebSocket(
            new Request.Builder().url(origin.replaceFirst("^https:", "wss:") + "/ws/host").build(),
            new WebSocketListener() {
                @Override
                public void onOpen(WebSocket ws, Response response) {
                    if (current != generation) {
                        ws.cancel();
                        return;
                    }
                    ws.send(HostRtc.json("v", 2, "t", "auth", "hostId", hostId, "token", token).toString());
                }

                @Override
                public void onMessage(WebSocket ws, String text) {
                    if (current != generation) return;
                    if (text.length() > 1048576) {
                        ws.close(1009, "Message too large");
                        return;
                    }
                    main.post(() -> {
                        if (current == generation) message(text);
                    });
                }

                @Override
                public void onFailure(WebSocket ws, Throwable error, Response response) {
                    main.post(() -> retry(current, "连接失败：" + error.getMessage()));
                }

                @Override
                public void onClosed(WebSocket ws, int code, String reason) {
                    main.post(() -> retry(current, "连接中断：" + reason));
                }
            }
        );
    }

    private void retry(long current, String reason) {
        if (current != generation) return;
        disconnect();
        reconnectAttempt++;
        long delayMs = Math.min(15000L, 2000L * (1L << Math.min(reconnectAttempt - 1, 3)));
        connection = reason + "（" + (delayMs / 1000) + "s 后重连）";
        refreshNotification();
        if (!stopped && bridge != null) {
            scheduleReconnect(delayMs);
        }
    }

    private void scheduleReconnect(long delayMs) {
        cancelScheduledReconnect();
        main.postDelayed(reconnectTask, delayMs);
        if (alarmManager != null && reconnectAlarmIntent != null) {
            try {
                long triggerAt = SystemClock.elapsedRealtime() + delayMs;
                alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, reconnectAlarmIntent);
            } catch (Exception ignored) {
            }
        }
    }

    private void cancelScheduledReconnect() {
        main.removeCallbacks(reconnectTask);
        if (alarmManager != null && reconnectAlarmIntent != null) {
            try {
                alarmManager.cancel(reconnectAlarmIntent);
            } catch (Exception ignored) {
            }
        }
    }

    private void registerNetworkMonitor() {
        connectivityManager = getSystemService(ConnectivityManager.class);
        if (connectivityManager == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                if (stopped) return;
                Network prev = activeNetwork;
                activeNetwork = network;
                if (prev == null) {
                    if (socket == null && bridge != null) {
                        scheduleDebouncedNetworkReconnect();
                    }
                } else if (!prev.equals(network)) {
                    activeLinkSignature = null;
                    scheduleDebouncedNetworkReconnect();
                }
            }

            @Override
            public void onLinkPropertiesChanged(Network network, LinkProperties linkProperties) {
                if (stopped || !network.equals(activeNetwork)) return;
                String sig = linkSignature(linkProperties);
                String prevSig = activeLinkSignature;
                activeLinkSignature = sig;
                if (prevSig != null && !prevSig.equals(sig)) {
                    scheduleDebouncedNetworkReconnect();
                }
            }

            @Override
            public void onLost(Network network) {
                if (stopped || !network.equals(activeNetwork)) return;
                activeNetwork = null;
                activeLinkSignature = null;
                main.removeCallbacks(networkReconnectTask);
                main.post(() -> {
                    if (stopped) return;
                    long current = generation;
                    retry(current, "网络已断开");
                });
            }
        };
        try {
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception e) {
            try {
                NetworkRequest req = new NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build();
                connectivityManager.registerNetworkCallback(req, networkCallback);
            } catch (Exception ignored) {
            }
        }
    }

    private void unregisterNetworkMonitor() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
        }
    }

    private void scheduleDebouncedNetworkReconnect() {
        main.removeCallbacks(networkReconnectTask);
        main.postDelayed(networkReconnectTask, NETWORK_DEBOUNCE_MS);
    }

    private static String linkSignature(LinkProperties lp) {
        if (lp == null) return "";
        return String.valueOf(lp.getInterfaceName()) + "|" + lp.getLinkAddresses() + "|" + lp.getDnsServers();
    }

    private Notification buildNotification() {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        String title;
        if (bridge == null) {
            title = "PhoneLink 托管未激活";
        } else if (connection != null && connection.startsWith("已连接")) {
            title = "PhoneLink 托管在线";
        } else {
            title = "PhoneLink 托管重连中";
        }
        String text = (connection != null && !connection.isEmpty() ? connection : "未连接")
            + " · " + (bridgeState != null ? bridgeState : "");
        Notification.Builder builder = new Notification.Builder(this, "host")
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(true)
            .setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(open);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private void refreshNotification() {
        if (stopped) return;
        Notification notification = buildNotification();
        try {
            startForeground(1, notification);
        } catch (Exception e) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) manager.notify(1, notification);
        }
    }

    private void disconnect() {
        generation++;
        pendingIce.clear();
        capture.reset();
        WebSocket old = socket;
        socket = null;
        if (old != null) old.cancel();
        HostRtc previous = rtc;
        rtc = null;
        if (previous != null) previous.close();
        HostScreenRtc previousScreen = screenRtc;
        screenRtc = null;
        if (previousScreen != null) previousScreen.close();
        PhonePcm.clear();
        connection = "未连接";
        media = "未连接";
        IHostBridge target = bridge;
        if (target != null) {
            control.execute(() -> {
                try {
                    target.request(
                        HostRtc.json("v", 1, "t", "request", "id", java.util.UUID.randomUUID().toString(), "op", "media_stop", "args", new JSONObject()).toString()
                    );
                } catch (Exception ignored) {}
            });
        }
        updateWakeLock();
    }

    /** 仅在通话音频或屏幕推流进行时持有 CPU 唤醒锁；屏幕推流时同时点亮并保持屏幕常亮。 */
    private void updateWakeLock() {
        boolean needed = !stopped && (rtc != null || screenRtc != null);
        boolean screenNeeded = !stopped && screenRtc != null;
        if (wake != null) try {
            if (needed && !wake.isHeld()) wake.acquire();
            else if (!needed && wake.isHeld()) wake.release();
        } catch (Exception ignored) {
        }
        if (screenWake != null) try {
            if (screenNeeded && !screenWake.isHeld()) {
                screenWake.acquire();
                android.util.Log.i("PhoneLinkHost", "screen wake lock acquired");
            } else if (!screenNeeded && screenWake.isHeld()) {
                screenWake.release();
                android.util.Log.i("PhoneLinkHost", "screen wake lock released");
            }
        } catch (Exception ignored) {
        }
    }

    private void message(String text) {
        try {
            JSONObject value = new JSONObject(text);
            if (value.getInt("v") != 2) throw new IllegalArgumentException("Protocol version");
            String type = value.getString("t");
            if (type.equals("call_ack")) {
                capture.acknowledge(value.getString("eventId"));
                return;
            }
            if (type.equals("welcome")) {
                reconnectAttempt = 0;
                connection = "已连接 (" + value.optString("hostId", "") + ")";
                refreshNotification();
                long epoch = generation;
                control.execute(() -> {
                    try {
                        IHostBridge target = bridge;
                        if (target == null || epoch != generation) return;
                        JSONObject status = new JSONObject(
                            target.request(
                                HostRtc.json("v", 1, "t", "request", "id", java.util.UUID.randomUUID().toString(), "op", "status", "args", new JSONObject()).toString()
                            )
                        );
                        if (status.optBoolean("ok") && epoch == generation) {
                            events.event(
                                HostRtc.json(
                                    "v", 2, "t", "event", "event", "call",
                                    "eventId", "resync:" + java.util.UUID.randomUUID(),
                                    "data", status.getJSONObject("data").getJSONObject("call")
                                ).toString()
                            );
                        }
                    } catch (Exception error) {
                        main.post(() -> retry(epoch, "通话状态同步失败：" + error.getMessage()));
                    }
                });
                return;
            }
            if (type.equals("offer")) {
                if (rtc == null) {
                    long epoch = generation;
                    rtc = new HostRtc(
                        this,
                        event -> { if (epoch == generation) send(event); },
                        status -> { if (epoch == generation) media = status; }
                    );
                    updateWakeLock();
                }
                rtc.offer(value.getString("sdp"), value.getJSONArray("iceServers"));
                for (JSONObject item : pendingIce) rtc.candidate(item);
                pendingIce.clear();
                return;
            }
            if (type.equals("candidate")) {
                if (rtc != null) rtc.candidate(value.getJSONObject("candidate"));
                else {
                    if (pendingIce.size() >= 100) throw new IllegalArgumentException("Too many ICE candidates");
                    pendingIce.add(value.getJSONObject("candidate"));
                }
                return;
            }
            if (type.equals("screen")) {
                String action = value.getString("action");
                if (action.equals("stop")) {
                    HostScreenRtc previous = screenRtc;
                    screenRtc = null;
                    if (previous != null) previous.close();
                    updateWakeLock();
                    return;
                }
                if (action.equals("candidate")) {
                    if (screenRtc != null) screenRtc.candidate(value.getJSONObject("candidate"));
                    return;
                }
                if (action.equals("tap")) {
                    if (screenRtc == null) return;
                    double x = value.getDouble("x");
                    double y = value.getDouble("y");
                    if (!Double.isFinite(x) || !Double.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
                        throw new IllegalArgumentException("Invalid screen tap coordinates");
                    }
                    injectScreenTap(x, y);
                    return;
                }
                if (action.equals("swipe")) {
                    if (screenRtc == null) return;
                    double x1 = value.getDouble("x1");
                    double y1 = value.getDouble("y1");
                    double x2 = value.getDouble("x2");
                    double y2 = value.getDouble("y2");
                    long durationMs = value.optLong("durationMs", 260);
                    for (double coordinate : new double[] {x1, y1, x2, y2}) {
                        if (!Double.isFinite(coordinate) || coordinate < 0 || coordinate > 1) {
                            throw new IllegalArgumentException("Invalid screen swipe coordinates");
                        }
                    }
                    if (durationMs < 50 || durationMs > 2000) throw new IllegalArgumentException("Invalid screen swipe duration");
                    JSONObject args = new JSONObject();
                    args.put("x1", x1);
                    args.put("y1", y1);
                    args.put("x2", x2);
                    args.put("y2", y2);
                    args.put("durationMs", durationMs);
                    injectScreenInput("swipe", args);
                    return;
                }
                if (action.equals("back")) {
                    if (screenRtc == null) return;
                    injectScreenInput("back", new JSONObject());
                    return;
                }
                if (action.equals("text")) {
                    if (screenRtc == null) return;
                    String screenText = value.optString("text", "");
                    if (screenText.isEmpty() || screenText.length() > 2000) {
                        throw new IllegalArgumentException("Invalid screen text");
                    }
                    injectScreenInput("text", HostRtc.json("text", screenText));
                    return;
                }
                if (action.equals("key")) {
                    if (screenRtc == null) return;
                    String key = value.optString("key", "");
                    if (!java.util.Arrays.asList(
                        "backspace", "enter", "delete", "tab", "escape",
                        "arrowleft", "arrowright", "arrowup", "arrowdown", "home", "end"
                    ).contains(key)) {
                        throw new IllegalArgumentException("Invalid screen key");
                    }
                    injectScreenInput("key", HostRtc.json("key", key));
                    return;
                }
                if (action.equals("offer")) {
                    if (screenPermissionData == null) {
                        send(HostRtc.json(
                            "v", 2,
                            "t", "screen_error",
                            "message", "请先在托管机主界面授权屏幕投屏与控制"
                        ));
                        return;
                    }
                    HostScreenRtc next = screenRtc;
                    if (next == null) {
                        long epoch = generation;
                        next = new HostScreenRtc(
                            this,
                            screenPermissionData,
                            event -> { if (epoch == generation) send(event); },
                            status -> { if (epoch == generation) media = status; }
                        );
                        screenRtc = next;
                        updateWakeLock();
                    }
                    next.offer(value.getString("sdp"), value.getJSONArray("iceServers"));
                    return;
                }
                throw new IllegalArgumentException("Unknown screen action");
            }
            if (!type.equals("request")) throw new IllegalArgumentException("Unknown message");
            long epoch = generation;
            control.execute(() -> {
                if (epoch != generation) return;
                JSONObject result;
                try {
                    IHostBridge target = bridge;
                    if (target == null) throw new IllegalStateException("Shell bridge unavailable");
                    if (value.getString("op").equals("media_prepare")) {
                        capture.prepare();
                        long deadline = System.currentTimeMillis() + 20000;
                        while (rtc != null && !rtc.ready() && System.currentTimeMillis() < deadline) Thread.sleep(50);
                        if (rtc == null || !rtc.ready()) throw new IllegalStateException("托管端 WebRTC 未就绪，请检查 TURN/网络");
                    }
                    value.put("v", 1);
                    result = new JSONObject(target.request(value.toString()));
                    result.put("v", 2);
                } catch (Exception error) {
                    result = HostRtc.json("v", 2, "t", "result", "id", value.optString("id"), "ok", false, "error", error.getMessage());
                }
                if (epoch == generation) send(result);
            });
        } catch (Exception error) {
            android.util.Log.e("PhoneLinkHost", "Host protocol error", error);
            retry(generation, "协议错误：" + error.getMessage());
        }
    }

    private void injectScreenTap(double x, double y) {
        JSONObject args = new JSONObject();
        try {
            args.put("x", x);
            args.put("y", y);
        } catch (JSONException error) {
            throw new IllegalStateException(error);
        }
        injectScreenInput("tap", args);
    }

    private void injectScreenInput(String op, JSONObject args) {
        long epoch = generation;
        control.execute(() -> {
            if (epoch != generation) return;
            try {
                IHostBridge target = bridge;
                if (target == null) throw new IllegalStateException("Shell bridge unavailable");
                JSONObject request = HostRtc.json(
                    "v", 1,
                    "t", "request",
                    "id", java.util.UUID.randomUUID().toString(),
                    "op", op,
                    "args", args
                );
                JSONObject result = new JSONObject(target.request(request.toString()));
                if (!result.optBoolean("ok")) throw new IllegalStateException(result.optString("error", "操作失败"));
            } catch (Exception error) {
                android.util.Log.w("PhoneLinkHost", "screen " + op + " failed", error);
                String label = op.equals("tap") ? "点击失败：" : op.equals("swipe") ? "滑动失败：" : (op.equals("text") || op.equals("key")) ? "文字输入失败：" : "返回键失败：";
                send(HostRtc.json("v", 2, "t", "screen_error", "message", label + error.getMessage()));
            }
        });
    }

    private void send(JSONObject value) {
        WebSocket target = socket;
        if (target != null && target.queueSize() < 1048576) target.send(value.toString());
    }

    @Override
    public void onDestroy() {
        running = false;
        stopped = true;
        cancelScheduledReconnect();
        main.removeCallbacks(networkReconnectTask);
        main.removeCallbacks(checkBridge);
        unregisterNetworkMonitor();
        try {
            unregisterReceiver(alarmReconnectReceiver);
        } catch (Exception ignored) {
        }
        try {
            unregisterReceiver(screenReceiver);
        } catch (Exception ignored) {
        }
        bridgeState = "已停止";
        disconnect();
        PhonePcm.output = null;
        try {
            if (bridge != null) bridge.disconnect();
            if (boundBinder != null) boundBinder.unlinkToDeath(bridgeDead, 0);
        } catch (Exception ignored) {}
        control.shutdownNow();
        synchronized (events) {
            journal.close();
        }
        http.dispatcher().executorService().shutdown();
        if (wake != null && wake.isHeld()) wake.release();
        if (screenWake != null && screenWake.isHeld()) screenWake.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
