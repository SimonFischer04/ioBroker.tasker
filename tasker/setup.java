import android.content.Context;
import android.content.SharedPreferences;
import java.security.SecureRandom;
import java.util.UUID;

String makeToken() {
    byte[] bytes = new byte[32];
    new SecureRandom().nextBytes(bytes);
    StringBuilder result = new StringBuilder(64);
    for (int i = 0; i < bytes.length; i++) {
        int value = bytes[i] & 255;
        result.append(Character.forDigit(value >>> 4, 16));
        result.append(Character.forDigit(value & 15, 16));
    }
    return result.toString();
}

SharedPreferences preferences = context.getSharedPreferences("iobroker.tasker.identity", Context.MODE_PRIVATE);
String id = preferences.getString("id", tasker.getVariable("IoBrokerDeviceId"));
String token = preferences.getString("token", tasker.getVariable("IoBrokerToken"));
if (id == null || !id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) {
    id = UUID.randomUUID().toString();
}
if (token == null || !token.matches("[0-9a-f]{64}")) {
    token = makeToken();
}
if (!preferences.edit().putString("id", id).putString("token", token).commit()) {
    throw new IllegalStateException("Could not save the ioBroker device identity.");
}
tasker.setVariable("IoBrokerDeviceId", id);
tasker.setVariable("IoBrokerToken", token);
