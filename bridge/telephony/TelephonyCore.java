import android.app.PendingIntent;
import android.content.*;
import android.database.Cursor;
import android.database.ContentObserver;
import android.net.Uri;
import android.os.*;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.telephony.*;
import org.json.*;
import java.io.*;
import java.util.*;
import java.util.concurrent.*;

/** Shell-only domain core; transport is supplied by the host APK over Binder. */
public final class TelephonyCore {
    public interface Events { void event(JSONObject value); void pcm(byte[] value); }
    volatile Events events;
    public interface AttemptJournal { boolean mark(String id) throws Exception; }
    final AttemptJournal journal;
    final ShellPlatform platform;
    final Handler main = new Handler(Looper.getMainLooper());
    final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    final List<Object> receivers = new ArrayList<>();
    final Map<Integer, Object> preciseListeners = new ConcurrentHashMap<>();
    final TelephonyManager phone;
    final TelecomManager telecom;
    final SubscriptionManager subscriptionManager;
    volatile JSONObject call;
    final CallState signals = new CallState();
    final Object audioLock = new Object();
    boolean audioHadCall;
    volatile JSONObject imsDisconnectCause;
    volatile long lastSms;
    final String epoch = UUID.randomUUID().toString();
    final String sentAction = "phone.telephony.SENT." + UUID.randomUUID();
    final String deliveredAction = "phone.telephony.DELIVERED." + UUID.randomUUID();
    long sequence;
    volatile CallAudio audio;

    public TelephonyCore(Events events, AttemptJournal journal) throws Exception {
        this.events = events;
        this.journal = journal;
        platform = new ShellPlatform();
        phone = platform.context.getSystemService(TelephonyManager.class);
        telecom = platform.context.getSystemService(TelecomManager.class);
        subscriptionManager = platform.context.getSystemService(SubscriptionManager.class);
        signals.coarse(phone.getCallState(), "");
        call = callSnapshot();
        lastSms = highestSms();
        IntentFilter incoming = new IntentFilter("android.provider.Telephony.SMS_RECEIVED");
        receivers.add(platform.receive(incoming, (intent, result) -> worker.schedule(this::pollSms, 300, TimeUnit.MILLISECONDS)));
        try {
            ContentObserver smsObserver = new ContentObserver(main) {
                @Override public void onChange(boolean selfChange) {
                    worker.schedule(TelephonyCore.this::pollSms, 300, TimeUnit.MILLISECONDS);
                }
            };
            platform.context.getContentResolver().registerContentObserver(Uri.parse("content://sms"), true, smsObserver);
            receivers.add(smsObserver);
        } catch (Throwable ignored) {}
        phone.listen(new PhoneStateListener() {
            @Override public void onCallStateChanged(int value, String number) {
                synchronized (signals) { signals.coarse(value, number); call = callSnapshot(); }
                callChanged();
            }
        }, PhoneStateListener.LISTEN_CALL_STATE);
        syncPreciseListeners();
        // 新短信由广播/ContentObserver 触发，这里只做低频兜底扫描，避免待机时每 2 秒查询数据库。
        worker.scheduleWithFixedDelay(this::pollSms, 60, 60, TimeUnit.SECONDS);
        platform.disableDozeWakeLoopWhenLockScreenDisabled();
    }

    /** Ensure every active subscription has its own precise call state listener (multi-SIM safe). */
    synchronized void syncPreciseListeners() {
        Set<Integer> activeIds = new LinkedHashSet<>();
        try {
            List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
            if (active != null) {
                for (SubscriptionInfo s : active) {
                    if (s.getSubscriptionId() > 0) activeIds.add(s.getSubscriptionId());
                }
            }
        } catch (Throwable ignored) {}
        int defVoice = SubscriptionManager.getDefaultVoiceSubscriptionId();
        if (activeIds.isEmpty() && defVoice > 0) activeIds.add(defVoice);

        // Remove stale listeners for deactivated subscriptions
        for (Iterator<Map.Entry<Integer, Object>> it = preciseListeners.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<Integer, Object> entry = it.next();
            if (!activeIds.contains(entry.getKey())) {
                platform.unlistenPreciseForSub(entry.getKey(), entry.getValue());
                it.remove();
            }
        }

        // Register listeners for any newly active subscription
        for (int subId : activeIds) {
            if (preciseListeners.containsKey(subId)) continue;
            try {
                final int listenSubId = subId;
                Object listener = platform.listenPreciseForSub(listenSubId, values -> {
                    boolean subLive = values[0] > 0 || values[1] > 0 || values[2] > 0;
                    synchronized (this) {
                        synchronized (signals) {
                            // Ignore idle noise from another SIM while a different SIM has an active call
                            if (!subLive && signals.subscriptionId > 0 && signals.subscriptionId != listenSubId
                                && (signals.foreground > 0 || signals.ringing > 0 || signals.background > 0)) {
                                return;
                            }
                            if ((signals.foreground <= 0 && signals.ringing <= 0) && (values[0] > 0 || values[1] > 0)) {
                                imsDisconnectCause = null;
                            }
                            if (subLive || signals.subscriptionId <= 0 || signals.subscriptionId == listenSubId) {
                                signals.subscriptionId = listenSubId;
                            }
                            signals.precise(values);
                            call = callSnapshot();
                        }
                        emit("call", call);
                    }
                    callChanged(false);
                }, (cause, precise) -> {
                    synchronized (signals) {
                        if (signals.subscriptionId <= 0 || signals.subscriptionId == listenSubId) {
                            signals.subscriptionId = listenSubId;
                            signals.disconnectCause = cause;
                            signals.preciseDisconnectCause = precise;
                            signals.at = System.currentTimeMillis();
                            call = callSnapshot();
                        }
                    }
                    emit("call", call);
                }, reason -> {
                    synchronized (signals) {
                        if (signals.subscriptionId <= 0 || signals.subscriptionId == listenSubId) {
                            signals.subscriptionId = listenSubId;
                            imsDisconnectCause = json("code", reason.getCode(), "extraCode", reason.getExtraCode(), "message", reason.getExtraMessage());
                            call = callSnapshot();
                        }
                    }
                    emit("call", call);
                });
                preciseListeners.put(listenSubId, listener);
                synchronized (signals) {
                    signals.precise = true;
                    call = callSnapshot();
                }
            } catch (Exception error) {
                System.err.println("Precise call signals unavailable for subId " + subId + ": " + error(error));
            }
        }
    }

    static JSONObject json(Object... pairs) {
        JSONObject object = new JSONObject();
        try { for (int i = 0; i < pairs.length; i += 2) object.put((String) pairs[i], pairs[i + 1] == null ? JSONObject.NULL : pairs[i + 1]); }
        catch (JSONException e) { throw new IllegalArgumentException(e); }
        return object;
    }

    JSONObject callSnapshot() {
        String phase = signals.phase();
        String coarse = signals.observed && !phase.equals("unknown")
            ? (phase.equals("incoming") || phase.equals("waiting") ? "ringing" : Arrays.asList("idle", "disconnected").contains(phase) ? "idle" : "offhook")
            : (signals.coarse == 0 ? "idle" : signals.coarse == 1 ? "ringing" : "offhook");
        return json(
            "state", coarse,
            "number", signals.number,
            "at", signals.at,
            "subscriptionId", signals.subscriptionId > 0 ? signals.subscriptionId : null,
            "phase", signals.phase(),
            "precise", signals.precise,
            "foreground", CallState.phase(signals.foreground),
            "background", CallState.phase(signals.background),
            "ringing", CallState.phase(signals.ringing),
            "disconnectCause", signals.disconnectCause < 0 ? null : signals.disconnectCause,
            "preciseDisconnectCause", signals.preciseDisconnectCause < 0 ? null : signals.preciseDisconnectCause,
            "imsDisconnectCause", imsDisconnectCause
        );
    }

    void callChanged() { callChanged(true); }
    void callChanged(boolean publish) {
        if (publish) emit("call", call);
        boolean live = !Arrays.asList("idle", "unknown", "disconnected", "disconnecting").contains(call.optString("phase")) || !call.optString("state").equals("idle");
        boolean prepare = false, stop = false;
        synchronized (audioLock) {
            if (live && !audioHadCall) { audioHadCall = true; prepare = events != null; }
            if (!live && audioHadCall) { audioHadCall = false; stop = true; }
        }
        if (prepare) worker.execute(() -> {
            if (!call.optString("state").equals("idle")) {
                try { prepareAudio(); } catch (Exception error) { emit("media", json("active", false, "error", error(error))); }
            }
        });
        if (stop) stopAudio();
    }

    void prepareAudio() throws Exception {
        synchronized (audioLock) {
            if (audio != null && audio.running) return;
            CallAudio stream = new CallAudio(platform.context, this::pcm, reason -> { stopAudio(); emit("media", json("active", false, "error", reason)); }, () -> call.optString("foreground").equals("active"));
            audio = stream;
            try { stream.start(); } catch (Exception error) { stopAudio(); throw error; }
            scheduleAudioDiagnostics(stream);
        }
    }

    private void scheduleAudioDiagnostics(CallAudio stream) {
        worker.schedule(() -> audioDiagnostics(stream), 1, TimeUnit.SECONDS);
    }

    synchronized void emit(String event, JSONObject data) {
        send(json("v", 1, "t", "event", "event", event, "eventId", epoch + ":" + (++sequence), "data", data));
    }

    synchronized void send(JSONObject message) {
        Events target = events;
        if (target != null) target.event(message);
    }

    long highestSms() throws Exception {
        Bundle query = new Bundle();
        query.putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "_id DESC LIMIT 1");
        return platform.querySms(new String[]{"_id"}, query, cursor -> cursor.moveToFirst() ? cursor.getLong(0) : 0L);
    }

    JSONObject history(JSONObject args) throws Exception {
        Wire.fields(args, "limit", "beforeId", "afterId");
        int limit = (int) Wire.integer(args, "limit", 50, 1, 100);
        long before = Wire.integer(args, "beforeId", Long.MAX_VALUE, 1, Long.MAX_VALUE);
        long after = Wire.integer(args, "afterId", 0, 0, Long.MAX_VALUE);
        if (args.has("beforeId") && args.has("afterId")) throw new IllegalArgumentException("Choose beforeId or afterId");
        Bundle query = new Bundle();
        query.putString(ContentResolver.QUERY_ARG_SQL_SELECTION, "_id < ? AND _id > ?");
        query.putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, new String[]{Long.toString(before), Long.toString(after)});
        query.putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "_id " + (args.has("afterId") ? "ASC" : "DESC") + " LIMIT " + (limit + 1));
        return platform.querySms(new String[]{"_id", "address", "body", "date", "type", "sub_id"}, query, cursor -> {
            JSONArray rows = new JSONArray();
            long next = 0;
            while (cursor.moveToNext()) {
                if (rows.length() == limit) { next = rows.getJSONObject(rows.length() - 1).getLong("id"); break; }
                rows.put(json("id", cursor.getLong(0), "number", cursor.isNull(1) ? "" : cursor.getString(1), "body", cursor.isNull(2) ? "" : cursor.getString(2), "date", cursor.getLong(3), "type", cursor.getInt(4), "subscriptionId", cursor.getInt(5)));
            }
            return json("messages", rows, "nextId", next);
        });
    }

    void pollSms() {
        try {
            for (int page = 0; page < 20; page++) {
                JSONObject result = history(json("afterId", lastSms, "limit", 100));
                JSONArray rows = result.getJSONArray("messages");
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject row = rows.getJSONObject(i);
                    lastSms = row.getLong("id");
                    if (row.getInt("type") == 1) emit("sms", row);
                }
                if (result.getLong("nextId") == 0) break;
            }
        } catch (Exception e) { emit("error", json("message", error(e))); }
    }

    private Map<Integer, PhoneAccountHandle> mapPhoneAccounts() {
        Map<Integer, PhoneAccountHandle> map = new HashMap<>();
        try {
            List<PhoneAccountHandle> handles = telecom.getCallCapablePhoneAccounts();
            if (handles == null) return map;
            for (PhoneAccountHandle handle : handles) {
                int mapped = -1;
                try { mapped = phone.getSubscriptionId(handle); } catch (Throwable ignored) {}
                if (mapped <= 0 && handle.getComponentName() != null
                    && handle.getComponentName().flattenToShortString().contains("TelephonyConnectionService")) {
                    try { mapped = Integer.parseInt(handle.getId()); } catch (NumberFormatException ignored) {}
                }
                if (mapped > 0) map.put(mapped, handle);
            }
        } catch (Throwable ignored) {}
        return map;
    }

    static String serviceStateName(int state) {
        switch (state) {
            case ServiceState.STATE_IN_SERVICE: return "in_service";
            case ServiceState.STATE_OUT_OF_SERVICE: return "out_of_service";
            case ServiceState.STATE_EMERGENCY_ONLY: return "emergency_only";
            case ServiceState.STATE_POWER_OFF: return "power_off";
            default: return "unknown";
        }
    }

    static String networkTypeName(int type) {
        switch (type) {
            case TelephonyManager.NETWORK_TYPE_NR: return "NR";
            case TelephonyManager.NETWORK_TYPE_LTE: return "LTE";
            case TelephonyManager.NETWORK_TYPE_IWLAN: return "IWLAN";
            case TelephonyManager.NETWORK_TYPE_HSPAP:
            case TelephonyManager.NETWORK_TYPE_HSPA:
            case TelephonyManager.NETWORK_TYPE_UMTS: return "3G";
            case TelephonyManager.NETWORK_TYPE_EDGE:
            case TelephonyManager.NETWORK_TYPE_GPRS:
            case TelephonyManager.NETWORK_TYPE_GSM: return "2G";
            default: return type > 0 ? "NET_" + type : "UNKNOWN";
        }
    }

    JSONArray subscriptions() {
        JSONArray list = new JSONArray();
        List<SubscriptionInfo> activeList = subscriptionManager.getActiveSubscriptionInfoList();
        Set<Integer> activeIds = new HashSet<>();
        if (activeList != null) {
            for (SubscriptionInfo s : activeList) activeIds.add(s.getSubscriptionId());
        }
        Map<Integer, PhoneAccountHandle> accountMap = mapPhoneAccounts();
        List<SubscriptionInfo> all = platform.getAllSubscriptions(subscriptionManager);
        // Collect confirmed stored numbers across all subscriptions to prevent cross-SIM default fallback leak
        Map<Integer, String> storedNumbersBySub = new HashMap<>();
        for (SubscriptionInfo s : all) {
            try {
                @SuppressWarnings("deprecation")
                String n = s.getNumber();
                if (n != null && !n.trim().isEmpty()) storedNumbersBySub.put(s.getSubscriptionId(), n.trim());
            } catch (Throwable ignored) {}
        }
        for (SubscriptionInfo s : all) {
            int subId = s.getSubscriptionId();
            boolean isActive = activeIds.contains(subId) && s.getSimSlotIndex() >= 0;
            String displayName = s.getDisplayName() != null ? s.getDisplayName().toString() : "";
            String carrierName = s.getCarrierName() != null ? s.getCarrierName().toString() : "";
            String iccid = s.getIccId() != null ? s.getIccId().trim() : "";
            Set<String> otherNumbers = new HashSet<>();
            for (Map.Entry<Integer, String> e : storedNumbersBySub.entrySet()) {
                if (e.getKey() != subId) otherNumbers.add(e.getValue());
            }
            String[] numInfo = platform.readPhoneNumber(s, isActive, subscriptionManager, phone, otherNumbers);
            String cellularState = isActive ? "unknown" : "inactive";
            String cellularNetworkType = "UNKNOWN";
            Boolean iwlanRegistered = isActive ? null : false;
            Integer signalLevel = null;
            Integer signalDbm = null;

            if (isActive) {
                TelephonyManager subTm = phone.createForSubscriptionId(subId);
                try {
                    ServiceState ss = subTm.getServiceState();
                    if (ss != null) {
                        cellularState = serviceStateName(ss.getState());
                        boolean foundIwlan = false;
                        int wwanTech = TelephonyManager.NETWORK_TYPE_UNKNOWN;
                        for (NetworkRegistrationInfo nri : ss.getNetworkRegistrationInfoList()) {
                            if (nri.getTransportType() == AccessNetworkConstants.TRANSPORT_TYPE_WLAN && nri.isRegistered()) {
                                foundIwlan = true;
                            }
                            if (nri.getTransportType() == AccessNetworkConstants.TRANSPORT_TYPE_WWAN && nri.isRegistered() && nri.getAccessNetworkTechnology() > 0) {
                                wwanTech = nri.getAccessNetworkTechnology();
                            }
                        }
                        iwlanRegistered = foundIwlan;
                        cellularNetworkType = wwanTech > 0 ? networkTypeName(wwanTech) : (foundIwlan ? "IWLAN" : "UNKNOWN");
                    }
                } catch (Throwable ignored) {}
                try {
                    android.telephony.SignalStrength sig = subTm.getSignalStrength();
                    if (sig != null) {
                        int lvl = sig.getLevel();
                        if (lvl >= 0 && lvl <= 4) signalLevel = lvl;
                        int bestDbm = Integer.MIN_VALUE;
                        for (android.telephony.CellSignalStrength css : sig.getCellSignalStrengths()) {
                            int d = css.getDbm();
                            if (d < 0 && d > -150 && d > bestDbm) bestDbm = d;
                        }
                        if (bestDbm != Integer.MIN_VALUE) signalDbm = bestDbm;
                    }
                } catch (Throwable ignored) {}
            }

            ShellPlatform.ImsStatus ims = platform.queryImsStatus(subId, isActive);
            PhoneAccountHandle handle = isActive ? accountMap.get(subId) : null;

            list.put(json(
                "id", subId,
                "slot", isActive ? s.getSimSlotIndex() : -1,
                "label", !displayName.isEmpty() ? displayName : (!carrierName.isEmpty() ? carrierName : ("SIM " + subId)),
                "active", isActive,
                "iccid", iccid,
                "displayName", displayName,
                "carrierName", carrierName,
                "mcc", s.getMccString() != null ? s.getMccString() : "",
                "mnc", s.getMncString() != null ? s.getMncString() : "",
                "phoneNumber", numInfo[0],
                "phoneNumberSource", numInfo[1],
                "phoneAccountId", handle != null ? handle.getId() : null,
                "cellularState", cellularState,
                "cellularNetworkType", cellularNetworkType,
                "signalLevel", signalLevel,
                "signalDbm", signalDbm,
                "iwlanRegistered", iwlanRegistered,
                "imsRegistered", ims.imsRegistered,
                "imsRegistrationTech", ims.imsRegistrationTech,
                "wifiCallingEnabled", ims.wifiCallingEnabled,
                "wifiCallingRegistered", ims.wifiCallingRegistered
            ));
        }
        return list;
    }

    int requireActiveSubscription(JSONObject args, boolean allowDefault) throws Exception {
        int id;
        if (args.has("subscriptionId")) {
            id = (int) Wire.integer(args, "subscriptionId", -1, 1, Integer.MAX_VALUE);
        } else if (allowDefault) {
            id = SubscriptionManager.getDefaultSmsSubscriptionId();
        } else {
            return -1;
        }
        List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
        if (active != null) {
            for (SubscriptionInfo s : active) {
                if (s.getSubscriptionId() == id && s.getSimSlotIndex() >= 0) return id;
            }
        }
        throw new IllegalArgumentException("目标 SIM 订阅（subId=" + id + "）未激活，禁止静默回退到其他卡");
    }

    PhoneAccountHandle resolvePhoneAccountHandle(int subId) throws Exception {
        List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
        boolean isActive = false;
        if (active != null) {
            for (SubscriptionInfo s : active) {
                if (s.getSubscriptionId() == subId && s.getSimSlotIndex() >= 0) { isActive = true; break; }
            }
        }
        if (!isActive) {
            throw new IllegalStateException("目标 SIM 订阅（subId=" + subId + "）未激活，禁止回退其他卡拨号");
        }
        PhoneAccountHandle handle = mapPhoneAccounts().get(subId);
        if (handle == null) {
            throw new IllegalStateException("未找到 subId=" + subId + " 对应的 PhoneAccountHandle，禁止静默回退错卡");
        }
        return handle;
    }

    JSONObject validate(String op, JSONObject args) throws Exception {
        if (op.equals("history")) { Wire.fields(args, "limit", "beforeId", "afterId"); return args; }
        if (op.equals("send")) { Wire.fields(args, "number", "body", "subscriptionId"); Wire.number(args); Wire.body(args); requireActiveSubscription(args, true); return args; }
        if (op.equals("dial")) {
            Wire.fields(args, "number", "subscriptionId");
            Wire.number(args);
            if (args.has("subscriptionId")) Wire.integer(args, "subscriptionId", -1, 1, Integer.MAX_VALUE);
            return args;
        }
        if (op.equals("switch_profile")) {
            Wire.fields(args, "targetLabel", "expectedIccid", "slot", "timeoutMs");
            Wire.string(args, "targetLabel");
            String expectedIccid = Wire.string(args, "expectedIccid").trim();
            if (!expectedIccid.matches("[0-9]{18,22}")) {
                throw new IllegalArgumentException("切卡必须提供合法的目标 expectedIccid（18–22位数字），禁止无可靠目标切换");
            }
            if (args.has("slot")) Wire.integer(args, "slot", 1, 0, 1);
            if (args.has("timeoutMs")) Wire.integer(args, "timeoutMs", 35000, 5000, 60000);
            return args;
        }
        if (op.equals("media_prepare") || op.equals("media_start")) {
            Wire.fields(args, "mode");
            String mode = args.optString("mode", "human");
            if (!mode.equals("human") && !mode.equals("gpt")) throw new IllegalArgumentException("Invalid media mode");
            return args;
        }
        if (op.equals("tap")) {
            Wire.fields(args, "x", "y");
            double x = Wire.decimal(args, "x");
            double y = Wire.decimal(args, "y");
            if (x < 0 || x > 1 || y < 0 || y > 1) throw new IllegalArgumentException("屏幕点击坐标超出范围");
            return args;
        }
        if (op.equals("swipe")) {
            Wire.fields(args, "x1", "y1", "x2", "y2", "durationMs");
            double[] coordinates = {
                Wire.decimal(args, "x1"), Wire.decimal(args, "y1"),
                Wire.decimal(args, "x2"), Wire.decimal(args, "y2")
            };
            for (double coordinate : coordinates) {
                if (coordinate < 0 || coordinate > 1) throw new IllegalArgumentException("屏幕滑动坐标超出范围");
            }
            Wire.integer(args, "durationMs", 260, 50, 2000);
            return args;
        }
        if (op.equals("back")) {
            Wire.fields(args);
            return args;
        }
        if (op.equals("text")) {
            Wire.fields(args, "text");
            String text = Wire.string(args, "text");
            if (text.isEmpty() || text.length() > 2000) throw new IllegalArgumentException("文本长度需为 1–2000");
            for (int i = 0; i < text.length(); i++) {
                char c = text.charAt(i);
                if ((c < 32 && c != '\n' && c != '\r' && c != '\t') || (c >= 127 && c <= 159)) {
                    throw new IllegalArgumentException("Unsupported control character");
                }
                if (Character.isHighSurrogate(c)) {
                    if (++i >= text.length() || !Character.isLowSurrogate(text.charAt(i))) throw new IllegalArgumentException("Invalid Unicode");
                } else if (Character.isLowSurrogate(c)) {
                    throw new IllegalArgumentException("Invalid Unicode");
                }
            }
            return args;
        }
        if (op.equals("key")) {
            Wire.fields(args, "key");
            String key = Wire.string(args, "key");
            if (!Arrays.asList(
                "backspace", "enter", "delete", "tab", "escape",
                "arrowleft", "arrowright", "arrowup", "arrowdown", "home", "end"
            ).contains(key)) {
                throw new IllegalArgumentException("Unsupported key");
            }
            return args;
        }
        if (!Arrays.asList("status", "answer", "hangup", "media_stop").contains(op)) throw new IllegalArgumentException("Unknown operation");
        Wire.fields(args);
        return args;
    }

    synchronized void markAttempt(String id) throws Exception {
        if (!journal.mark(id)) throw new IllegalStateException("Already attempted; result unknown, do not retry automatically");
    }

    PendingIntent receipt(String action, String id, int part, int parts) throws Exception {
        return platform.receipt((intent, result) -> {
            int deliveryStatus = -1;
            if (intent != null && intent.hasExtra("pdu")) try {
                SmsMessage report = SmsMessage.createFromPdu(intent.getByteArrayExtra("pdu"), intent.getStringExtra("format"));
                if (report != null) deliveryStatus = report.getStatus();
            } catch (Exception ignored) {}
            emit("sms_status", json("id", id, "part", part, "parts", parts, "resultCode", result,
                "deliveryStatus", deliveryStatus, "phase", action.equals(sentAction) ? "sent" : "delivered"));
        });
    }

    JSONObject execute(String id, String op, JSONObject args) throws Exception {
        validate(op, args);
        if (op.equals("status")) {
            syncPreciseListeners();
            int current = phone.getCallState();
            if (current != signals.coarse) { synchronized (signals) { signals.coarse(current, ""); call = callSnapshot(); } callChanged(); }
            boolean locked = platform.isDeviceLocked();
            return json(
                "call", call,
                "subscriptions", subscriptions(),
                "battery", platform.queryBattery(),
                "highestSmsId", highestSms(),
                "smsReceiver", true,
                "callListener", true,
                "switchCapability", json(
                    "method", "stk_ui",
                    "available", !locked,
                    "locked", locked,
                    "reason", locked ? "设备已锁屏，需先解锁屏幕后方可执行受保护 STK 界面切卡" : "支持受保护 STK 界面切卡"
                ),
                "media", json("enabled", true, "sampleRate", 16000, "channels", 1, "encoding", "s16le", "downlinkSource", "incall-rec-downlink")
            );
        }
        if (op.equals("history")) return history(args);
        if (op.equals("media_start") || op.equals("media_prepare")) {
            syncPreciseListeners();
            if (!signals.precise) throw new IllegalStateException("Precise call signaling unavailable");
            prepareAudio();
            emit("media", json("active", true));
            return json("accepted", true);
        }
        if (op.equals("media_stop")) { stopAudio(); return json("accepted", true); }
        if (op.equals("tap")) {
            platform.injectTap((float) Wire.decimal(args, "x"), (float) Wire.decimal(args, "y"));
            return json("accepted", true);
        }
        if (op.equals("swipe")) {
            platform.injectSwipe(
                (float) Wire.decimal(args, "x1"), (float) Wire.decimal(args, "y1"),
                (float) Wire.decimal(args, "x2"), (float) Wire.decimal(args, "y2"),
                Wire.integer(args, "durationMs", 260, 50, 2000));
            return json("accepted", true);
        }
        if (op.equals("back")) {
            platform.injectBack();
            return json("accepted", true);
        }
        if (op.equals("text")) {
            platform.injectText(Wire.string(args, "text"));
            return json("accepted", true);
        }
        if (op.equals("key")) {
            platform.injectKey(Wire.string(args, "key"));
            return json("accepted", true);
        }
        if (op.equals("switch_profile")) {
            if (!call.getString("state").equals("idle")) throw new IllegalStateException("通话进行中，禁止切换 SIM 配置");
            String targetLabel = args.optString("targetLabel", "").trim();
            String expectedIccid = Wire.string(args, "expectedIccid").trim();
            if (targetLabel.isEmpty()) targetLabel = expectedIccid;
            int slot = (int) Wire.integer(args, "slot", 1, 0, 1);
            long timeoutMs = Wire.integer(args, "timeoutMs", 45000, 5000, 60000);
            long deadline = System.currentTimeMillis() + timeoutMs;

            int currentSlotSubId = -1;
            List<SubscriptionInfo> preActive = subscriptionManager.getActiveSubscriptionInfoList();
            if (preActive != null) {
                for (SubscriptionInfo s : preActive) {
                    if (s.getSimSlotIndex() == slot && s.getSubscriptionId() > 0) {
                        currentSlotSubId = s.getSubscriptionId();
                        break;
                    }
                }
            }

            boolean wasAirplaneOn = platform.isAirplaneModeOn();
            boolean tempDisabledAirplane = false;
            try {
                if (wasAirplaneOn) {
                    platform.setAirplaneMode(false);
                    tempDisabledAirplane = true;
                    Thread.sleep(3000);
                }

                String detail = StkProfileSwitcher.switchProfile(platform, targetLabel, expectedIccid, slot, currentSlotSubId, deadline);
                boolean matched = false;
                int activeSubId = -1;
                String activeIccid = "";
                while (System.currentTimeMillis() < deadline) {
                    Thread.sleep(1000);
                    List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
                    if (active != null) {
                        for (SubscriptionInfo s : active) {
                            if (s.getSimSlotIndex() == slot && s.getSubscriptionId() > 0) {
                                String curIccid = s.getIccId() != null ? s.getIccId().trim() : "";
                                activeSubId = s.getSubscriptionId();
                                activeIccid = curIccid;
                                if (expectedIccid.equals(curIccid)) {
                                    matched = true;
                                    break;
                                }
                            }
                        }
                    }
                    if (matched) break;
                }
                syncPreciseListeners();
                if (tempDisabledAirplane) {
                    // Delay restoring airplane mode by 2s so the JSON result frame is cleanly flushed over WSS first
                    tempDisabledAirplane = false;
                    worker.schedule(() -> {
                        try { platform.setAirplaneMode(true); } catch (Throwable ignored) {}
                    }, 2, TimeUnit.SECONDS);
                }
                return json(
                    "accepted", true,
                    "matched", matched,
                    "slot", slot,
                    "activeSubId", activeSubId > 0 ? activeSubId : null,
                    "activeIccid", activeIccid,
                    "temporaryAirplaneDisabled", wasAirplaneOn,
                    "detail", detail,
                    "subscriptions", subscriptions()
                );
            } finally {
                if (tempDisabledAirplane) {
                    try { platform.setAirplaneMode(true); } catch (Throwable ignored) {}
                }
            }
        }
        markAttempt(id);
        if (op.equals("send")) {
            int subId = requireActiveSubscription(args, true);
            SmsManager sms = platform.context.getSystemService(SmsManager.class).createForSubscriptionId(subId);
            ArrayList<String> parts = sms.divideMessage(Wire.body(args));
            ArrayList<PendingIntent> sent = new ArrayList<>(), delivered = new ArrayList<>();
            for (int i = 0; i < parts.size(); i++) { sent.add(receipt(sentAction, id, i, parts.size())); delivered.add(receipt(deliveredAction, id, i, parts.size())); }
            sms.sendMultipartTextMessage(Wire.number(args), null, parts, sent, delivered);
            return json("accepted", true, "parts", parts.size(), "status", "submitted", "subscriptionId", subId);
        }
        if (op.equals("dial")) {
            if (!call.getString("state").equals("idle")) throw new IllegalStateException("Call already active");
            if (audio == null || !audio.running) throw new IllegalStateException("Prepare media before dialing");
            syncPreciseListeners();
            Bundle extras = new Bundle();
            int subId = -1;
            if (args.has("subscriptionId")) {
                subId = (int) Wire.integer(args, "subscriptionId", -1, 1, Integer.MAX_VALUE);
                PhoneAccountHandle handle = resolvePhoneAccountHandle(subId);
                extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle);
            }
            synchronized (signals) {
                signals.number = Wire.number(args);
                if (subId > 0) signals.subscriptionId = subId;
                call = callSnapshot();
            }
            telecom.placeCall(Uri.fromParts("tel", Wire.number(args), null), extras);
            return json("accepted", true, "subscriptionId", subId > 0 ? subId : null);
        }
        if (op.equals("answer")) {
            if (!call.getString("state").equals("ringing")) throw new IllegalStateException("No ringing call");
            if (audio == null || !audio.running) throw new IllegalStateException("Prepare media before answering");
            telecom.acceptRingingCall();
            return json("accepted", true);
        }
        return json("accepted", telecom.endCall());
    }

    synchronized void pcm(byte[] payload) {
        Events target = events;
        if (target != null && !call.optString("state").equals("idle")) target.pcm(payload);
    }

    public void acceptPcm(byte[] value) {
        if (value == null || value.length != 640) throw new IllegalArgumentException("Expected 20ms PCM");
        CallAudio stream = audio;
        if (stream != null && stream.running) try { stream.accept(value); } catch (IOException error) { stopAudio(); emit("media", json("active", false, "error", error(error))); }
    }

    public synchronized JSONObject request(JSONObject request) throws Exception {
        Wire.fields(request, "v", "t", "id", "op", "args");
        String id = Wire.string(request, "id");
        if (!id.matches("[a-zA-Z0-9-]{1,100}") || request.getInt("v") != 1 || !request.getString("t").equals("request")) throw new IllegalArgumentException("Invalid request");
        return execute(id, Wire.string(request, "op"), request.getJSONObject("args"));
    }

    public void disconnect() { events = null; stopAudio(); }

    void audioDiagnostics(CallAudio stream) {
        if (audio != stream || !stream.running) return;
        try {
            double[] d = stream.counters.snapshot();
            emit("media_diagnostics", json("receivedFrames", (long) d[0], "receivedNonSilent", (long) d[1], "writtenFrames", (long) d[2], "writtenNonSilent", (long) d[3], "queueDrops", (long) d[4], "receivedLevel", d[5], "writtenLevel", d[6], "gate", stream.gate, "mode", stream.mode, "route", stream.route, "output", stream.output, "outputFlags", stream.outputFlags, "profileVerified", stream.profileVerified, "session", stream.sessionId, "txReopens", stream.txReopens));
        } catch (Exception ignored) {}
        if (audio == stream && stream.running) scheduleAudioDiagnostics(stream);
    }

    void stopAudio() {
        CallAudio stream;
        synchronized (audioLock) { stream = audio; audio = null; }
        if (stream != null) { stream.stop(); emit("media", json("active", false)); }
    }

    static String error(Throwable e) {
        while (e.getCause() != null) e = e.getCause();
        return e.getClass().getSimpleName() + ": " + e.getMessage();
    }
}
