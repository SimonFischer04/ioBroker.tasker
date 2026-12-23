import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.util.AtomicFile;
import android.util.Base64;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;
import org.json.JSONObject;

// The signed handler reads this marker to select the v2 task-list rules.
// int project = 2;
int projectRevision = @@PROJECT_VERSION@@;
byte[] keyBytes = Base64.decode("@@PUBLIC_KEY@@", Base64.DEFAULT);
File files = context.getFilesDir();
AtomicFile handlerStore = new AtomicFile(new File(files, "iobroker-handler-@@KEY_ID@@.json"));

JSONObject storedHandler() throws Exception {
    try {
        return new JSONObject(new String(handlerStore.readFully(), StandardCharsets.UTF_8));
    } catch (FileNotFoundException absent) {
        return new JSONObject();
    }
}

void writeStore(JSONObject value) throws Exception {
    FileOutputStream out = handlerStore.startWrite();
    try {
        out.write(value.toString().getBytes(StandardCharsets.UTF_8));
        handlerStore.finishWrite(out);
    } catch (Exception error) {
        handlerStore.failWrite(out);
        throw error;
    }
}

String hex(byte[] bytes) {
    StringBuilder result = new StringBuilder(bytes.length * 2);
    for (int i = 0; i < bytes.length; i++) {
        int value = bytes[i] & 255;
        result.append(Character.forDigit(value >>> 4, 16));
        result.append(Character.forDigit(value & 15, 16));
    }
    return result.toString();
}

JSONObject verifiedPackage(JSONObject body) throws Exception {
    String manifest = body.getString("manifest");
    String encoded = body.getString("script");
    String encodedSignature = body.getString("signature");
    if (manifest.length() > 1024 || encoded.length() > 88000 || encodedSignature.length() > 2048) {
        throw new IllegalArgumentException("Invalid package size");
    }
    byte[] script = Base64.decode(encoded, Base64.NO_WRAP);
    JSONObject meta = new JSONObject(manifest);
    int revision = meta.getInt("version");
    int minProject = meta.getInt("minProjectVersion");
    if (meta.getInt("protocolVersion") != 1 || revision < 1 || minProject < 1 || minProject > projectRevision
            || script.length < 1 || script.length > 65536 || meta.getInt("size") != script.length
            || !hex(MessageDigest.getInstance("SHA-256").digest(script)).equals(meta.getString("sha256"))) {
        throw new IllegalArgumentException("Invalid handler manifest");
    }
    Signature verifier = Signature.getInstance("SHA256withRSA");
    verifier.initVerify(KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(keyBytes)));
    verifier.update(manifest.getBytes(StandardCharsets.UTF_8));
    if (!verifier.verify(Base64.decode(encodedSignature, Base64.NO_WRAP))) {
        throw new IllegalArgumentException("Invalid handler signature");
    }
    return new JSONObject().put("version", revision).put("manifest", manifest)
        .put("signature", encodedSignature).put("script", encoded);
}

File stageScript(JSONObject release) throws Exception {
    File target = File.createTempFile("iobroker-handler-", ".js", files);
    FileOutputStream output = null;
    try {
        output = new FileOutputStream(target);
        output.write(Base64.decode(release.getString("script"), Base64.NO_WRAP));
        output.close();
        return target;
    } catch (Exception error) {
        if (output != null) {
            output.close();
        }
        target.delete();
        throw error;
    }
}

void respond(int code, JSONObject payload) {
    tasker.setVariable("bridge_status", Integer.toString(code));
    tasker.setVariable("bridge_body", payload.toString());
}

void reject(int code, String message) throws Exception {
    respond(code, new JSONObject().put("ok", false).put("error", message));
}
