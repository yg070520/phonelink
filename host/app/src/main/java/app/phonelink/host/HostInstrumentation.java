package app.phonelink.host;

import android.app.Instrumentation;
import android.os.*;
import android.net.Uri;

/** Zygote-owned process; AMS retains shell delegation until this instrumentation ends. */
public final class HostInstrumentation extends Instrumentation {
    @Override public void onCreate(Bundle arguments){start();}
    @Override public void onStart(){
        try{
            // --no-restart keeps the UI process alive when this process exits. Its
            // already-created VM needs local non-SDK access; system permission checks remain.
            if(!org.lsposed.hiddenapibypass.HiddenApiBypass.addHiddenApiExemptions(
                "Landroid/app/","Landroid/os/","Landroid/content/","Landroid/telephony/","Landroid/telecom/","Lcom/android/internal/"))
                throw new IllegalStateException("Framework API access unavailable");
            getUiAutomation(android.app.UiAutomation.FLAG_DONT_USE_ACCESSIBILITY).adoptShellPermissionIdentity();
            ShellPlatform.instrumentation=this;
            ShellPlatform.instrumentedContext=getTargetContext();
            if(getTargetContext().checkSelfPermission("android.permission.CAPTURE_AUDIO_OUTPUT")!=0)
                throw new SecurityException("Shell capture permission unavailable");
            PrivilegedBridge bridge=new PrivilegedBridge(android.os.Process.myUid());
            while(true){
                try{
                    Bundle extras=new Bundle();extras.putBinder("bridge",bridge);extras.putInt("version",BuildConfig.VERSION_CODE);
                    Bundle result=getTargetContext().getContentResolver().call(Uri.parse("content://app.phonelink.host.bridge"),"attach",null,extras);
                    if(result==null||!result.getBoolean("accepted"))throw new IllegalStateException("APK version mismatch");
                }catch(Exception error){bridge.disconnect();android.util.Log.e("PhonePrivilege","Binder handoff failed",error);}
                Thread.sleep(10000);
            }
        }catch(Throwable error){
            android.util.Log.e("PhonePrivilege","Privilege process failed",error);
            Bundle result=new Bundle();result.putString("error",error.toString());finish(1,result);
        }
    }
}
