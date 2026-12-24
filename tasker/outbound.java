import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

void sendToIoBroker(String action, JSONObject payload) throws Exception {
    String receiver = tasker.getVariable("IoBrokerReceiver");
    String id = tasker.getVariable("IoBrokerDeviceId");
    String token = tasker.getVariable("IoBrokerToken");
    if (receiver == null || receiver.isEmpty()) {
        throw new IllegalStateException("Set the Tasker global %IoBrokerReceiver to your ioBroker receiver URL.");
    }
    if (id == null || !id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}") ||
            token == null || !token.matches("[0-9a-f]{64}")) {
        throw new IllegalStateException("Run ioBroker Setup in Tasker first.");
    }
    URI base = new URI(receiver.trim());
    if (!"http".equalsIgnoreCase(base.getScheme()) || base.getHost() == null ||
            base.getUserInfo() != null || base.getRawQuery() != null || base.getRawFragment() != null ||
            (!"".equals(base.getPath()) && !"/".equals(base.getPath()))) {
        throw new IllegalArgumentException("Use an HTTP receiver URL with a host and port.");
    }
    URI target = base.resolve("/iobroker/" + id + "/" + action);
    byte[] data = payload.toString().getBytes(StandardCharsets.UTF_8);
    HttpURLConnection connection = (HttpURLConnection) target.toURL().openConnection();
    try {
        connection.setRequestMethod("POST");
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(10000);
        connection.setRequestProperty("Authorization", "Bearer " + token);
        connection.setRequestProperty("Content-Type", "application/json");
        connection.setDoOutput(true);
        connection.setFixedLengthStreamingMode(data.length);
        OutputStream stream = connection.getOutputStream();
        try {
            stream.write(data);
        } finally {
            stream.close();
        }
        int status = connection.getResponseCode();
        if (status != 204) {
            throw new IllegalStateException("ioBroker rejected the phone request (HTTP " + status + ").");
        }
    } finally {
        connection.disconnect();
    }
}
