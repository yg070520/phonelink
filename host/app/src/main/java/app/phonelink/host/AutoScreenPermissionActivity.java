package app.phonelink.host;

import android.app.Activity;
import android.content.Intent;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;

/** Headless helper: obtain a MediaProjection token without UI when PROJECT_MEDIA appop is allowed. */
public final class AutoScreenPermissionActivity extends Activity {
    private static final int SCREEN_CAPTURE_REQUEST = 7312;
    private static final String ACTION_SCREEN_PERMISSION = "app.phonelink.host.SCREEN_PERMISSION";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null) {
            finish();
            return;
        }
        MediaProjectionManager projections = getSystemService(MediaProjectionManager.class);
        if (projections == null) {
            finish();
            return;
        }
        startActivityForResult(projections.createScreenCaptureIntent(), SCREEN_CAPTURE_REQUEST);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == SCREEN_CAPTURE_REQUEST && resultCode == RESULT_OK && data != null) {
            Intent intent = new Intent(ACTION_SCREEN_PERMISSION, null, this, HostService.class);
            intent.putExtra("resultCode", resultCode);
            intent.putExtra("data", data);
            startForegroundService(intent);
        }
        finish();
    }
}
