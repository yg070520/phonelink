package app.phonelink.host;

import android.app.*;
import android.os.*;
import android.content.*;
import android.graphics.Typeface;
import android.text.InputType;
import android.widget.*;
import android.app.Activity;
import android.media.projection.MediaProjectionManager;

/** Thin local setup/status screen; no SMS contents or phone controls are exposed here. */
public final class MainActivity extends Activity {
    private static final int SCREEN_CAPTURE_REQUEST = 7311;
    private static final String ACTION_SCREEN_PERMISSION = "app.phonelink.host.SCREEN_PERMISSION";
    private final Handler main = new Handler(Looper.getMainLooper());
    private TextView statuses;
    private EditText origin, hostId, token;
    private final Runnable refresh = new Runnable() {
        public void run() {
            statuses.setText(
                "特权进程：" + HostService.bridgeState
                    + "\n\n服务端：" + HostService.connection
                    + "\n\n媒体：" + HostService.media
                    + "\n\n最近退出原因：\n" + ExitReasonHelper.formatRecentExits(MainActivity.this, 3, true)
            );
            main.postDelayed(this, 1000);
        }
    };

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        ScrollView scroll = new ScrollView(this);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        int padding = (int) (24 * getResources().getDisplayMetrics().density);
        body.setPadding(padding, padding, padding, padding);
        scroll.addView(body);
        setContentView(scroll);

        TextView title = new TextView(this);
        title.setText("PhoneLink 托管");
        title.setTextSize(26);
        title.setTypeface(null, Typeface.BOLD);
        body.addView(title);

        statuses = new TextView(this);
        statuses.setTextSize(17);
        statuses.setPadding(0, padding, 0, padding);
        body.addView(statuses);

        var preferences = getSharedPreferences("host", MODE_PRIVATE);
        label(body, "服务地址");
        origin = new EditText(this);
        origin.setHint("HTTPS 服务地址");
        origin.setSingleLine(true);
        origin.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        origin.setText(preferences.getString("origin", BuildConfig.HOST_ORIGIN));
        body.addView(origin);

        label(body, "线路标识 (hostId)");
        hostId = new EditText(this);
        hostId.setHint("如 line-1");
        hostId.setSingleLine(true);
        hostId.setInputType(InputType.TYPE_CLASS_TEXT);
        hostId.setText(preferences.getString("hostId", BuildConfig.HOST_ID));
        body.addView(hostId);

        label(body, "托管令牌");
        token = new EditText(this);
        token.setHint("64 位托管令牌");
        token.setContentDescription("托管令牌");
        token.setSingleLine(true);
        token.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        token.setText(preferences.getString("token", BuildConfig.HOST_TOKEN));
        body.addView(token);

        button(body, "保存并启动托管", () -> {
            String address = origin.getText().toString().trim();
            String id = hostId.getText().toString().trim();
            String secret = token.getText().toString().trim();
            if (
                !address.matches("https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?") ||
                !id.matches("[a-z0-9][a-z0-9_-]{0,31}") ||
                !secret.matches("[a-f0-9]{64}")
            ) {
                Toast.makeText(this, "请填写有效 HTTPS 地址、小写 hostId 及 64 位十六进制令牌", Toast.LENGTH_LONG).show();
                return;
            }
            preferences.edit().putString("origin", address).putString("hostId", id).putString("token", secret).apply();
            stopService(new Intent(this, HostService.class));
            startForegroundService(new Intent(this, HostService.class));
        });

        TextView activation = new TextView(this);
        activation.setText("未激活时：插 USB，在电脑执行\n" + Activation.COMMAND);
        activation.setTextIsSelectable(true);
        body.addView(activation);

        button(body, "停止托管", () -> stopService(new Intent(this, HostService.class)));

        button(body, "授权屏幕投屏与控制", () -> {
            MediaProjectionManager projections = getSystemService(MediaProjectionManager.class);
            if (projections == null) {
                Toast.makeText(this, "当前设备不支持屏幕投屏", Toast.LENGTH_LONG).show();
                return;
            }
            startActivityForResult(projections.createScreenCaptureIntent(), SCREEN_CAPTURE_REQUEST);
        });

        TextView help = new TextView(this);
        help.setText("重启手机后：插 USB，在装有 adb 的电脑执行激活命令。已有配置会保留，托管自动连接，无需打开应用。激活后可拔线，运行不依赖 USB。\n\n请在系统设置中允许 PhoneLink 托管自启动与无限制后台运行。");
        help.setPadding(0, padding, 0, 0);
        body.addView(help);
    }

    private void label(LinearLayout body, String text) {
        TextView value = new TextView(this);
        value.setText(text);
        value.setTextSize(14);
        value.setPadding(0, 12, 0, 0);
        body.addView(value);
    }

    private void button(LinearLayout body, String text, Runnable action) {
        Button value = new Button(this);
        value.setText(text);
        value.setMinHeight((int) (48 * getResources().getDisplayMetrics().density));
        value.setOnClickListener(view -> action.run());
        body.addView(value);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != SCREEN_CAPTURE_REQUEST) return;
        if (resultCode != RESULT_OK || data == null) {
            Toast.makeText(this, "已取消屏幕录制授权", Toast.LENGTH_SHORT).show();
            return;
        }
        Intent intent = new Intent(ACTION_SCREEN_PERMISSION, null, this, HostService.class);
        intent.putExtra("resultCode", resultCode);
        intent.putExtra("data", data);
        startForegroundService(intent);
        Toast.makeText(this, "屏幕投屏与控制已授权，可在主力机设置页查看", Toast.LENGTH_LONG).show();
    }

    @Override
    protected void onResume() {
        super.onResume();
        main.post(refresh);
    }

    @Override
    protected void onPause() {
        main.removeCallbacks(refresh);
        super.onPause();
    }
}
