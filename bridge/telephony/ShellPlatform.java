import android.app.Instrumentation;
import android.app.KeyguardManager;
import android.content.*;
import android.database.Cursor;
import android.graphics.Rect;
import android.net.Uri;
import android.os.*;
import android.telephony.SubscriptionInfo;
import android.telephony.SubscriptionManager;
import android.telephony.TelephonyManager;
import android.telephony.ims.ImsManager;
import android.telephony.ims.ImsMmTelManager;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityNodeInfo;
import java.lang.reflect.*;
import java.util.*;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

/** Android 12/13+ shell adapter. No commands or subprocesses are used for business data. */
final class ShellPlatform {
    static Context instrumentedContext;
    static Instrumentation instrumentation;
    final String callingPackage;
    final Context context;
    final Object activityManager;
    final AttributionSource attribution;
    ShellPlatform() throws Exception {
        if(instrumentedContext==null)throw new SecurityException("Shell permission adoption required");
        context=instrumentedContext;
        callingPackage=context.getPackageName();
        attribution=context.getAttributionSource();
        activityManager=Class.forName("android.app.ActivityManager").getMethod("getService").invoke(null);
    }
    interface CursorReader<T> { T read(Cursor cursor) throws Exception; }

    static Object getBinderService(String name, String stubClass) throws Exception {
        IBinder service = (IBinder) Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, name);
        if (service == null) return null;
        return Class.forName(stubClass).getMethod("asInterface", IBinder.class).invoke(null, service);
    }

    /** Register precise call listener for a specific subscription ID (multi-SIM safe). */
    Object listenPreciseForSub(int subId, Consumer<int[]> changed, BiConsumer<Integer, Integer> disconnected, Consumer<android.telephony.ims.ImsReasonInfo> imsDisconnected) throws Exception {
        Class<?> listenerType = Class.forName("com.android.internal.telephony.IPhoneStateListener");
        Class<?> stub = Class.forName("com.android.internal.telephony.IPhoneStateListener$Stub");
        Field stateField = stub.getDeclaredField("TRANSACTION_onPreciseCallStateChanged");
        Field disconnectField = stub.getDeclaredField("TRANSACTION_onCallDisconnectCauseChanged");
        Field imsField = stub.getDeclaredField("TRANSACTION_onImsCallDisconnectCauseChanged");
        stateField.setAccessible(true); disconnectField.setAccessible(true); imsField.setAccessible(true);
        final int stateCode = stateField.getInt(null), disconnectCode = disconnectField.getInt(null), imsCode = imsField.getInt(null);
        Class<?> preciseType = Class.forName("android.telephony.PreciseCallState");
        final Parcelable.Creator<?> creator = (Parcelable.Creator<?>) preciseType.getField("CREATOR").get(null);
        final Method[] getters = new Method[5];
        String[] names = {"getRingingCallState", "getForegroundCallState", "getBackgroundCallState", "getDisconnectCause", "getPreciseDisconnectCause"};
        for (int i = 0; i < names.length; i++) getters[i] = preciseType.getMethod(names[i]);
        Handler handler = new Handler(Looper.getMainLooper());
        Binder binder = new Binder() {
            @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
                if (code == INTERFACE_TRANSACTION) { if (reply != null) reply.writeString(listenerType.getName()); return true; }
                if (code != stateCode && code != disconnectCode && code != imsCode) return super.onTransact(code, data, reply, flags);
                data.enforceInterface(listenerType.getName());
                if (code == imsCode) {
                    android.telephony.ims.ImsReasonInfo reason = data.readInt() == 0 ? null : android.telephony.ims.ImsReasonInfo.CREATOR.createFromParcel(data);
                    if (reason != null) handler.post(() -> imsDisconnected.accept(reason));
                    return true;
                }
                if (code == disconnectCode) {
                    int cause = data.readInt(), precise = data.readInt();
                    handler.post(() -> disconnected.accept(cause, precise));
                    return true;
                }
                try {
                    Object value = data.readInt() == 0 ? null : creator.createFromParcel(data);
                    if (value != null) {
                        int[] states = new int[5];
                        for (int i = 0; i < states.length; i++) states[i] = (Integer) getters[i].invoke(value);
                        handler.post(() -> changed.accept(states));
                    }
                } catch (Exception error) { System.err.println("precise call callback: " + error); }
                return true;
            }
        };
        Object listener = Proxy.newProxyInstance(listenerType.getClassLoader(), new Class<?>[]{listenerType}, (proxy, method, args) -> {
            if (method.getName().equals("asBinder")) return binder;
            if (method.getName().equals("toString")) return "ShellPreciseCallListener(" + subId + ")";
            if (method.getName().equals("hashCode")) return System.identityHashCode(proxy);
            if (method.getName().equals("equals")) return proxy == args[0];
            throw new UnsupportedOperationException(method.getName());
        });
        Object registry = getBinderService("telephony.registry", "com.android.internal.telephony.ITelephonyRegistry$Stub");
        if (registry == null) throw new IllegalStateException("telephony.registry unavailable");
        Class<?> callback = Class.forName("android.telephony.TelephonyCallback");
        int[] events = {
            callback.getField("EVENT_PRECISE_CALL_STATE_CHANGED").getInt(null),
            callback.getField("EVENT_CALL_DISCONNECT_CAUSE_CHANGED").getInt(null),
            callback.getField("EVENT_IMS_CALL_DISCONNECT_CAUSE_CHANGED").getInt(null)
        };
        invokeRegistryListen(registry, listenerType, subId, listener, events);
        return listener;
    }

    void unlistenPreciseForSub(int subId, Object listener) {
        if (listener == null) return;
        try {
            Class<?> listenerType = Class.forName("com.android.internal.telephony.IPhoneStateListener");
            Object registry = getBinderService("telephony.registry", "com.android.internal.telephony.ITelephonyRegistry$Stub");
            if (registry != null) invokeRegistryListen(registry, listenerType, subId, listener, new int[0]);
        } catch (Exception ignored) {}
    }

    private void invokeRegistryListen(Object registry, Class<?> listenerType, int subId, Object listener, int[] events) throws Exception {
        for (Method m : registry.getClass().getMethods()) {
            if (!m.getName().equals("listenWithEventList")) continue;
            Class<?>[] p = m.getParameterTypes();
            if (p.length == 6 && p[0] == int.class && p[3] == listenerType) {
                m.invoke(registry, subId, callingPackage, null, listener, events, true);
                return;
            }
            if (p.length == 8 && p[0] == boolean.class && p[1] == boolean.class && p[2] == int.class && p[5] == listenerType) {
                m.invoke(registry, false, false, subId, callingPackage, null, listener, events, true);
                return;
            }
        }
        throw new NoSuchMethodException("ITelephonyRegistry.listenWithEventList (6 or 8 params)");
    }

    /** Fetch all known subscriptions (active + historical inactive) via ISub, fallback to active list. */
    @SuppressWarnings("unchecked")
    List<SubscriptionInfo> getAllSubscriptions(SubscriptionManager sm) {
        try {
            Object isub = getBinderService("isub", "com.android.internal.telephony.ISub$Stub");
            if (isub != null) {
                for (Method m : isub.getClass().getMethods()) {
                    if (!m.getName().equals("getAllSubInfoList")) continue;
                    Class<?>[] p = m.getParameterTypes();
                    if (p.length == 2 && p[0] == String.class && p[1] == String.class) {
                        List<SubscriptionInfo> list = (List<SubscriptionInfo>) m.invoke(isub, callingPackage, null);
                        if (list != null) return list;
                    }
                }
            }
        } catch (Throwable ignored) {}
        List<SubscriptionInfo> active = sm.getActiveSubscriptionInfoList();
        return active != null ? active : Collections.emptyList();
    }

    /** Safely read phone number for a subscription without falling back to default SIM on inactive or blank profiles. */
    String[] readPhoneNumber(SubscriptionInfo info, boolean active, SubscriptionManager sm, TelephonyManager tm, Set<String> otherKnownNumbers) {
        int subId = info.getSubscriptionId();
        // Safe for both active and inactive profiles: SubscriptionInfo.getNumber() reflects stored SIM/IMS record.
        String stored = "";
        try {
            @SuppressWarnings("deprecation")
            String raw = info.getNumber();
            if (raw != null && !raw.trim().isEmpty()) stored = raw.trim();
        } catch (Throwable ignored) {}

        if (active) {
            if (Build.VERSION.SDK_INT >= 33) {
                try {
                    String num = sm.getPhoneNumber(subId);
                    if (num != null && !num.trim().isEmpty()) {
                        String clean = num.trim();
                        if (!stored.isEmpty() || otherKnownNumbers == null || !otherKnownNumbers.contains(clean)) {
                            return new String[]{clean, "subscription_manager"};
                        }
                    }
                } catch (Throwable ignored) {}
            }
            try {
                @SuppressWarnings("deprecation")
                String line1 = tm.createForSubscriptionId(subId).getLine1Number();
                if (line1 != null && !line1.trim().isEmpty()) {
                    String clean = line1.trim();
                    if (!stored.isEmpty() || otherKnownNumbers == null || !otherKnownNumbers.contains(clean)) {
                        return new String[]{clean, "line1"};
                    }
                }
            } catch (Throwable ignored) {}
        }
        if (!stored.isEmpty()) return new String[]{stored, "sub_info"};
        return new String[]{"", "none"};
    }

    boolean isAirplaneModeOn() {
        try {
            return android.provider.Settings.Global.getInt(context.getContentResolver(), android.provider.Settings.Global.AIRPLANE_MODE_ON, 0) != 0;
        } catch (Throwable ignored) {
            return false;
        }
    }

    /** Temporarily toggle airplane mode via official ConnectivityManager while keeping mobile data disabled and Wi-Fi enabled. */
    void setAirplaneMode(boolean enabled) throws Exception {
        android.net.wifi.WifiManager wm = context.getSystemService(android.net.wifi.WifiManager.class);
        boolean wifiWasEnabled = wm != null && wm.isWifiEnabled();
        if (!enabled) {
            // Double-ensure mobile data stays disabled before turning off airplane mode
            try {
                TelephonyManager tm = context.getSystemService(TelephonyManager.class);
                if (tm != null) {
                    Method setData = tm.getClass().getMethod("setDataEnabled", boolean.class);
                    setData.invoke(tm, false);
                }
            } catch (Throwable ignored) {}
        }
        android.net.ConnectivityManager cm = context.getSystemService(android.net.ConnectivityManager.class);
        if (cm == null) throw new IllegalStateException("ConnectivityManager unavailable");
        Method setAirplane = cm.getClass().getMethod("setAirplaneMode", boolean.class);
        setAirplane.invoke(cm, enabled);
        if (enabled && wifiWasEnabled && wm != null) {
            try {
                Thread.sleep(600);
                @SuppressWarnings("deprecation")
                boolean ok = wm.setWifiEnabled(true);
            } catch (Throwable ignored) {}
        }
    }

    static final class ImsStatus {
        Boolean imsRegistered;
        String imsRegistrationTech = "unknown";
        Boolean wifiCallingEnabled;
        Boolean wifiCallingRegistered;
    }

    ImsStatus queryImsStatus(int subId, boolean active) {
        ImsStatus out = new ImsStatus();
        if (!active) {
            out.imsRegistered = false;
            out.imsRegistrationTech = "none";
            out.wifiCallingRegistered = false;
            return out;
        }
        try {
            Object iphone = getBinderService("phone", "com.android.internal.telephony.ITelephony$Stub");
            if (iphone != null) {
                try {
                    Object reg = iphone.getClass().getMethod("isImsRegistered", int.class).invoke(iphone, subId);
                    if (reg instanceof Boolean) out.imsRegistered = (Boolean) reg;
                } catch (Throwable ignored) {}
                try {
                    Object tech = iphone.getClass().getMethod("getImsRegTechnologyForMmTel", int.class).invoke(iphone, subId);
                    if (tech instanceof Integer) {
                        int t = (Integer) tech;
                        switch (t) {
                            case 0: out.imsRegistrationTech = "lte"; break;
                            case 1: out.imsRegistrationTech = "iwlan"; break;
                            case 2: out.imsRegistrationTech = "cross_sim"; break;
                            case 3: out.imsRegistrationTech = "nr"; break;
                            case -1: out.imsRegistrationTech = "none"; break;
                            default: out.imsRegistrationTech = "unknown"; break;
                        }
                    }
                } catch (Throwable ignored) {}
            }
        } catch (Throwable ignored) {}
        try {
            ImsManager imsManager = context.getSystemService(ImsManager.class);
            if (imsManager != null) {
                ImsMmTelManager mmTel = imsManager.getImsMmTelManager(subId);
                if (mmTel != null) out.wifiCallingEnabled = mmTel.isVoWiFiSettingEnabled();
            }
        } catch (Throwable ignored) {}
        if (out.imsRegistered != null) {
            out.wifiCallingRegistered = Boolean.TRUE.equals(out.imsRegistered) && "iwlan".equals(out.imsRegistrationTech);
        }
        return out;
    }

    org.json.JSONObject queryBattery() {
        try {
            android.content.IntentFilter filter = new android.content.IntentFilter(android.content.Intent.ACTION_BATTERY_CHANGED);
            android.content.Intent battery = context.registerReceiver(null, filter);
            if (battery == null) return null;
            int level = battery.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1);
            int scale = battery.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, 100);
            int status = battery.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1);
            int plugged = battery.getIntExtra(android.os.BatteryManager.EXTRA_PLUGGED, 0);
            int tempTenth = battery.getIntExtra(android.os.BatteryManager.EXTRA_TEMPERATURE, Integer.MIN_VALUE);
            int pct = (level >= 0 && scale > 0) ? Math.round((level * 100f) / scale) : -1;
            boolean charging = status == android.os.BatteryManager.BATTERY_STATUS_CHARGING;
            boolean full = status == android.os.BatteryManager.BATTERY_STATUS_FULL;
            String pluggedType = "none";
            if ((plugged & android.os.BatteryManager.BATTERY_PLUGGED_AC) != 0) pluggedType = "ac";
            else if ((plugged & android.os.BatteryManager.BATTERY_PLUGGED_USB) != 0) pluggedType = "usb";
            else if ((plugged & android.os.BatteryManager.BATTERY_PLUGGED_WIRELESS) != 0) pluggedType = "wireless";
            org.json.JSONObject obj = new org.json.JSONObject();
            obj.put("level", pct >= 0 ? pct : org.json.JSONObject.NULL);
            obj.put("charging", charging);
            obj.put("full", full);
            obj.put("plugged", plugged != 0);
            obj.put("pluggedType", pluggedType);
            if (tempTenth != Integer.MIN_VALUE) {
                obj.put("temperatureC", Math.round(tempTenth) / 10.0);
            }
            return obj;
        } catch (Throwable ignored) {
            return null;
        }
    }

    boolean isDeviceSecure() {
        try {
            KeyguardManager km = context.getSystemService(KeyguardManager.class);
            return km != null && km.isDeviceSecure();
        } catch (Throwable ignored) {
            return true;
        }
    }

    boolean isDeviceLocked() {
        try {
            KeyguardManager km = context.getSystemService(KeyguardManager.class);
            if (km == null) return false;
            // Only treat as blocking lock when a credential/PIN lock is actively engaged.
            // Unsecured swipe keyguard can be dismissed automatically during STK profile switching.
            return km.isDeviceSecure() && (km.isDeviceLocked() || km.isKeyguardLocked());
        } catch (Throwable ignored) {
            return true;
        }
    }

    boolean isKeyguardShowing() {
        try {
            KeyguardManager km = context.getSystemService(KeyguardManager.class);
            return km != null && km.isKeyguardLocked();
        } catch (Throwable ignored) {
            return false;
        }
    }

    boolean isScreenInteractive() {
        try {
            android.os.PowerManager pm = context.getSystemService(android.os.PowerManager.class);
            return pm != null && pm.isInteractive();
        } catch (Throwable ignored) {
            return true;
        }
    }

    /**
     * AOSP/LineageOS 14 KeyguardViewMediator wakes the display ~5 s after screen-off when the lock
     * screen is disabled and Doze/AOD is active: doKeyguardLocked() -> hideLocked() -> handleHide()
     * observes mAodShowing=true and calls wakeUp(WAKE_REASON_GESTURE). Disabling every input to
     * AmbientDisplayConfiguration.enabled() makes DreamManagerService skip the Doze component, so
     * DozeService never starts and mAodShowing stays false.
     */
    void disableDozeWakeLoopWhenLockScreenDisabled() {
        try {
            Class<?> lockPatternUtilsClass = Class.forName("com.android.internal.widget.LockPatternUtils");
            Object lockPatternUtils = lockPatternUtilsClass.getConstructor(Context.class).newInstance(context);
            boolean lockScreenDisabled = (Boolean) lockPatternUtilsClass
                .getMethod("isLockScreenDisabled", int.class)
                .invoke(lockPatternUtils, android.os.Process.myUserId());
            if (!lockScreenDisabled) return;
            String[] keys = {
                "doze_enabled", "doze_always_on",
                "doze_pick_up_gesture", "doze_pulse_on_long_press", "doze_pulse_on_double_tap",
                "doze_wake_screen_gesture", "doze_wake_display_gesture",
                "doze_tap_gesture", "doze_quick_pickup_gesture"
            };
            ContentResolver resolver = context.getContentResolver();
            boolean changed = false;
            for (String key : keys) {
                if (android.provider.Settings.Secure.getInt(resolver, key, 1) != 0) {
                    android.provider.Settings.Secure.putInt(resolver, key, 0);
                    changed = true;
                }
            }
            if (changed) {
                android.util.Log.i("PhoneLinkHost", "disabled ambient/doze display for disabled lock screen");
            }
        } catch (Throwable error) {
            android.util.Log.w("PhoneLinkHost", "ambient/doze workaround skipped", error);
        }
    }

    /** Inject one normalized tap using the shell-granted instrumentation identity. */
    void injectTap(float normalizedX, float normalizedY) throws Exception {
        validateNormalized(normalizedX, normalizedY);
        Instrumentation inst = instrumentation;
        if (inst == null) throw new IllegalStateException("特权 Instrumentation 不可用");
        if (Looper.myLooper() == Looper.getMainLooper()) throw new IllegalStateException("点击注入不能在主线程执行");
        Rect bounds = screenBounds();
        float x = clampCoordinate(normalizedX * bounds.width(), bounds.width());
        float y = clampCoordinate(normalizedY * bounds.height(), bounds.height());
        long downTime = SystemClock.uptimeMillis();
        MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, x, y, 0);
        MotionEvent up = MotionEvent.obtain(downTime, downTime + 40, MotionEvent.ACTION_UP, x, y, 0);
        down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
        up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
        try {
            // Android 14 的 Instrumentation.sendPointerSync 只向本应用 UID 拥有的窗口注入，
            // 点击其他应用会被系统拒绝；UiAutomation 在 shell 侧按当前焦点窗口注入。
            android.app.UiAutomation automation = injectionAutomation(inst);
            if (!automation.injectInputEvent(down, true) || !automation.injectInputEvent(up, true)) {
                throw new IllegalStateException("系统拒绝注入点击事件");
            }
        } finally {
            down.recycle();
            up.recycle();
        }
    }

    /** Inject one normalized swipe gesture (DOWN → interpolated MOVE → UP) into the focused window. */
    void injectSwipe(float fromX, float fromY, float toX, float toY, long durationMs) throws Exception {
        validateNormalized(fromX, fromY);
        validateNormalized(toX, toY);
        if (durationMs < 50 || durationMs > 2000) throw new IllegalArgumentException("滑动时长超出范围");
        Instrumentation inst = instrumentation;
        if (inst == null) throw new IllegalStateException("特权 Instrumentation 不可用");
        if (Looper.myLooper() == Looper.getMainLooper()) throw new IllegalStateException("滑动注入不能在主线程执行");
        Rect bounds = screenBounds();
        float startX = clampCoordinate(fromX * bounds.width(), bounds.width());
        float startY = clampCoordinate(fromY * bounds.height(), bounds.height());
        float endX = clampCoordinate(toX * bounds.width(), bounds.width());
        float endY = clampCoordinate(toY * bounds.height(), bounds.height());
        android.app.UiAutomation automation = injectionAutomation(inst);
        long downTime = SystemClock.uptimeMillis();
        MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, startX, startY, 0);
        down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
        try {
            if (!automation.injectInputEvent(down, true)) throw new IllegalStateException("系统拒绝注入滑动事件");
            int steps = Math.max(8, (int) (durationMs / 16));
            long startTime = SystemClock.uptimeMillis();
            for (int step = 1; step <= steps; step++) {
                float progress = step / (float) steps;
                long wait = startTime + (long) (durationMs * progress) - SystemClock.uptimeMillis();
                if (wait > 0) SystemClock.sleep(wait);
                MotionEvent move = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_MOVE,
                    startX + (endX - startX) * progress, startY + (endY - startY) * progress, 0);
                move.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                try {
                    if (!automation.injectInputEvent(move, true)) throw new IllegalStateException("系统拒绝注入滑动事件");
                } finally {
                    move.recycle();
                }
            }
            SystemClock.sleep(16);
            MotionEvent up = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, endX, endY, 0);
            up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            try {
                if (!automation.injectInputEvent(up, true)) throw new IllegalStateException("系统拒绝注入滑动事件");
            } finally {
                up.recycle();
            }
        } finally {
            down.recycle();
        }
    }

    /** Inject a BACK key press into the focused window. */
    void injectBack() throws Exception {
        Instrumentation inst = instrumentation;
        if (inst == null) throw new IllegalStateException("特权 Instrumentation 不可用");
        if (Looper.myLooper() == Looper.getMainLooper()) throw new IllegalStateException("返回键注入不能在主线程执行");
        android.app.UiAutomation automation = injectionAutomation(inst);
        long now = SystemClock.uptimeMillis();
        KeyEvent down = new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK, 0);
        KeyEvent up = new KeyEvent(now, now + 40, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK, 0);
        if (!automation.injectInputEvent(down, true) || !automation.injectInputEvent(up, true)) {
            throw new IllegalStateException("系统拒绝注入返回键");
        }
    }

    /** Inject text into the focused input field; ASCII uses key events, Unicode falls back to accessibility/clipboard. */
    void injectText(String text) throws Exception {
        if (text == null || text.isEmpty() || text.length() > 2000) throw new IllegalArgumentException("文本长度需为 1–2000");
        Instrumentation inst = instrumentation;
        if (inst == null) throw new IllegalStateException("特权 Instrumentation 不可用");
        if (Looper.myLooper() == Looper.getMainLooper()) throw new IllegalStateException("文本输入不能在主线程执行");
        android.app.UiAutomation automation = injectionAutomation(inst);
        KeyEvent[] events = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD).getEvents(text.toCharArray());
        if (events != null && events.length > 0) {
            for (KeyEvent event : events) {
                if (!automation.injectInputEvent(event, true)) throw new IllegalStateException("系统拒绝注入文本按键");
            }
            android.util.Log.i("PhoneLinkInput", "text injected via key events, chars=" + text.length());
            return;
        }
        if (injectTextByAccessibility(automation, text)) {
            android.util.Log.i("PhoneLinkInput", "text injected via accessibility, chars=" + text.length());
            return;
        }
        if (injectTextByClipboard(automation, text)) {
            android.util.Log.i("PhoneLinkInput", "text injected via clipboard, chars=" + text.length());
            return;
        }
        throw new IllegalStateException("当前输入框不支持文本注入，请先点击备用机上的输入框");
    }

    /** Inject an editing/navigation key press into the focused input field. */
    void injectKey(String key) throws Exception {
        int keyCode;
        switch (key) {
            case "backspace": keyCode = KeyEvent.KEYCODE_DEL; break;
            case "enter": keyCode = KeyEvent.KEYCODE_ENTER; break;
            case "delete": keyCode = KeyEvent.KEYCODE_FORWARD_DEL; break;
            case "tab": keyCode = KeyEvent.KEYCODE_TAB; break;
            case "escape": keyCode = KeyEvent.KEYCODE_ESCAPE; break;
            case "arrowleft": keyCode = KeyEvent.KEYCODE_DPAD_LEFT; break;
            case "arrowright": keyCode = KeyEvent.KEYCODE_DPAD_RIGHT; break;
            case "arrowup": keyCode = KeyEvent.KEYCODE_DPAD_UP; break;
            case "arrowdown": keyCode = KeyEvent.KEYCODE_DPAD_DOWN; break;
            case "home": keyCode = KeyEvent.KEYCODE_MOVE_HOME; break;
            case "end": keyCode = KeyEvent.KEYCODE_MOVE_END; break;
            default: throw new IllegalArgumentException("Unsupported key");
        }
        Instrumentation inst = instrumentation;
        if (inst == null) throw new IllegalStateException("特权 Instrumentation 不可用");
        if (Looper.myLooper() == Looper.getMainLooper()) throw new IllegalStateException("按键注入不能在主线程执行");
        android.app.UiAutomation automation = injectionAutomation(inst);
        long now = SystemClock.uptimeMillis();
        KeyEvent down = new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0);
        KeyEvent up = new KeyEvent(now, now + 40, KeyEvent.ACTION_UP, keyCode, 0);
        if (!automation.injectInputEvent(down, true) || !automation.injectInputEvent(up, true)) {
            throw new IllegalStateException("系统拒绝注入按键");
        }
    }

    private boolean injectTextByAccessibility(android.app.UiAutomation automation, String text) {
        AccessibilityNodeInfo root = null;
        AccessibilityNodeInfo focused = null;
        AccessibilityNodeInfo target = null;
        try {
            root = automation.getRootInActiveWindow();
            if (root == null) return false;
            focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (focused != null && focused.isEditable()) target = focused;
            else target = findEditableNode(root, 0);
            if (target == null) return false;
            CharSequence existing = target.getText();
            String value = text;
            if (existing != null && existing.length() > 0 && !target.isPassword()) {
                value = existing.toString() + text;
            }
            Bundle args = new Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value);
            return target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
        } catch (Throwable ignored) {
            return false;
        } finally {
            if (target != null && target != focused) target.recycle();
            if (focused != null) focused.recycle();
            if (root != null) root.recycle();
        }
    }

    private static AccessibilityNodeInfo findEditableNode(AccessibilityNodeInfo node, int depth) {
        if (node == null || depth > 12) return null;
        if (node.isEditable() && node.isVisibleToUser()) return node;
        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            AccessibilityNodeInfo found = findEditableNode(child, depth + 1);
            if (found != null) return found;
            child.recycle();
        }
        return null;
    }

    private boolean injectTextByClipboard(android.app.UiAutomation automation, String text) {
        ClipboardManager clipboard = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard == null) return false;
        ClipData previous = null;
        try {
            previous = clipboard.getPrimaryClip();
        } catch (Throwable ignored) {
        }
        try {
            clipboard.setPrimaryClip(ClipData.newPlainText("phonelink", text));
            long now = SystemClock.uptimeMillis();
            KeyEvent down = new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_PASTE, 0);
            KeyEvent up = new KeyEvent(now, now + 40, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_PASTE, 0);
            boolean ok = automation.injectInputEvent(down, true) && automation.injectInputEvent(up, true);
            if (ok) restoreClipboard(clipboard, previous, text);
            return ok;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void restoreClipboard(ClipboardManager clipboard, ClipData previous, String expectedText) {
        new Thread(() -> {
            SystemClock.sleep(1500);
            try {
                ClipData current = clipboard.getPrimaryClip();
                if (current != null && current.getItemCount() > 0) {
                    CharSequence value = current.getItemAt(0).coerceToText(context);
                    if (value != null && expectedText.contentEquals(value)) {
                        if (previous != null) clipboard.setPrimaryClip(previous);
                        else clipboard.clearPrimaryClip();
                    }
                }
            } catch (Throwable ignored) {
            }
        }, "phonelink-clipboard-restore").start();
    }

    private static void validateNormalized(float x, float y) {
        if (!Float.isFinite(x) || !Float.isFinite(y) || x < 0f || x > 1f || y < 0f || y > 1f) {
            throw new IllegalArgumentException("屏幕坐标超出范围");
        }
    }

    private Rect screenBounds() {
        WindowManager windowManager = context.getSystemService(WindowManager.class);
        if (windowManager == null) throw new IllegalStateException("WindowManager unavailable");
        Rect bounds = windowManager.getMaximumWindowMetrics().getBounds();
        if (bounds.width() <= 0 || bounds.height() <= 0) throw new IllegalStateException("屏幕尺寸不可用");
        return bounds;
    }

    private static float clampCoordinate(float value, int size) {
        return Math.max(0f, Math.min(size - 1f, value));
    }

    private static android.app.UiAutomation injectionAutomation(Instrumentation inst) {
        android.app.UiAutomation automation = inst.getUiAutomation(android.app.UiAutomation.FLAG_DONT_USE_ACCESSIBILITY);
        if (automation == null) throw new IllegalStateException("UiAutomation 不可用");
        return automation;
    }

    /** Release accessibility UiAutomation and restore the baseline non-accessibility shell session. */
    static void releaseAccessibilityAutomation(android.app.UiAutomation uia) {
        if (uia != null) {
            try { uia.dropShellPermissionIdentity(); } catch (Throwable ignored) {}
        }
        Instrumentation inst = instrumentation;
        if (inst != null) {
            try {
                // Switching back to FLAG_DONT_USE_ACCESSIBILITY disconnects the accessibility service;
                // re-adopting on the baseline non-accessibility instance restores process shell permissions.
                android.app.UiAutomation baseline = inst.getUiAutomation(android.app.UiAutomation.FLAG_DONT_USE_ACCESSIBILITY);
                if (baseline != null) baseline.adoptShellPermissionIdentity();
            } catch (Throwable ignored) {}
        }
    }

    <T> T querySms(String[] columns, Bundle query, CursorReader<T> reader) throws Exception {
        IBinder token = new Binder();
        Object holder = activityManager.getClass().getMethod("getContentProviderExternal", String.class, int.class, IBinder.class, String.class)
            .invoke(activityManager, "sms", 0, token, "phone-telephony");
        if (holder == null) throw new IllegalStateException("SMS Provider unavailable");
        try {
            Object provider = holder.getClass().getField("provider").get(holder);
            Method method = provider.getClass().getMethod("query", AttributionSource.class, Uri.class, String[].class, Bundle.class, Class.forName("android.os.ICancellationSignal"));
            try (Cursor cursor = (Cursor) method.invoke(provider, attribution, Uri.parse("content://sms"), columns, query, null)) {
                if (cursor == null) throw new IllegalStateException("SMS query returned null");
                return reader.read(cursor);
            }
        } finally {
            activityManager.getClass().getMethod("removeContentProviderExternalAsUser", String.class, IBinder.class, int.class)
                .invoke(activityManager, "sms", token, 0);
        }
    }
    android.app.PendingIntent receipt(BiConsumer<Intent, Integer> callback) throws Exception {
        Binder binder = new Binder() {
            @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
                if (code == INTERFACE_TRANSACTION) { if (reply != null) reply.writeString("android.content.IIntentSender"); return true; }
                if (code != FIRST_CALL_TRANSACTION) return super.onTransact(code, data, reply, flags);
                data.enforceInterface("android.content.IIntentSender");
                int result = data.readInt();
                Intent intent = data.readInt() == 0 ? null : Intent.CREATOR.createFromParcel(data);
                callback.accept(intent, result); return true;
            }
        };
        Class<?> type = Class.forName("android.content.IIntentSender");
        Object sender = Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type},
            (proxy, method, args) -> method.getName().equals("asBinder") ? binder : null);
        return (android.app.PendingIntent) android.app.PendingIntent.class.getConstructor(type).newInstance(sender);
    }
    Object receive(IntentFilter filter, BiConsumer<Intent, Integer> callback) throws Exception {
        Binder binder = new Binder() {
            @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
                if (code == INTERFACE_TRANSACTION) { if (reply != null) reply.writeString("android.content.IIntentReceiver"); return true; }
                if (code != FIRST_CALL_TRANSACTION) return super.onTransact(code, data, reply, flags);
                data.enforceInterface("android.content.IIntentReceiver");
                Intent intent = data.readInt() == 0 ? null : Intent.CREATOR.createFromParcel(data);
                int result = data.readInt(); String resultData = data.readString();
                Bundle extras = data.readInt() == 0 ? null : Bundle.CREATOR.createFromParcel(data);
                boolean ordered = data.readInt() != 0;
                data.readInt(); data.readInt();
                try { if (intent != null) callback.accept(intent, result); }
                finally {
                    if (ordered) try {
                        activityManager.getClass().getMethod("finishReceiver", IBinder.class, int.class, String.class, Bundle.class, boolean.class, int.class)
                            .invoke(activityManager, this, result, resultData, extras, false, 0);
                    } catch (Exception e) { System.err.println("finishReceiver: " + e); }
                }
                return true;
            }
        };
        Class<?> receiverType = Class.forName("android.content.IIntentReceiver");
        Object receiver = Proxy.newProxyInstance(receiverType.getClassLoader(), new Class<?>[]{receiverType},
            (proxy, method, args) -> method.getName().equals("asBinder") ? binder : null);
        activityManager.getClass().getMethod("registerReceiverWithFeature", Class.forName("android.app.IApplicationThread"), String.class, String.class, String.class,
            receiverType, IntentFilter.class, String.class, int.class, int.class)
            .invoke(activityManager, null, callingPackage, null, "phone-telephony", receiver, filter, null, 0, 0);
        return receiver;
    }
    static String dumpAudioPolicy() throws Exception {
        android.os.ParcelFileDescriptor[] pipe = android.os.ParcelFileDescriptor.createPipe();
        java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
        java.util.concurrent.atomic.AtomicReference<Exception> failure = new java.util.concurrent.atomic.AtomicReference<>();
        Thread reader = new Thread(() -> {
            try (java.io.InputStream input = new android.os.ParcelFileDescriptor.AutoCloseInputStream(pipe[0])) {
                byte[] buffer = new byte[8192]; int count;
                while ((count = input.read(buffer)) != -1) {
                    if (bytes.size() + count > 1048576) throw new java.io.IOException("Audio policy dump too large");
                    bytes.write(buffer, 0, count);
                }
            } catch (Exception error) { failure.set(error); }
        }, "telephony-policy-read");
        reader.setDaemon(true); reader.start();
        try {
            android.os.IBinder service = (android.os.IBinder) Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, "media.audio_policy");
            if (service == null) throw new java.io.IOException("Audio policy service unavailable");
            service.dumpAsync(pipe[1].getFileDescriptor(), new String[0]); pipe[1].close(); reader.join(2000);
            if (reader.isAlive()) throw new java.io.IOException("Audio policy dump timeout");
            if (failure.get() != null) throw failure.get();
            return new String(bytes.toByteArray(), java.nio.charset.StandardCharsets.UTF_8);
        } finally {
            try { pipe[1].close(); } catch (Exception ignored) {}
            try { pipe[0].close(); } catch (Exception ignored) {}
        }
    }
}
